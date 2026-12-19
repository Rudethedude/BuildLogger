// billingharness.js — shared by checkoutcheck and lifecyclecheck: start and
// restart a server wired to the Stripe mock, sign webhooks the way Stripe
// does, and keep score. Dummy keys only; nothing leaves this machine.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const WH_SECRET = 'whsec_test_secret_for_buildlogger';
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_buildlogger',
  STRIPE_WEBHOOK_SECRET: WH_SECRET, STRIPE_API_BASE: 'http://localhost:4242',
  STRIPE_PRICE_FEE_CREW: 'price_fee_crew', STRIPE_PRICE_SEAT_CREW: 'price_seat_crew',
  STRIPE_PRICE_FEE_COMPANY: 'price_fee_co', STRIPE_PRICE_SEAT_COMPANY: 'price_seat_co',
  STRIPE_PRICE_FEE_ENTERPRISE: 'price_fee_ent', STRIPE_PRICE_SEAT_ENTERPRISE: 'price_seat_ent',
  STRIPE_PRICE_STORAGE: 'price_storage',
};

function harness(port) {
  const BASE = 'http://localhost:' + port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-' + port + '-'));
  const log = fs.openSync(path.join(dataDir, 'server.log'), 'a');
  let child = null, pass = 0, fail = 0, evtSeq = 0;

  const h = {
    BASE, dataDir,
    ok(name, cond, extra) {
      if (cond) { pass++; console.log('  ✓ ' + name); }
      else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 400) : '')); }
    },
    section: t => console.log('\n--- ' + t + ' ---'),
    async start(extraEnv = {}) {
      const env = { ...process.env, ...STRIPE_ENV, PORT: String(port), DATA_DIR: dataDir,
                    SEAT_SYNC_RETRY_MS: '600000', ...extraEnv };
      for (const k of Object.keys(env)) if (/^(R2_|SMTP_)/.test(k)) delete env[k];
      child = spawn(process.execPath, [process.env.SERVER_JS || path.join(__dirname, '..', 'server.js')],
                    { env, stdio: ['ignore', log, log] });
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null) throw new Error('server exited during start; see ' + dataDir);
        try { if ((await fetch(BASE + '/api/ping')).ok) return; } catch {}
        await new Promise(r => setTimeout(r, 100));
      }
      throw new Error('server did not start');
    },
    alive: () => !!child && child.exitCode === null && child.signalCode === null,
    async stop() {
      if (h.alive()) await new Promise(r => { child.once('exit', r); child.kill('SIGKILL'); });
    },
    async req(method, p, body, token) {
      const headers = {};
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = 'Bearer ' + token;
      const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      let j = null; try { j = await r.json(); } catch {}
      return { status: r.status, body: j };
    },
    async signup(tag) {
      const email = `${tag}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@test.local`;
      const r = await h.req('POST', '/api/signup', { company: tag + ' Co', name: 'Owner', email, password: 'pw123456' });
      if (!r.body || !r.body.token) throw new Error('signup failed: ' + JSON.stringify(r));
      return { token: r.body.token, id: r.body.user.id, email };
    },
    async webhook(type, object, opts = {}) {
      const evt = { id: opts.id || `evt_${type}_${++evtSeq}_${Date.now()}`, object: 'event', type,
                    created: Math.floor(Date.now() / 1000), data: { object } };
      const payload = JSON.stringify(evt);
      const ts = Math.floor(Date.now() / 1000);
      const mac = crypto.createHmac('sha256', WH_SECRET).update(`${ts}.${payload}`).digest('hex');
      const r = await fetch(BASE + '/api/stripe/webhook', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body: payload });
      let j = null; try { j = await r.json(); } catch {}
      return { status: r.status, body: j, id: evt.id };
    },
    async finish(mock) {
      h.ok('the server is still running at the end', h.alive());
      await h.stop();
      fs.closeSync(log);
      if (mock) await new Promise(r => mock.server.close(r));
      console.log(`\n${pass}/${pass + fail} passed`);
      if (!fail) fs.rmSync(dataDir, { recursive: true, force: true });
      else console.log('server log kept in', dataDir);
      process.exit(fail ? 1 : 0);
    },
  };
  return h;
}

module.exports = { harness, WH_SECRET, STRIPE_ENV };
