// mailcheck.js — email readiness and delivery against a local SMTP sink.
// Starts its own servers; nothing leaves the machine.
//
// Proves: nodemailer is a real dependency, health reports mail as working
// only once the SMTP server has answered, a refused message is reported as
// not emailed (and shows in health) instead of being claimed as sent, mail
// recovers when the SMTP server does, a wrong password or unreachable host
// is caught at boot, and the SMTP password never appears in health.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const sinkLib = require('./mailsink');

const PORT = 18119;
const BASE = `http://localhost:${PORT}`;
const SINK_PORT = 2526;
const PASS = 'sink-test-password';
const SMTP_URL = `smtp://mailer:${PASS}@127.0.0.1:${SINK_PORT}`;

let passed = 0, failed = 0;
const ok = (label, cond, extra) => {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '')); }
};
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));

async function req(method, endpoint, token, body) {
  const r = await fetch(BASE + endpoint, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, body: json };
}

async function boot(extraEnv) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcheck-'));
  const env = { ...process.env, DATA_DIR: dir, PORT: String(PORT), ...extraEnv };
  for (const k of Object.keys(env)) if (/^(SMTP_|STRIPE_|R2_|ALERT_)/.test(k) && !(k in extraEnv)) delete env[k];
  const server = spawn(process.execPath, [process.env.SERVER_JS || path.join(__dirname, '../server.js')],
                       { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let n = 0; n < 80; n++) {
    if (server.exitCode !== null) throw new Error('server exited during startup:\n' + log);
    try { if ((await fetch(BASE + '/api/ping')).ok) break; } catch {}
    await wait(100);
  }
  return { server, log: () => log };
}
async function stop(s) {
  if (s.server.exitCode === null) await new Promise(r => { s.server.once('exit', r); s.server.kill(); });
}
async function mailCheck() {
  const h = await req('GET', '/api/health');
  const checks = h.body.checks || [];
  return { status: h.status, overall: h.body.status, mail: checks.find(c => c.name === 'mail'),
           warned: checks.filter(c => c.level !== 'ok').map(c => c.name) };
}
// Boot verification runs in the background; give it a moment to land.
async function mailSettles(pred) {
  let m;
  for (let n = 0; n < 50; n++) { m = await mailCheck(); if (pred(m.mail || {})) return m; await wait(100); }
  return m;
}
async function owner(email) {
  const s = await req('POST', '/api/signup', null, { name: 'Owner', company: 'Mail Co', email, password: 'pw123456' });
  return s.body.token;
}
const invite = (token, email) => req('POST', '/api/invites', token,
  { email, name: 'Sub', projectId: 'p1', projectName: 'Kitchen' });

(async () => {
  require('nodemailer');   // resolves from package.json, not a manual install
  ok('nodemailer is installed from the declared dependency', true);
  const pkg = require('../package.json');
  ok('package.json declares nodemailer as a runtime dependency', !!(pkg.dependencies || {}).nodemailer);

  const sink = await sinkLib.start(SINK_PORT, { pass: PASS });
  try {
    section('SMTP working');
    let s = await boot({ SMTP_URL, SMTP_FROM: 'BuildLogger <noreply@test.local>' });
    try {
      let m = await mailSettles(x => x.detail === 'SMTP server accepting mail');
      ok('health reports mail working after the SMTP server answered', m.mail && m.mail.level === 'ok' && /accepting/.test(m.mail.detail), m);
      ok('and mail adds no warning to health', m.status === 200 && !(m.warned || []).includes('mail'), m);
      ok('boot log says verified, not just "configured"', /SMTP verified/.test(s.log()), s.log().slice(-400));
      const token = await owner('mail-owner@test.local');
      let r = await invite(token, 'sub1@test.local');
      ok('an accepted invite reports emailed', r.status === 200 && r.body.emailed === true, r.body);
      ok('and the sink received it, addressed to the invitee',
         sink.messages.length === 1 && sink.messages[0].to.some(t => t.includes('sub1@test.local')), sink.messages);
      ok('with the link in the message', sink.messages[0] && sink.messages[0].data.includes(r.body.token), null);

      section('SMTP refuses the recipient');
      sink.mode = 'reject-rcpt';
      r = await invite(token, 'sub2@test.local');
      ok('a refused invite reports not emailed', r.status === 200 && r.body.emailed === false, r.body);
      ok('the link is still returned so it can be sent by hand', r.status === 200 && /\/invite\?t=/.test(r.body.link || ''), r.body);
      m = await mailCheck();
      ok('health warns that email is not going out', m.mail && m.mail.level === 'warn' && /not going out/.test(m.mail.detail), m);
      ok('a mail problem degrades health but never takes it down', m.status === 200 && m.overall === 'degraded' && m.warned.includes('mail'), m);
      ok('the SMTP password is not in health', !JSON.stringify(m).includes(PASS), m);
      ok('nor in the server log', !s.log().includes(PASS));

      section('SMTP refuses the message body');
      sink.mode = 'reject-data';
      r = await invite(token, 'sub3@test.local');
      ok('a message refused at DATA reports not emailed', r.body && r.body.emailed === false, r.body);

      section('SMTP recovers');
      sink.mode = 'accept';
      const before = sink.messages.length;
      r = await invite(token, 'sub4@test.local');
      ok('the next invite is emailed', r.body && r.body.emailed === true, r.body);
      ok('and received', sink.messages.length === before + 1, sink.messages.length);
      m = await mailCheck();
      ok('health is back to working', m.mail && m.mail.level === 'ok' && !m.warned.includes('mail'), m);
    } finally { await stop(s); }

    section('wrong SMTP password');
    s = await boot({ SMTP_URL: `smtp://mailer:wrong-password-123@127.0.0.1:${SINK_PORT}` });
    try {
      const m = await mailSettles(x => x.level === 'warn');
      ok('caught at boot and shown in health', m.mail && m.mail.level === 'warn', m);
      ok('the wrong password is not echoed', !JSON.stringify(m).includes('wrong-password-123'), m);
      ok('boot log says not working', /SMTP NOT WORKING/.test(s.log()), s.log().slice(-400));
      ok('the server keeps running', s.server.exitCode === null);
    } finally { await stop(s); }

    section('SMTP host unreachable');
    s = await boot({ SMTP_URL: `smtp://mailer:${PASS}@127.0.0.1:1` });
    try {
      const m = await mailSettles(x => x.level === 'warn');
      ok('caught at boot and shown in health', m.mail && m.mail.level === 'warn', m);
      const token = await owner('unreachable@test.local');
      const r = await invite(token, 'subx@test.local');
      ok('an invite reports not emailed, without failing the request', r.status === 200 && r.body.emailed === false, r.body);
    } finally { await stop(s); }

    section('no SMTP configured');
    const count = sink.messages.length;
    s = await boot({});
    try {
      const m = await mailCheck();
      ok('health reports mail as optional and unconfigured', m.mail && m.mail.level === 'ok' && /not configured/.test(m.mail.detail), m);
      const token = await owner('nomail@test.local');
      const r = await invite(token, 'suby@test.local');
      ok('an invite reports not emailed and returns the link', r.body && r.body.emailed === false && !!r.body.link, r.body);
      ok('nothing was sent', sink.messages.length === count);
    } finally { await stop(s); }
  } finally { await sink.close(); }

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
