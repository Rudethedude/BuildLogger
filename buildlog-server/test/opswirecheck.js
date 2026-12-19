// opswirecheck.js — the real server.js turns the same-disk scheduler on,
// reports it in /api/health, delivers its failure alerts through the server's
// own mailer, and stops it cleanly on SIGTERM. Nothing leaves the machine:
// SMTP is a local sink, R2 is deliberately unconfigured so the scheduled
// backup fails and must raise an alert.
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sinkLib = require('./mailsink');

let passed = 0, failed = 0;
const ok = (label, cond, extra) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.unref(); s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
const dirs = [];

async function boot(extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opswire-')); dirs.push(dir);
  const port = await freePort();
  const env = { ...process.env, DATA_DIR: dir, PORT: String(port), ...extraEnv };
  for (const k of Object.keys(env)) {
    if (/^(SMTP_|STRIPE_|R2_|ALERT_|NTFY_|OPS_|NODE_ENV$)/.test(k) && !(k in extraEnv)) delete env[k];
  }
  const server = spawn(process.execPath, [process.env.SERVER_JS || path.join(__dirname, '../server.js')],
                       { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let n = 0; n < 100; n++) {
    if (server.exitCode !== null) throw new Error('server exited during startup:\n' + log);
    try { if ((await fetch(base + '/api/ping')).ok) break; } catch {}
    await wait(100);
  }
  return { server, dir, base, log: () => log };
}
const health = async s => {
  const r = await fetch(s.base + '/api/health');
  const b = await r.json();
  return (b.checks || []);
};
const exitOf = s => new Promise(r => {
  if (s.server.exitCode !== null) return r({ code: s.server.exitCode, signal: s.server.signalCode });
  s.server.once('exit', (code, signal) => r({ code, signal }));
});

(async () => {
  let sink = null;
  const servers = [];
  try {
    section('scheduler stays off by default (dev / tests)');
    const quiet = await boot({}); servers.push(quiet);
    const qc = await health(quiet);
    ok('health lists checks for a loopback caller', qc.length > 0, qc);
    ok('no scheduler check without NODE_ENV=production or OPS_SCHEDULER=on',
       !qc.some(c => c.name === 'scheduler'), qc.map(c => c.name));
    quiet.server.kill('SIGTERM');
    const qe = await exitOf(quiet);
    ok('without the scheduler, SIGTERM keeps the default behaviour', qe.signal === 'SIGTERM' || qe.code !== null, qe);

    section('OPS_SCHEDULER=on: failing backup alerts through the server mailer');
    const sinkPort = await freePort();
    sink = await sinkLib.start(sinkPort);
    const on = await boot({
      OPS_SCHEDULER: 'on', OPS_TICK_SECONDS: '1', OPS_STARTUP_GRACE_MINUTES: '0.01',
      SMTP_URL: `smtp://mailer:sink-test-password@127.0.0.1:${sinkPort}`,
      SMTP_FROM: 'BuildLogger test <ops@localhost>',
      ALERT_EMAIL: 'owner@example.test',
    }); servers.push(on);
    ok('boot log says the scheduler is on with email alerts',
       /scheduler on: .*alerts via email/.test(on.log()), on.log().split('\n').filter(l => /ops|scheduler/.test(l)));

    let alertMsg = null, sched = null;
    for (let n = 0; n < 150 && !alertMsg; n++) {
      await wait(200);
      alertMsg = sink.messages.find(m => m.to.some(t => /owner@example\.test/.test(t)) && /backup/i.test(m.data));
    }
    ok('a backup failure alert reached ALERT_EMAIL through the SMTP sink', !!alertMsg,
       { messages: sink.messages.length, log: on.log().slice(-1500) });
    ok('the alert subject names the failed scheduled job',
       !!alertMsg && /scheduled backup FAILED/i.test(alertMsg.data));

    const statePath = path.join(on.dir, 'ops-schedule.json');
    for (let n = 0; n < 50; n++) {
      sched = (await health(on)).find(c => c.name === 'scheduler');
      try {
        const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (sched && st.outbox && st.outbox.length === 0) break;
      } catch {}
      await wait(200);
    }
    ok('/api/health includes the scheduler check', !!sched, sched);
    ok('scheduler check warns (never fails) about the failed backup',
       !!sched && sched.level === 'warn' && /backup/.test(sched.detail), sched);
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    ok('outcome persisted in DATA_DIR/ops-schedule.json', st.jobs && st.jobs.backup && st.jobs.backup.lastResult
       && st.jobs.backup.lastResult !== 'ok', st.jobs && st.jobs.backup);
    ok('delivered alert removed from the outbox', Array.isArray(st.outbox) && st.outbox.length === 0, st.outbox);

    section('SIGTERM stops the scheduler cleanly');
    on.server.kill('SIGTERM');
    const oe = await exitOf(on);
    ok('server exits 0 after stopping the scheduler', oe.code === 0, oe);
    ok('job lock released', !fs.existsSync(path.join(on.dir, 'ops-job.lock')));

    section('undelivered alert stays queued when SMTP refuses it');
    sink.mode = 'reject-rcpt';
    sink.messages.length = 0;
    const refused = await boot({
      OPS_SCHEDULER: 'on', OPS_TICK_SECONDS: '1', OPS_STARTUP_GRACE_MINUTES: '0.01',
      SMTP_URL: `smtp://mailer:sink-test-password@127.0.0.1:${sinkPort}`,
      ALERT_EMAIL: 'owner@example.test',
    }); servers.push(refused);
    let rs = null;
    for (let n = 0; n < 150; n++) {
      await wait(200);
      try { rs = JSON.parse(fs.readFileSync(path.join(refused.dir, 'ops-schedule.json'), 'utf8')); } catch {}
      if (rs && rs.outbox && rs.outbox.length && rs.lastAlertError) break;
    }
    ok('refused alert is kept in the outbox, not claimed as sent',
       !!rs && rs.outbox.length > 0 && sink.messages.length === 0, rs && { outbox: rs.outbox.length, err: rs.lastAlertError });
    const rsched = (await health(refused)).find(c => c.name === 'scheduler');
    ok('health warns that alerts were not delivered',
       !!rsched && rsched.level === 'warn' && /not delivered/.test(rsched.detail), rsched);
    refused.server.kill('SIGTERM');
    await exitOf(refused);
  } catch (e) {
    failed++; console.log('  ✗ crashed: ' + (e.stack || e));
  } finally {
    for (const s of servers) if (s.server.exitCode === null && s.server.signalCode === null) s.server.kill('SIGKILL');
    if (sink) await sink.close();
    if (!failed) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})();
