// opsschedulecheck.js — the in-process scheduler (tools/operations.js), its
// startup hook, the maintenance server and the guarded restore, exercised
// with fake jobs and then with the real tools against a real server and the
// R2 stand-in. Everything runs under the OS temp directory on private ports.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const { createOperations, defaultJobs, isDue, lockIO } = require('../tools/operations');
const { startOperations } = require('../tools/start-operations');
const { applyRestore } = require('../tools/restore-apply');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 400) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlog-opssched-'));
const dir = name => { const d = path.join(TMP, name); fs.mkdirSync(d, { recursive: true }); return d; };
const script = (name, body) => { const f = path.join(TMP, name); fs.writeFileSync(f, body); return f; };
const quiet = () => {};
const H = 3600000;
const job = (id, file, extra) => ({ id, args: [file], intervalMs: H, hourUtc: null, catchUpMs: 0,
                                     retryMs: 10 * 60000, timeoutMs: 5000, ...extra });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

(async () => {
  console.log('\n=== Scheduled operations (same runtime as the disk) ===');

  // ══════════════════════════════════════════════════════════════════════════
  section('due logic');
  const T = Date.parse('2026-12-20T09:30:00Z');
  const nightly = { id: 'b', intervalMs: 24 * H, hourUtc: 9, catchUpMs: 6 * H, retryMs: H };
  ok('never run → due', isDue(nightly, {}, T).due);
  ok('startup grace holds it back', !isDue(nightly, {}, T, { startedAt: T - 1000, startupGraceMs: 60000 }).due);
  ok('succeeded 2h ago → not due', !isDue(nightly, { lastSuccess: new Date(T - 2 * H).toISOString() }, T).due);
  ok('24h later at the scheduled hour → due',
     isDue(nightly, { lastSuccess: new Date(T - 24 * H).toISOString() }, T).due);
  ok('24h later at the wrong hour → waits',
     !isDue(nightly, { lastSuccess: new Date(T - 25 * H).toISOString() }, T + H).due);
  ok('overdue past the catch-up window → runs at any hour',
     isDue(nightly, { lastSuccess: new Date(T - 31 * H).toISOString() }, T + 5 * H).due);
  ok('just failed → waits retryMs before trying again',
     !isDue(nightly, { lastResult: 'failed', lastFinish: new Date(T - 60000).toISOString() }, T).due);
  ok('failed over retryMs ago → due', isDue(nightly, { lastResult: 'failed',
     lastFinish: new Date(T - 2 * H).toISOString() }, T).due);
  const drill = { ...nightly, requires: 'b' };
  ok('restore drill waits for a first successful backup',
     !isDue(drill, {}, T, { state: { jobs: {} } }).due);
  ok('...then runs', isDue(drill, {}, T, { state: { jobs: { b: { lastSuccess: 'x' } } } }).due);
  const dj = defaultJobs(path.join(ROOT, 'tools'));
  ok('defaults: nightly backup, weekly restore drill, 15-minute watchdog',
     dj.find(j => j.id === 'backup').intervalMs === 24 * H &&
     dj.find(j => j.id === 'restore-check').intervalMs === 7 * 24 * H &&
     dj.find(j => j.id === 'watchdog').intervalMs === 15 * 60000, dj.map(j => [j.id, j.intervalMs]));
  ok('every default job has a bounded timeout', dj.every(j => j.timeoutMs > 0 && j.timeoutMs <= 30 * 60000));

  // ══════════════════════════════════════════════════════════════════════════
  section('success persists across a restart');
  {
    const d = dir('persist');
    const good = script('good.js', `require('fs').appendFileSync(${JSON.stringify(path.join(d, 'runs'))}, 'x'); process.exit(0);`);
    let ops = createOperations({ dataDir: d, jobs: [job('j', good)], channels: [], startupGraceMs: 0, log: quiet });
    await ops.tick();
    const s = ops.state();
    ok('job ran once', fs.readFileSync(path.join(d, 'runs'), 'utf8') === 'x');
    ok('last success recorded on the disk', s.jobs.j && s.jobs.j.lastSuccess && s.jobs.j.lastResult === 'ok', s.jobs);
    ops = createOperations({ dataDir: d, jobs: [job('j', good)], channels: [], startupGraceMs: 0, log: quiet });
    await ops.tick();
    ok('a "restarted" scheduler does not re-run it', fs.readFileSync(path.join(d, 'runs'), 'utf8') === 'x');
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('no overlap');
  {
    const d = dir('overlap');
    const slow = script('slow.js', `require('fs').appendFileSync(${JSON.stringify(path.join(d, 'runs'))}, 'x'); setTimeout(()=>{}, 800);`);
    const ops = createOperations({ dataDir: d, jobs: [job('j', slow)], channels: [], startupGraceMs: 0, log: quiet });
    const [a, b] = await Promise.all([ops.tick(), ops.tick()]);
    ok('two concurrent ticks run the job once', fs.readFileSync(path.join(d, 'runs'), 'utf8') === 'x');
    ok('the second says why', /in progress/.test(b.skipped || ''), b);

    const d2 = dir('overlap2');
    const lk = path.join(d2, 'ops-job.lock');
    // A lock held by a live process (this one's parent stand-in: a sleeping child).
    const holder = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)']);
    fs.writeFileSync(lk, JSON.stringify({ pid: holder.pid, host: os.hostname(), job: 'other', at: new Date().toISOString() }));
    const ops2 = createOperations({ dataDir: d2, jobs: [job('j', slow)], channels: [], startupGraceMs: 0, log: quiet });
    const r = await ops2.tick();
    ok('a lock held by another live process blocks the run', r.ran.length === 0 && !fs.existsSync(path.join(d2, 'runs')), r);
    holder.kill('SIGKILL'); await sleep(100);
    const r2 = await ops2.tick();
    ok('a lock left by a dead process is taken over', r2.ran.length === 1, r2);
    ok('the lock is released afterwards', !fs.existsSync(lk));
    const l = lockIO(d2, 1000);
    fs.writeFileSync(lk, JSON.stringify({ pid: 1, host: 'elsewhere', job: 'x', at: new Date(Date.now() - 5000).toISOString() }));
    ok('a lock older than the longest job is stale even from another host', l.acquire('y'));
    l.release();
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('timeouts kill the whole job, grandchildren included');
  {
    const d = dir('timeout');
    const pidFile = path.join(d, 'grandchild.pid');
    const hang = script('hang.js', `
      const { spawn } = require('child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      process.on('SIGTERM', () => {});           // ignores the polite request
      setInterval(() => {}, 1000);`);
    const alerts = [];
    const ops = createOperations({ dataDir: d, jobs: [job('stuck', hang, { timeoutMs: 700 })], startupGraceMs: 0, log: quiet,
      channels: [{ name: 'test', send: async m => { alerts.push(m); } }] });
    const t0 = Date.now();
    await ops.tick();
    const took = Date.now() - t0;
    const s = ops.state();
    ok('the tick returns (bounded)', took < 10000, took);
    ok('recorded as a timeout', s.jobs.stuck.lastResult === 'timeout' && /timed out/.test(s.jobs.stuck.lastError), s.jobs.stuck);
    await sleep(200);
    const gp = Number(fs.readFileSync(pidFile, 'utf8'));
    ok('the grandchild it spawned is dead too', !alive(gp), gp);
    ok('a failure alert was delivered', alerts.length === 1 && /stuck FAILED/.test(alerts[0].subject), alerts);
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('failure alerts: persisted until a channel confirms delivery');
  {
    const d = dir('alerts');
    const bad = script('bad.js', `console.error('R2 said no: 403'); process.exit(1);`);
    let up = false; const got = [];
    const channel = { name: 'mail', send: async m => { if (!up) throw new Error('SMTP connection refused'); got.push(m); } };
    let clock = Date.now();
    const ops = createOperations({ dataDir: d, jobs: [job('backup', bad, { retryMs: 1000 })], startupGraceMs: 0,
                                   log: quiet, channels: [channel], now: () => clock });
    await ops.tick();
    let s = ops.state();
    ok('the job failure is recorded', s.jobs.backup.lastResult === 'failed' && s.jobs.backup.consecutiveFailures === 1);
    ok('delivery failed, so the alert stays in the outbox', s.outbox.length === 1 && /SMTP/.test(s.outbox[0].lastError), s.outbox);
    ok('the alert carries the job output', /R2 said no/.test(s.outbox[0].text));
    const hc = ops.healthCheck();
    ok('health warns about the undelivered alert (warn, never fail)', hc.level === 'warn' && /not delivered/.test(hc.detail), hc);

    // A brand-new scheduler (a restart) still has it.
    const ops2 = createOperations({ dataDir: d, jobs: [job('backup', bad, { retryMs: 1000 })], startupGraceMs: 0,
                                    log: quiet, channels: [channel], now: () => clock });
    up = true;
    await ops2.tick();                       // inside retryMs: job not re-run, outbox flushed
    s = ops2.state();
    ok('after a restart the queued alert is delivered once mail works', got.length === 1 && s.outbox.length === 0, { got, s });
    ok('the job was not re-run inside its retry delay', s.jobs.backup.consecutiveFailures === 1);
    clock += 2000;
    await ops2.tick();
    ok('after the retry delay it runs again and alerts again', ops2.state().jobs.backup.consecutiveFailures === 2 && got.length === 2);
    const good = script('good2.js', 'process.exit(0)');
    const ops3 = createOperations({ dataDir: d, jobs: [job('backup', good, { retryMs: 1000 })], startupGraceMs: 0,
                                   log: quiet, channels: [channel], now: () => clock + 5000 });
    await ops3.tick();
    ok('recovery is announced', got.length === 3 && /recovered/.test(got[2].subject), got.map(g => g.subject));
    ok('health clears', ops3.healthCheck().level === 'ok', ops3.healthCheck());

    const d2 = dir('nochannel');
    const ops4 = createOperations({ dataDir: d2, jobs: [job('backup', bad)], startupGraceMs: 0, log: quiet, channels: [] });
    await ops4.tick();
    ok('with no channel the alert is kept, not dropped', ops4.state().outbox.length === 1);
    ok('...and health says no channel is configured', /no alert channel/.test(ops4.healthCheck().detail));

    const d3 = dir('bounded');
    const ops5 = createOperations({ dataDir: d3, jobs: [job('backup', bad, { retryMs: 1 })], startupGraceMs: 0,
                                    log: quiet, channels: [], outboxMax: 3 });
    for (let i = 0; i < 6; i++) { await ops5.tick(); await sleep(5); }
    ok('the outbox is bounded', ops5.state().outbox.length === 3 && ops5.state().droppedAlerts === 3, ops5.state().outbox.length);
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('watchdog --emit-json hands alerts to the scheduler instead of sending');
  {
    const d = dir('emit');
    let body = { ok: true, status: 'degraded', checks: [{ name: 'backup', level: 'warn', detail: 'last backup was 50h ago' }] };
    const hs = http.createServer((q, s) => { s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify(body)); });
    await new Promise(r => hs.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${hs.address().port}/api/health`;
    // NTFY_TOPIC points at a closed port: if emit mode tried to deliver, it would say so on stderr.
    const env = { ...process.env, DATA_DIR: d, HEALTH_URL: url, NTFY_TOPIC: 't', NTFY_URL: 'http://127.0.0.1:9', RENDER: 'true' };
    const runWd = () => new Promise(res => {
      const c = spawn(process.execPath, [path.join(ROOT, 'tools', 'watchdog.js'), '--emit-json', '--quiet'], { env });
      let out = '', err = ''; c.stdout.on('data', x => out += x); c.stderr.on('data', x => err += x);
      c.on('exit', code => res({ code, out, err }));
    });
    let w = await runWd();
    let last = JSON.parse(w.out.trim().split('\n').pop());
    ok('a warning becomes one emitted alert', w.code === 0 && last.alerts.length === 1 && /backup/.test(last.alerts[0].title), w);
    ok('...with the Render remedy, not systemctl', /Render Shell/.test(last.alerts[0].body) && !/systemctl/.test(last.alerts[0].body), last.alerts[0].body);
    ok('...and nothing was sent directly', !/ntfy/.test(w.err), w.err);
    w = await runWd(); last = JSON.parse(w.out.trim().split('\n').pop());
    ok('unchanged on the next run → no repeat', last.alerts.length === 0, last);
    body = { ok: true, status: 'up', checks: [{ name: 'backup', level: 'ok', detail: 'fine' }] };
    w = await runWd(); last = JSON.parse(w.out.trim().split('\n').pop());
    ok('recovery is emitted', last.alerts.length === 1 && /recovered/.test(last.alerts[0].title), last);
    hs.close();
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('startup hook');
  {
    ok('off unless production', startOperations({ env: { NODE_ENV: 'development' } }) === null);
    ok('OPS_SCHEDULER=off wins even in production',
       startOperations({ env: { NODE_ENV: 'production', OPS_SCHEDULER: 'off' } }) === null);
    const src = fs.readFileSync(path.join(ROOT, 'tools', 'restore-check.js'), 'utf8');
    ok("restore-check's throwaway server gets OPS_SCHEDULER=off (no recursive drills)", /OPS_SCHEDULER: 'off'/.test(src));
    const d = dir('hook');
    const ops = startOperations({ env: { NODE_ENV: 'production', DATA_DIR: d }, dataDir: d, log: quiet,
                                  alert: async () => {} });
    ok('in production it starts and exposes healthCheck/stop', ops && typeof ops.healthCheck === 'function' && typeof ops.stop === 'function');
    await ops.stop();
    ok('stop() is clean', !fs.existsSync(path.join(d, 'ops-job.lock')));
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('maintenance mode + guarded restore');
  {
    const d = dir('restore');
    const live = path.join(d, 'buildlog.db');
    const mk = (file, email) => {
      const db = new DatabaseSync(file);
      for (const t of ['accounts', 'states', 'sessions', 'blobs', 'invites', 'members']) db.exec(`CREATE TABLE ${t} (email TEXT)`);
      db.prepare('INSERT INTO accounts (email) VALUES (?)').run(email);
      db.close();
    };
    mk(live, 'live@x');
    fs.writeFileSync(live + '-wal', 'wal-bytes');
    fs.writeFileSync(live + '-shm', 'shm-bytes');
    const cand = path.join(TMP, 'candidate.db'); mk(cand, 'backup@x');
    const junk = path.join(TMP, 'junk.db'); { const j = new DatabaseSync(junk); j.exec('CREATE TABLE x (y)'); j.close(); }

    let r = applyRestore({ dataDir: d, from: cand, confirm: true, log: quiet });
    ok('refused while no maintenance server holds the disk', !r.ok && r.step === 'writers', r);
    ok('...and nothing changed', fs.readFileSync(live + '-wal', 'utf8') === 'wal-bytes');

    const MPORT = 3000 + Math.floor(Math.random() * 400) + 4100;
    const m = spawn(process.execPath, [path.join(ROOT, 'tools', 'maintenance-server.js')],
                    { env: { ...process.env, DATA_DIR: d, PORT: String(MPORT) }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 40 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${MPORT}/api/ping`)).ok; } catch (e) { await sleep(100); } }
    const hres = await fetch(`http://127.0.0.1:${MPORT}/api/health`);
    const hb = await hres.json();
    ok('maintenance /api/health is 200 so the Render deploy completes', hres.status === 200 && hb.status === 'maintenance', hb);
    ok('...but not "up", so a keyword monitor notices', hb.status !== 'up');
    const api = await fetch(`http://127.0.0.1:${MPORT}/api/state`, { method: 'PUT' });
    ok('every other request gets 503 + Retry-After', api.status === 503 && api.headers.get('retry-after'));
    ok('the maintenance lock is on the disk', fs.existsSync(path.join(d, 'MAINTENANCE')));

    r = applyRestore({ dataDir: d, from: junk, confirm: true, log: quiet });
    ok('a candidate that is not our database is refused', !r.ok && r.step === 'candidate' && /missing tables/.test(r.why), r);
    r = applyRestore({ dataDir: d, from: cand, confirm: false, log: quiet });
    ok('without --confirm it is a dry run', r.ok && r.dryRun && fs.existsSync(live + '-wal'));
    r = applyRestore({ dataDir: d, from: cand, confirm: true, log: quiet });
    ok('with maintenance held and --confirm it applies', r.ok && !r.dryRun, r);
    const db = new DatabaseSync(live, { readOnly: true });
    ok('the live path now holds the backup', db.prepare('SELECT email FROM accounts').get().email === 'backup@x');
    db.close();
    const kept = r.plan.keepDir;
    ok('the previous database is preserved, not deleted', fs.existsSync(path.join(kept, 'buildlog.db')));
    ok('...with its WAL and SHM, byte for byte',
       fs.readFileSync(path.join(kept, 'buildlog.db-wal'), 'utf8') === 'wal-bytes' &&
       fs.readFileSync(path.join(kept, 'buildlog.db-shm'), 'utf8') === 'shm-bytes');
    ok('the old WAL is no longer beside the restored file', !fs.existsSync(live + '-wal'));
    m.kill('SIGTERM'); await sleep(300);
    ok('the maintenance lock goes when maintenance ends', !fs.existsSync(path.join(d, 'MAINTENANCE')));
  }

  // ══════════════════════════════════════════════════════════════════════════
  section('the real tools, scheduled in-process against a real server and R2 stand-in');
  {
    const MOCK_PORT = 4700 + Math.floor(Math.random() * 200);
    const PORT = 3950 + Math.floor(Math.random() * 40);
    const DATA = dir('real');
    const MOCK = 'http://localhost:' + MOCK_PORT;
    const R2ENV = { R2_ENDPOINT: MOCK, R2_BUCKET: 'buildlogger-photos',
                    R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret-key' };
    const mock = spawn(process.execPath, [path.join(__dirname, 'r2mock.js')],
                       { env: { ...process.env, PORT: String(MOCK_PORT) }, stdio: 'ignore' });
    for (let i = 0; i < 40; i++) { try { await fetch(MOCK + '/__objects'); break; } catch (e) { await sleep(150); } }
    const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')],
                      { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...R2ENV,
                               RESTORE_CHECK_PORT: String(PORT + 50) }, stdio: 'ignore' });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`http://127.0.0.1:${PORT}/api/ping`)).ok; } catch (e) { await sleep(250); } }
    ok('server is up', up);

    const pub = await fetch(`http://127.0.0.1:${PORT}/api/health`);
    const pubBody = await pub.json();
    ok('before any backup: health is 200 (warnings keep it in rotation)', pub.status === 200);
    ok('...but the body says "degraded" — this is what a keyword monitor must watch', pubBody.status === 'degraded', pubBody);

    const got = [];
    const ops = createOperations({
      dataDir: DATA, toolsDir: path.join(ROOT, 'tools'), startupGraceMs: 0, log: quiet,
      env: { ...R2ENV, PORT: String(PORT), RESTORE_CHECK_PORT: String(PORT + 50), NTFY_TOPIC: '', ALERT_EMAIL: '' },
      channels: [{ name: 'test', send: async m => { got.push(m); } }],
    });
    const r = await ops.tick();
    const s = ops.state();
    ok('one tick ran backup, then the restore drill, then the watchdog, in order',
       JSON.stringify(r.ran) === JSON.stringify(['backup', 'restore-check', 'watchdog']), { r, jobs: s.jobs });
    ok('all three succeeded', ['backup', 'restore-check', 'watchdog'].every(id => s.jobs[id].lastResult === 'ok'), s.jobs);
    const keys = (await (await fetch(MOCK + '/__objects')).json()).keys.filter(k => k.startsWith('backups/'));
    ok('the backup is off the disk, in R2', keys.length === 1, keys);
    const bs = JSON.parse(fs.readFileSync(path.join(DATA, 'backup-state.json'), 'utf8'));
    ok('the restore drill verified that same backup', bs.lastRestoreOk === true && bs.lastRestoreKey === keys[0], bs);
    const h = await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json();
    const bad = (h.checks || []).filter(c => c.level !== 'ok' && c.name !== 'disk');
    ok('health is clear (backup and restore ok)', bad.length === 0, bad);
    ok('nothing was left undelivered', s.outbox.length === 0, s.outbox);
    const tmpLeft = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('buildlog-restore-')).length;
    const r2 = await ops.tick();
    ok('a second tick runs nothing (all recently succeeded)', r2.ran.length === 0, r2);
    ok('the drill left no restored copy behind',
       fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('buildlog-restore-')).length === tmpLeft);

    // Rollback compatibility: boot a different code version against the newest backup.
    const rc = (args) => { try { return { ok: true, out: execFileSync(process.execPath,
        [path.join(ROOT, 'tools', 'restore-check.js'), ...args],
        { env: { ...process.env, DATA_DIR: DATA, ...R2ENV, RESTORE_CHECK_PORT: String(PORT + 51), OPS_SCHEDULER: 'off' },
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }) }; }
      catch (e) { return { ok: false, out: (e.stdout || '') + (e.stderr || '') }; } };
    let c = rc(['--server', path.join(ROOT, 'server.js')]);
    ok('--server: compatible code boots on the restored backup', c.ok && /restores cleanly/.test(c.out), c.out.slice(-300));
    const oldCode = script('incompatible-server.js',
      "console.error('no such column: accounts.new_thing'); process.exit(1);");
    c = rc(['--server', oldCode]);
    ok('--server: code that cannot start on this schema FAILS the check', !c.ok && /would not start/.test(c.out) && /no such column/.test(c.out), c.out.slice(-300));
    c = rc([]);
    ok('...and a normal drill passes again afterwards', c.ok, c.out.slice(-200));

    // Break R2: the next backup fails, and that must reach a human.
    mock.kill('SIGKILL'); await sleep(200);
    const ops2 = createOperations({
      dataDir: DATA, toolsDir: path.join(ROOT, 'tools'), startupGraceMs: 0, log: quiet,
      jobs: defaultJobs(path.join(ROOT, 'tools')).filter(j => j.id === 'backup').map(j => ({ ...j, intervalMs: 1, hourUtc: null })),
      env: { ...R2ENV, PORT: String(PORT) },
      channels: [{ name: 'test', send: async m => { got.push(m); } }],
    });
    const before = got.length;
    await ops2.tick();
    ok('a backup that cannot reach R2 fails and alerts',
       ops2.state().jobs.backup.lastResult === 'failed' && got.slice(before).some(m => /backup FAILED/.test(m.subject)),
       got.slice(before).map(m => m.subject));
    srv.kill('SIGTERM');
  }

  console.log(`\n${pass}/${pass + fail} passed`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
