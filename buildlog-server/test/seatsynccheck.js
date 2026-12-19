// seatsynccheck.js — team changes reach the live Stripe subscription (Codex
// review, Dec 17 2026, item E). Against the local Stripe mock only; nothing is
// charged. Adding, removing, turning off and back on a member must move the
// seat quantity (and the tier, at a crossover) with no checkout involved;
// retries must not double-adjust; an outage must be retried until it lands.
//   Server env: the Stripe mock settings (see run_mock_tests / stripecheck),
//   SEAT_SYNC_RETRY_MS=1000, DATA_DIR=<dir>
//   BASE=http://localhost:3118 DATA_DIR=<dir> node test/seatsynccheck.js
const crypto = require('crypto'), path = require('path');
const mock = require('./stripemock');
const BASE = process.env.BASE || 'http://localhost:3118';
const WH_SECRET = 'whsec_test_secret_for_buildlogger';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));

async function req(method, p, body, token) {
  const r = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}
async function webhook(type, object) {
  const evt = { id: 'evt_seat_' + crypto.randomBytes(6).toString('hex'), object: 'event', type,
                created: Math.floor(Date.now() / 1000), data: { object } };
  const payload = JSON.stringify(evt);
  const ts = Math.floor(Date.now() / 1000);
  const mac = crypto.createHmac('sha256', WH_SECRET).update(`${ts}.${payload}`).digest('hex');
  return fetch(BASE + '/api/stripe/webhook', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${mac}` }, body: payload });
}

let SUB = null;
const lines = () => {
  const items = mock.state.subs[SUB].items.data;
  const fee = items.filter(i => /^price_fee_/.test(i.price.id));
  const seat = items.filter(i => /^price_seat_/.test(i.price.id));
  const store = items.find(i => i.price.id === 'price_storage');
  return { fee: fee.map(i => i.price.id).join('+'), seatPrice: seat.map(i => i.price.id).join('+'),
           seats: seat.reduce((n, i) => n + Number(i.quantity), 0), blocks: store ? Number(store.quantity) : 0 };
};
const updates = () => mock.state.calls.filter(c => c.method === 'POST' && c.path === '/v1/subscriptions/' + SUB && c.body.items).length;
// Wait until the subscription shows `seats` per-person lines (or time out).
async function settle(seats, ms = 4000) {
  const t = Date.now();
  while (Date.now() - t < ms) { if (lines().seats === seats) { await wait(150); return true; } await wait(50); }
  return false;
}
function owed(accountId) {
  const dir = process.env.DATA_DIR;
  if (!dir) return null;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'buildlog.db'), { readOnly: true });
  const rows = db.prepare(`SELECT * FROM pending_cleanup WHERE kind='seat-sync' AND ref=?`).all(String(accountId));
  db.close();
  return rows;
}

(async () => {
  await mock.listen(Number(process.env.STRIPE_MOCK_PORT || 4242));   // the server's STRIPE_API_BASE port
  const email = 'seats' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Seat Co', name: 'Owner', email, password: 'pw123456' });
  const tok = su.body.token, accountId = su.body.user.id;
  ok('owner signs up', !!tok);

  // A live subscription for one person plus two storage blocks, set up the way
  // Checkout leaves it.
  await req('POST', '/api/billing/checkout', { blocks: 2 }, tok);
  const customerId = Object.keys(mock.state.customers).pop();
  const sub = mock.makeSub(customerId, [{ price: 'price_fee_crew', quantity: 1 }, { price: 'price_storage', quantity: 2 }],
                           { metadata: { accountId: String(accountId) } });
  mock.state.subs[sub.id] = sub; SUB = sub.id;
  await webhook('checkout.session.completed', { id: 'cs_seat', object: 'checkout.session', customer: customerId,
                                                subscription: sub.id, metadata: { accountId: String(accountId) } });
  const b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('the subscription is live', b.subscription.status === 'active' && b.subscription.id === sub.id, b.subscription);

  section('adding a team member raises the seat line, with no checkout');
  const before = updates();
  const coCalls = () => mock.state.calls.filter(c => c.path === '/v1/checkout/sessions').length;
  const co0 = coCalls();
  const m1 = (await req('POST', '/api/members', { name: 'Ann', email: 'ann.' + Date.now() + '@t.local', invite: false }, tok)).body.member;
  ok('one person added → one seat billed', await settle(1), lines());
  ok('...by exactly one change to the subscription', updates() - before === 1, updates() - before);
  ok('...and no new Checkout', coCalls() === co0);
  ok('storage blocks untouched', lines().blocks === 2, lines());

  section('quick changes do not double-adjust');
  const u0 = updates();
  const added = await Promise.all(['Bo', 'Cy', 'Di'].map(n =>
    req('POST', '/api/members', { name: n, email: n.toLowerCase() + '.' + Date.now() + '@t.local', invite: false }, tok)));
  ok('three more added together', added.every(r => r.status === 200));
  ok('the seat line lands on 4', await settle(4), lines());
  ok('...in at most three changes, never more than the adds', updates() - u0 <= 3, updates() - u0);
  const u1 = updates();
  await req('PATCH', '/api/members/' + m1.id, { title: 'Foreman' }, tok);   // nothing to do with seats
  await wait(500);
  ok('an edit that does not change the headcount changes nothing at Stripe', updates() === u1, updates() - u1);

  section('turning off, back on, and removing');
  await req('PATCH', '/api/members/' + m1.id, { disabled: true }, tok);
  ok('turned off → 3 seats', await settle(3), lines());
  await req('PATCH', '/api/members/' + m1.id, { disabled: false }, tok);
  ok('turned back on → 4 seats', await settle(4), lines());
  await req('DELETE', '/api/members/' + added[0].body.member.id, undefined, tok);
  ok('removed → 3 seats', await settle(3), lines());

  section('crossing into the next tier swaps the lines, never adds a second fee');
  const more = [];
  for (let i = 0; i < 7; i++) more.push((await req('POST', '/api/members', { name: 'P' + i, email: `p${i}.${Date.now()}@t.local`, invite: false }, tok)).body.member);
  ok('11 people → 10 seats', await settle(10), lines());
  ok('...on the Company tier fee', lines().fee === 'price_fee_co', lines());
  ok('...and the Company seat price', lines().seatPrice === 'price_seat_co', lines());
  const plan = (await req('GET', '/api/billing', undefined, tok)).body.plan;
  ok('the account reads as Company', plan === 'company', plan);
  await req('DELETE', '/api/members/' + more[0].id, undefined, tok);
  ok('back to 10 people → Crew again, 9 seats', await settle(9) && lines().fee === 'price_fee_crew' && lines().seatPrice === 'price_seat_crew', lines());

  section('an outage is retried until it lands, once');
  mock.state.failUpdates = 1000;
  await req('DELETE', '/api/members/' + more[1].id, undefined, tok);
  await wait(600);
  ok('while Stripe is down the line stays put', lines().seats === 9, lines());
  const o = owed(accountId);
  if (o) ok('...and the change is recorded as owed (one row)', o.length === 1, o);
  await req('DELETE', '/api/members/' + more[2].id, undefined, tok);
  await wait(600);
  const o2 = owed(accountId);
  if (o2) ok('a second change while down is still one owed row', o2.length === 1, o2);
  mock.state.failUpdates = 0;
  const u2 = updates();
  ok('when Stripe is back, the retry brings it to 7 seats', await settle(7, 6000), lines());
  ok('...in a single change', updates() - u2 === 1, updates() - u2);
  const o3 = owed(accountId);
  if (o3) ok('...and nothing is owed any more', o3.length === 0, o3);
  await wait(2500);
  ok('later retries find nothing to do', updates() - u2 === 1, updates() - u2);
  ok('storage blocks still untouched', lines().blocks === 2, lines());

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
