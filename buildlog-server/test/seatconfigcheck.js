// A paying account's team changes while the server has no Stripe settings (a
// bad deploy, a missing key) must stay owed and reach Stripe once the settings
// are back (Codex review of e4d241a, Dec 17 2026, item 6). Mock Stripe only.
// Starts its own servers:  node test/seatconfigcheck.js
const path = require('path'), fs = require('fs'), os = require('os');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const mock = require('./stripemock');
const PORT = Number(process.env.SEATCFG_PORT || 3121), BASE = 'http://localhost:' + PORT;
const MOCK_PORT = Number(process.env.STRIPE_MOCK_PORT || 4242);
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const wait = ms => new Promise(r => setTimeout(r, ms));
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_buildlogger',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_secret_for_buildlogger', STRIPE_API_BASE: 'http://localhost:' + MOCK_PORT,
  STRIPE_PRICE_FEE_CREW: 'price_fee_crew', STRIPE_PRICE_SEAT_CREW: 'price_seat_crew',
  STRIPE_PRICE_FEE_COMPANY: 'price_fee_co', STRIPE_PRICE_SEAT_COMPANY: 'price_seat_co',
  STRIPE_PRICE_FEE_ENTERPRISE: 'price_fee_ent', STRIPE_PRICE_SEAT_ENTERPRISE: 'price_seat_ent',
  STRIPE_PRICE_STORAGE: 'price_storage',
};
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'blseatcfg-'));

async function start(extra) {
  const env = { ...process.env, DATA_DIR: DIR, PORT: String(PORT), SEAT_SYNC_RETRY_MS: '1000', ...extra };
  Object.keys(STRIPE_ENV).forEach(k => { if (!(k in (extra || {}))) delete env[k]; });
  const child = spawn(process.execPath, [process.env.SERVER_JS || path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/api/ping')).ok) return child; } catch (e) {} await wait(150); }
  throw new Error('server did not start');
}
const stop = child => new Promise(r => { child.once('exit', r); child.kill(); });
async function req(method, p, body, token) {
  const r = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
const owed = () => {
  const db = new DatabaseSync(path.join(DIR, 'buildlog.db'), { readOnly: true });
  const rows = db.prepare(`SELECT * FROM pending_cleanup WHERE kind='seat-sync'`).all();
  db.close(); return rows;
};

(async () => {
  await mock.listen(MOCK_PORT);
  const sub = mock.makeSub('cus_cfg', [{ price: 'price_fee_crew', quantity: 1 }, { price: 'price_storage', quantity: 1 }], { id: 'sub_cfg_test' });
  mock.state.subs[sub.id] = sub;
  const seats = () => sub.items.data.filter(i => /^price_seat_/.test(i.price.id)).reduce((n, i) => n + Number(i.quantity), 0);

  // 1 · A server with no Stripe settings, and a paying account on it.
  let srv = await start({});
  const su = await req('POST', '/api/signup', { company: 'Cfg Co', name: 'Owner', email: 'cfg' + Date.now() + '@test.local', password: 'pw123456' });
  const tok = su.body.token, id = su.body.user.id;
  const db = new DatabaseSync(path.join(DIR, 'buildlog.db'));
  db.prepare(`UPDATE accounts SET stripe_sub_id=?, sub_status='active', stripe_customer_id='cus_cfg' WHERE id=?`).run(sub.id, id);
  db.close();
  const add = await req('POST', '/api/members', { name: 'Kim', email: 'kim' + Date.now() + '@t.local', invite: false }, tok);
  ok('a team member is added while Stripe is not configured', add.status === 200, add.body);
  await wait(1500);
  ok('nothing reaches Stripe yet', seats() === 0, sub.items.data);
  const o = owed();
  ok('the change is kept as owed, not dropped', o.length === 1 && o[0].ref === String(id), o);
  ok('...saying why', o[0] && /not configured/i.test(o[0].last_error), o[0]);
  await wait(1500);
  ok('retrying without the settings keeps it owed (still one row)', owed().length === 1, owed());
  await stop(srv);

  // 2 · The settings come back.
  srv = await start(STRIPE_ENV);
  let t = Date.now();
  while (Date.now() - t < 8000 && seats() !== 1) await wait(100);
  ok('once Stripe is configured again, the owed seat lands', seats() === 1, sub.items.data.map(i => [i.price.id, i.quantity]));
  const updates = mock.state.calls.filter(c => c.method === 'POST' && c.path === '/v1/subscriptions/' + sub.id && c.body.items).length;
  ok('...in one change', updates === 1, updates);
  ok('...storage untouched', sub.items.data.some(i => i.price.id === 'price_storage' && Number(i.quantity) === 1));
  await wait(500);
  ok('...and nothing is owed any more', owed().length === 0, owed());
  await stop(srv);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
