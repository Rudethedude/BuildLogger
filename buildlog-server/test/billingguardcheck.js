// Self-contained, mock-only regression: never enable purchases without a
// webhook signing secret. No external Stripe requests or credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mock = require('./stripemock');
const BASE = 'http://localhost:18114';
const env = {
  STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_buildlogger',
  STRIPE_API_BASE: 'http://localhost:4242', STRIPE_PRICE_STORAGE: 'price_storage',
  STRIPE_PRICE_FEE_CREW: 'price_fee_crew', STRIPE_PRICE_SEAT_CREW: 'price_seat_crew',
  STRIPE_PRICE_FEE_COMPANY: 'price_fee_co', STRIPE_PRICE_SEAT_COMPANY: 'price_seat_co',
  STRIPE_PRICE_FEE_ENTERPRISE: 'price_fee_ent', STRIPE_PRICE_SEAT_ENTERPRISE: 'price_seat_ent',
};
async function req(method, endpoint, token, body) {
  const r = await fetch(BASE + endpoint, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
}
async function scenario(secret) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billingguard-'));
  const server = spawn(process.execPath, [process.env.SERVER_JS || path.join(__dirname, '../server.js')], {
    env: { ...process.env, ...env, STRIPE_WEBHOOK_SECRET: secret, DATA_DIR: dir, PORT: '18114' },
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let n = 0; n < 60; n++) {
      if (server.exitCode !== null) throw new Error('test server exited during startup');
      try { if ((await fetch(BASE + '/api/ping')).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'test server starts');
    const signup = await req('POST', '/api/signup', null, {
      name: 'Owner', email: 'guard@test.local', password: 'pw123456',
    });
    const token = signup.body.token;
    assert.ok(token, 'owner signs in');
    const billing = await req('GET', '/api/billing', token);
    assert.equal(billing.body.stripe.configured, !!secret, 'readiness requires webhook secret');
    const before = mock.state.calls.length;
    const checkout = await req('POST', '/api/billing/checkout', token, {});
    assert.equal(checkout.status, secret ? 200 : 503);
    if (!secret) {
      assert.ok(checkout.body.missing.includes('STRIPE_WEBHOOK_SECRET'));
      assert.equal(mock.state.calls.length, before, 'no Stripe calls when webhook is unconfigured');
    } else assert.ok(checkout.body.url, 'complete configuration creates checkout');
    console.log('PASS: webhook secret ' + (secret ? 'present' : 'missing'));
  } finally {
    if (server.exitCode === null) await new Promise(r => { server.once('exit', r); server.kill(); });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
(async () => {
  await mock.listen(4242);
  let done = 0;
  try { await scenario(''); done++; await scenario('whsec_test_secret_for_buildlogger'); done++; }
  finally { await new Promise(r => mock.server.close(r)); console.log(`${done}/2 passed`); }
})().catch(e => { console.error(e); process.exitCode = 1; });
