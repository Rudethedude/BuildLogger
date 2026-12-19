// opscheck.js — the operations kit, exercised the way it will actually be used.
//
// Three things are worth proving here, and they are not the same thing:
//
//   1. The health endpoint distinguishes "customers are affected" from
//      "something needs doing". Getting this wrong means a load balancer pulls
//      a healthy server because a backup is stale.
//   2. A backup taken today can be restored tomorrow — the whole round trip,
//      against a real bucket stand-in, including the negative cases. A restore
//      check that cannot fail is worthless.
//   3. The watchdog alerts on change and then shuts up. An alerting system
//      that repeats itself every five minutes gets muted, and a muted alert is
//      the same as no alert.
//
// Runs its own server and its own R2 mock on private ports, in its own
// DATA_DIR, so it never touches a real install.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

// The mock MUST run in its own process. The tools are launched with
// execFileSync, which blocks this process's event loop until they exit — an
// in-process mock would never get a turn to answer their uploads, and the
// first real backup would simply hang forever.
const MOCK_PORT = Number(process.env.OPS_MOCK_PORT || 4573);
const MOCK = 'http://localhost:' + MOCK_PORT;
const PORT = Number(process.env.OPS_PORT || 3821);
// Scratch files (peek/wrong DB copies) always go in a fresh private folder in
// the system temp dir (never a fixed path two runs could share). DATA is
// OPS_DATA, or a folder inside that scratch dir. Both removed after a pass.
const OWN_DATA = !process.env.OPS_DATA;
const SCRATCH = fs.mkdtempSync(path.join(require('os').tmpdir(), 'buildlog-opscheck-'));
const DATA = process.env.OPS_DATA || path.join(SCRATCH, 'opsdata');
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const R2ENV = {
  R2_ENDPOINT: MOCK, R2_BUCKET: 'buildlogger-photos',
  R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret-key',
};
const toolEnv = extra => ({ ...process.env, DATA_DIR: DATA, ...R2ENV, ...extra });

function run(tool, args, extra) {
  if (process.env.OPS_TRACE) process.stderr.write(`    [run ${tool} ${args.join(' ')}]\n`);
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', tool), ...args],
      { env: toolEnv(extra), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        // A tool that wedges must fail the test, not hang the suite forever.
        timeout: 90000, killSignal: 'SIGKILL' });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: (e.stdout || '') + (e.stderr || ''), code: e.status,
             signal: e.signal, err: e.message };
  }
}

let srv = null;
let mock = null;   // the R2 mock this run started — the only one it may stop
function boot(extra) {
  srv = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ...R2ENV, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', () => {});
  srv.stderr.on('data', () => {});
}
async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`); if (r.ok) return; } catch (e) {}
    await sleep(250);
  }
  throw new Error('server never came up');
}
const health = async q => (await (await fetch(`http://127.0.0.1:${PORT}/api/health` + (q || ''))).json());
const healthRes = async () => await fetch(`http://127.0.0.1:${PORT}/api/health`);
const bucketKeys = async () => (await (await fetch(MOCK + '/__objects')).json()).keys;

// Objects are planted and removed with the real signed client rather than by
// reaching into the mock's memory, which also keeps the signing path under
// test on every run.
const { makeR2 } = require('../lib/r2');
const r2 = makeR2({ endpoint: MOCK, bucket: R2ENV.R2_BUCKET,
                    accessKeyId: R2ENV.R2_ACCESS_KEY_ID,
                    secretAccessKey: R2ENV.R2_SECRET_ACCESS_KEY });
const check = (h, name) => (h.checks || []).find(c => c.name === name);
const state = () => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'backup-state.json'), 'utf8')); }
                      catch (e) { return {}; } };

(async () => {
  console.log('\n=== Operations kit ===');
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });

  mock = spawn(process.execPath, [path.join(__dirname, 'r2mock.js')], {
    env: { ...process.env, PORT: String(MOCK_PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  mock.stdout.on('data', () => {}); mock.stderr.on('data', () => {});
  for (let i = 0; i < 40; i++) {
    try { await fetch(MOCK + '/__objects'); break; } catch (e) { await sleep(150); }
  }

  boot();
  await waitUp();

  // Give it something to lose.
  const email = 'ops' + Date.now() + '@test.local';
  const su = await (await fetch(`http://127.0.0.1:${PORT}/api/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' }),
  })).json();
  const tok = su.token;
  const photo = crypto.randomBytes(9000);
  const photoId = crypto.createHash('sha256').update(photo).digest('hex').slice(0, 32);
  await fetch(`http://127.0.0.1:${PORT}/api/blob`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
    body: JSON.stringify({ id: photoId, mime: 'image/jpeg', data: photo.toString('base64') }),
  });

  // ══════════════════════════════════════════════════════════════════════════
  section('health: severities are not interchangeable');
  let h = await health();
  ok('database is usable', check(h, 'database').level === 'ok', check(h, 'database'));
  ok('storage is reachable', check(h, 'storage').level === 'ok', check(h, 'storage'));

  // No backup has ever run. That is a warning, NOT an outage: returning 503
  // here would take a healthy server out of rotation.
  ok('a missing backup is a warning', check(h, 'backup').level === 'warn', check(h, 'backup'));
  ok('...and the server still reports itself usable', h.ok === true, h);
  ok('...with HTTP 200, so a monitor does not page', (await healthRes()).status === 200);
  ok('status is "degraded", not "down"', h.status === 'degraded', h.status);

  section('health: detail is not public');
  const pub = await health('?token=wrong-token-entirely');
  // The test talks to 127.0.0.1, which is trusted, so prove the token path
  // instead: a wrong token must not be what grants access.
  ok('loopback gets full detail', Array.isArray(h.checks), Object.keys(h));
  ok('the public shape carries no internals',
     !('free' in (pub.summary || {})) && typeof (pub.status) === 'string', pub);

  // ══════════════════════════════════════════════════════════════════════════
  section('backup: the round trip');
  let r = run('backup.js', ['--dry-run']);
  ok('a dry run succeeds', r.ok, r.out.slice(-200));
  ok('...and writes nothing to the bucket', (await bucketKeys()).filter(k => k.startsWith('backups/')).length === 0);
  ok('...and records no success', !state().lastSuccess, state());

  r = run('backup.js', []);
  ok('the real backup succeeds', r.ok, r.out.slice(-300));
  ok('it reports verifying the upload', /verified byte-for-byte/.test(r.out), r.out.slice(-200));

  const backups = (await bucketKeys()).filter(k => k.startsWith('backups/'));
  ok('one backup object is in the bucket', backups.length === 1, backups);
  ok('the state file records it', state().lastSuccess && state().lastKey === backups[0], state());

  section('backup: the stored bytes really are the database');
  const stored = await r2.get(backups[0]);
  ok('the object matches the recorded hash',
     crypto.createHash('sha256').update(stored).digest('hex') === state().lastSha256);
  const restored = zlib.gunzipSync(stored);
  ok('it gunzips to the recorded size', restored.length === state().lastBytes,
     { got: restored.length, want: state().lastBytes });
  fs.writeFileSync(path.join(SCRATCH, 'ops-peek.db'), restored);
  const peek = new DatabaseSync(path.join(SCRATCH, 'ops-peek.db'), { readOnly: true });
  const acc = peek.prepare('SELECT email FROM accounts WHERE email=?').get(email);
  ok('and the account really is inside it', acc && acc.email === email, acc);
  peek.close();

  section('health: a fresh backup clears the warning');
  h = await health();
  ok('backup check is now ok', check(h, 'backup').level === 'ok', check(h, 'backup'));
  ok('but the un-run restore check still warns', check(h, 'restore').level === 'warn', check(h, 'restore'));

  // ══════════════════════════════════════════════════════════════════════════
  section('restore check: the happy path');
  r = run('restore-check.js', []);
  ok('it passes', r.ok, r.out.slice(-400));
  ok('it reports booting a server on the restored copy', /served/.test(r.out), r.out.slice(-200));
  ok('the state records the success', state().lastRestoreOk === true, state());

  h = await health();
  ok('health is fully clear now except disk',
     (h.checks || []).filter(c => c.level !== 'ok' && c.name !== 'disk').length === 0,
     (h.checks || []).filter(c => c.level !== 'ok'));

  // ══════════════════════════════════════════════════════════════════════════
  // A check that cannot fail proves nothing. These are the cases that matter.
  section('restore check: a corrupt backup must FAIL');
  const goodBody = await r2.get(backups[0]);

  const truncKey = 'backups/buildlog-2030-01-01T0300Z.db.gz';
  await r2.put(truncKey, goodBody.subarray(0, Math.floor(goodBody.length * 0.5)), 'application/gzip');
  r = run('restore-check.js', []);
  ok('a truncated backup is rejected', !r.ok, r.out.slice(-200));
  ok('...and named as corrupt rather than something vague',
     /corrupt or truncated/.test(r.out), r.out.slice(-250));
  ok('...and the failure is recorded against the right key',
     state().lastRestoreOk === false && state().lastRestoreKey === truncKey, state());

  section('health escalates a failed restore WITHOUT calling the service down');
  h = await health();
  ok('the restore check reports a problem', check(h, 'restore').level === 'warn', check(h, 'restore'));
  ok('...marked urgent', check(h, 'restore').urgent === true, check(h, 'restore'));
  ok('...surfaced at the top level for the watchdog', h.urgent === true, h);
  // The distinction this whole design turns on.
  ok('the service is NOT reported as down', h.ok === true && h.status === 'degraded', h);
  ok('...and still answers 200, so it stays in rotation', (await healthRes()).status === 200);
  await r2.del(truncKey);

  section('restore check: a valid gzip that is not our database must FAIL');
  const wrongDb = path.join(SCRATCH, 'ops-wrong.db');
  fs.rmSync(wrongDb, { force: true });
  const w = new DatabaseSync(wrongDb); w.exec('CREATE TABLE something_else (x)'); w.close();
  const wrongKey = 'backups/buildlog-2030-01-02T0300Z.db.gz';
  await r2.put(wrongKey, zlib.gzipSync(fs.readFileSync(wrongDb)), 'application/gzip');
  r = run('restore-check.js', []);
  ok('the wrong database is rejected', !r.ok, r.out.slice(-200));
  ok('...naming the tables that are missing',
     /missing tables:/.test(r.out) && /accounts/.test(r.out), r.out.slice(-250));
  await r2.del(wrongKey);

  section('restore check: back to green once a good backup is newest again');
  run('backup.js', []);
  r = run('restore-check.js', []);
  ok('it passes again', r.ok, r.out.slice(-250));
  ok('and health clears', check(await health(), 'restore').level === 'ok');

  // ══════════════════════════════════════════════════════════════════════════
  section('retention: independent tiers, not shared counters');
  const { planRetention, keyFor, stamp } = require('../tools/backup.js');
  const end = new Date(Date.UTC(2026, 8, 19, 3, 12));
  const nightly = [];
  for (let i = 0; i < 400; i++) nightly.push(keyFor(stamp(new Date(end - i * 86400000))));
  let plan = planRetention(nightly);
  const days = new Set(plan.keep.map(k => k.at.toISOString().slice(0, 10)));

  ok('the last 7 days are all kept', plan.keep.filter(k => k.why === 'daily').length === 7,
     plan.keep.filter(k => k.why === 'daily').length);
  ok('history reaches back about six months',
     (end - plan.keep[plan.keep.length - 1].at) / 86400000 > 140,
     Math.round((end - plan.keep[plan.keep.length - 1].at) / 86400000) + ' days');
  ok('a manageable number survives', plan.keep.length >= 12 && plan.keep.length <= 18, plan.keep.length);
  ok('nothing is kept twice', days.size === plan.keep.length, { days: days.size, keep: plan.keep.length });
  ok('everything else is dropped', plan.keep.length + plan.drop.length === nightly.length);

  // The shape that breaks order-dependent pruning: several per day.
  const twice = [];
  for (let i = 0; i < 300; i++) twice.push(keyFor(stamp(new Date(end - i * 43200000))));
  plan = planRetention(twice);
  const twiceDays = plan.keep.map(k => k.at.toISOString().slice(0, 10));
  ok('with two backups a day, only one per day survives',
     new Set(twiceDays).size === twiceDays.length, twiceDays);

  ok('an unparseable key is left alone rather than deleted',
     planRetention(['backups/notes.txt', 'backups/README']).drop.length === 0);

  section('retention: pruning really removes objects');
  // Plant a year of old backups beside the real one and let the tool prune.
  for (let i = 1; i <= 90; i++) {
    await r2.put(keyFor(stamp(new Date(Date.now() - i * 86400000))),
                 Buffer.from('x'), 'application/gzip');
  }
  const before = (await bucketKeys()).filter(k => k.startsWith('backups/')).length;
  r = run('backup.js', []);
  const after = (await bucketKeys()).filter(k => k.startsWith('backups/')).length;
  ok('the bucket was pruned', after < before, { before, after });
  ok('...to the retention plan, not to zero', after >= 10 && after <= 20, after);
  ok('...and the newest backup is still there',
     (await bucketKeys()).includes(state().lastKey), state().lastKey);
  ok('...and it still restores', run('restore-check.js', []).ok);

  // ══════════════════════════════════════════════════════════════════════════
  section('watchdog: alerts on change, then stops talking');
  const { decide } = require('../tools/watchdog.js');
  const warnDisk = [{ id: 'disk', level: 'warn', detail: 'disk filling: 3 GB free' }];

  let st = { open: {} };
  let d = decide(warnDisk, st);
  ok('a new problem fires', d.fire.length === 1 && d.fire[0].kind === 'new', d.fire);

  st = { open: d.nextOpen };
  d = decide(warnDisk, st);
  ok('the same problem five minutes later does not', d.fire.length === 0, d.fire);

  d = decide([{ id: 'disk', level: 'fail', detail: 'disk almost full: 0.4 GB free' }], st);
  ok('but getting worse does', d.fire.length === 1 && d.fire[0].kind === 'changed', d.fire);

  section('watchdog: a long-running problem reminds once a day');
  const old = new Date(Date.now() - 25 * 3600000).toISOString();
  st = { open: { disk: { level: 'warn', detail: warnDisk[0].detail, since: old, lastAlert: old } } };
  d = decide(warnDisk, st);
  ok('after 24h it speaks up again', d.fire.length === 1 && d.fire[0].kind === 'reminder', d.fire);

  const recent = new Date(Date.now() - 2 * 3600000).toISOString();
  st = { open: { disk: { level: 'warn', detail: warnDisk[0].detail, since: old, lastAlert: recent } } };
  ok('two hours after the last one, it stays quiet', decide(warnDisk, st).fire.length === 0);

  section('watchdog: recovery is announced');
  st = { open: { disk: { level: 'warn', detail: warnDisk[0].detail, since: old, lastAlert: old } } };
  d = decide([{ id: 'disk', level: 'ok', detail: 'plenty' }], st);
  ok('the recovery is reported', d.clear.length === 1 && d.clear[0].id === 'disk', d.clear);
  ok('and the problem is closed out', !d.nextOpen.disk, d.nextOpen);
  ok('so it does not fire again', decide([{ id: 'disk', level: 'ok', detail: 'plenty' }],
                                         { open: d.nextOpen }).fire.length === 0);

  section('watchdog: independent problems track independently');
  st = { open: {} };
  d = decide([{ id: 'disk', level: 'warn', detail: 'a' }, { id: 'backup', level: 'warn', detail: 'b' }], st);
  ok('both fire the first time', d.fire.length === 2, d.fire.map(f => f.id));
  st = { open: d.nextOpen };
  d = decide([{ id: 'disk', level: 'warn', detail: 'a' }, { id: 'backup', level: 'ok', detail: 'fixed' }], st);
  ok('one recovering does not re-alert the other', d.fire.length === 0, d.fire);
  ok('and the recovery is still reported', d.clear.length === 1 && d.clear[0].id === 'backup', d.clear);

  section('watchdog: it notices a server that is not there');
  srv.kill('SIGKILL'); await sleep(700);
  const down = run('watchdog.js', ['--quiet']);
  ok('it exits non-zero when the server is down', !down.ok, down.code);
  ok('and says what to run', /systemctl status buildlogger/.test(down.out), down.out.slice(-200));

  console.log(`\n${pass}/${pass + fail} passed`);
  await stopOwned();
  if (OWN_DATA && !fail) fs.rmSync(DATA, { recursive: true, force: true });
  if (!fail) fs.rmSync(SCRATCH, { recursive: true, force: true });
  else console.log('ops data kept for inspection: ' + DATA);
  process.exit(fail ? 1 : 0);
})().catch(async e => {
  console.error(e);
  await stopOwned();
  console.log('ops data kept for inspection: ' + DATA);
  process.exit(1);
});

// Stop only the children this run spawned (by handle, never by name: a shared
// host may be running someone else's r2mock.js), and wait for them to exit.
async function stopOwned() {
  await Promise.all([srv, mock].filter(c => c && c.exitCode === null && c.signalCode === null).map(c =>
    new Promise(resolve => { c.once('exit', resolve); c.kill('SIGKILL'); })));
}
