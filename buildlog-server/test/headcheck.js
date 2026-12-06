// The headcount IS the bill.
//
// This replaces the old overage suite, which tested a cap, a grace clock and
// seats that got bought for you. None of that exists any more: every person on
// the account is billed at the bracket they fall in, there is nothing to go
// over, and nobody is ever turned away. What is left to prove is narrower and
// more important:
//
//   1. the arithmetic — brackets are graduated, not cliff-edged
//   2. nobody is blocked, at any headcount, on any path
//   3. the bill moving is announced, once, before the invoice shows it
//   4. taking somebody off brings it straight back down
//   5. an invoice settles the baseline, so the notice goes quiet
//
// BASE is an ordinary server. BASE_PAID is wired to the Stripe mock with no
// trial, which is where the money has to actually move.
const BASE = process.env.BASE || 'http://localhost:3111';
const BASE_PAID = process.env.BASE_PAID || 'http://localhost:3117';
const crypto = require('crypto');
const mock = require('./stripemock');
const WH_SECRET = 'whsec_test_secret_for_buildlogger';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(base, method, path, body, token) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json',
               ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let out = null;
  try { out = await r.json(); } catch (e) {}
  return { status: r.status, body: out };
}

async function account(base, tag) {
  const email = `head.${tag}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@test.local`;
  const s = await req(base, 'POST', '/api/signup',
    { company: 'Head Co', name: 'Rudy', email, password: 'pw123456' });
  return { token: s.body && s.body.token, email, id: s.body && s.body.user && s.body.user.id };
}
const seatsOf = async (base, token) =>
  (await req(base, 'GET', '/api/billing', undefined, token)).body.seats;

// The office adding a roster row is a deliberate act at a desk. The path that
// matters on a job site is a crew phone signing in on the field code at six in
// the morning — that is how an account actually grows, so that is what these
// tests mostly do.
async function crewPhone(base, ownerToken, email, name) {
  const fc = await req(base, 'GET', '/api/field-code', undefined, ownerToken);
  const code = fc.body && fc.body.code;
  return req(base, 'POST', '/api/field-login', { email, code, name });
}
const addPerson = (base, token, name) =>
  req(base, 'POST', '/api/members', { name, invite: false, group: 'owner' }, token);

// Three tiers, each a service fee plus a rate for everyone after the first.
// You are on the cheapest one, which is all "expected" has to work out.
const TIERS = [{ name: 'Crew', fee: 29, rate: 15 },
               { name: 'Company', fee: 56, rate: 12 },
               { name: 'Enterprise', fee: 128, rate: 9 }];
const expected = people => Math.min(...TIERS.map(t => t.fee + t.rate * (people - 1)));
const tierAt = people => TIERS[TIERS.map(t => t.fee + t.rate * (people - 1))
  .indexOf(expected(people))];

(async () => {
  section('one person, one price');
  const a = await account(BASE, 'one');
  let s = await seatsOf(BASE, a.token);
  ok('a fresh account is one person', s.used === 1, s);
  ok('and costs the base and nothing else', s.total === 29 && s.seatsUSD === 0, s);
  ok('it is on Crew — the bottom of the cheapest tier, not a tier of its own',
     s.band === 'crew' && s.bandName === 'Crew' && s.fee === 29 && s.rate === 15, s);
  ok('the next person is priced before they arrive', s.nextSeat === 15, s);
  ok('and it is told where the next tier starts paying, not asked to choose one',
     s.nextTier === 'Company' && s.nextTierAt === 11 && s.saving === 0, s);
  ok('nothing has joined since the last invoice', s.added === 0 && s.addedSince === null, s);
  ok('there is no cap to report', s.owned === undefined && s.over === undefined, s);

  section('the crew phone is never turned away, and the bill says so');
  const m1 = await crewPhone(BASE, a.token, a.email, 'Mike Alvarez');
  ok('the phone was let in', m1.status === 200, m1.body);
  s = await seatsOf(BASE, a.token);
  ok('two people now', s.used === 2 && s.field === 1 && s.office === 1, s);
  ok('and the bill is $44', s.total === 44, s);
  ok('one person is on the seat line', s.billed === 1 && s.seatsUSD === 15, s);
  ok('still Crew, because Company has not started paying yet', s.band === 'crew', s);
  ok('the notice says one joined', s.added === 1, s);
  ok('it is dated', typeof s.addedSince === 'string' && s.addedSince.length > 10, s);
  ok('and it remembers what the last invoice said', s.wasTotal === 29, s);
  ok('two people is Crew', s.band === 'crew', s);

  section('the tier changes under you, and never costs a jump');
  // Eight more phones takes it to ten: every one of them at $15.
  for (let i = 2; i <= 9; i++) {
    const r = await crewPhone(BASE, a.token, a.email, 'Crew Member ' + i);
    if (r.status !== 200) ok('phone ' + i + ' was let in', false, r.body);
  }
  s = await seatsOf(BASE, a.token);
  ok('ten people', s.used === 10, s);
  ok('ten people cost $164', s.total === expected(10) && s.total === 164, s);
  ok('still on Crew at ten — Company costs exactly the same here',
     s.band === 'crew' && 56 + 12 * 9 === s.total, s);
  ok('so the eleventh is $12, not $15 — they are what moves the account over',
     s.nextSeat === 12, s);
  await crewPhone(BASE, a.token, a.email, 'Crew Member 10');
  s = await seatsOf(BASE, a.token);
  ok('eleven people', s.used === 11, s);
  ok('and the handover cost nothing extra: $164 to $176 is one person at $12',
     s.total === expected(11) && s.total === 176, s);
  ok('the account moved onto Company on its own', s.band === 'company' && s.fee === 56 && s.rate === 12, s);
  ok('the bill is the tier fee plus one line for everyone after the first',
     Array.isArray(s.lines) && s.lines.length === 1
     && s.lines[0].from === 2 && s.lines[0].to === 11 && s.lines[0].rate === 12, s.lines);
  ok('which adds up to the seat total', s.lines[0].usd === s.seatsUSD, s);
  ok('Company is reported as saving money against Crew',
     s.saving === 3 && s.below && s.below.name === 'Crew' && s.below.usd === 179, s);
  ok('per head falls as the crew grows', s.perHead < 29 && Math.round(s.perHead) === 16, s.perHead);
  ok('and never rises at the handover',
     (await seatsOf(BASE, a.token)).perHead <= 164 / 10, s.perHead);

  section('nobody is blocked — there is no cap to hit');
  const blocked = [];
  for (let i = 11; i <= 24; i++) {
    const r = await crewPhone(BASE, a.token, a.email, 'Crew Member ' + i);
    if (r.status !== 200) blocked.push({ i, status: r.status, body: r.body });
  }
  ok('fourteen more phones, none refused', blocked.length === 0, blocked.slice(0, 3));
  const desk = await addPerson(BASE, a.token, 'Dana at the desk');
  ok('and the office can still add a roster row', desk.status === 200, desk.body);
  s = await seatsOf(BASE, a.token);
  ok('twenty-six people', s.used === 26, s);
  ok('twenty-six people cost ' + expected(26), s.total === expected(26), s);
  ok('on Enterprise, at $9 a head', s.band === 'enterprise' && s.rate === 9 && s.fee === 128, s);
  ok('the twenty-seventh is $9', s.nextSeat === 9, s);
  ok('sub accounts come in with the top tier', s.subAccounts === true, s);
  ok('there is no tier above it to move to', s.nextTier === null && s.above === null, s);
  ok('at the handover Enterprise is $3 cheaper — all but nothing, by design',
     s.saving === 3 && s.below.name === 'Company', s);
  ok('still one line, because a tier is one rate', s.lines.length === 1, s.lines);

  section('a sub account is a headcount gate now, not a plan gate');
  const sub = await req(BASE, 'POST', '/api/members',
    { name: 'Inspector Reyes', email: `insp.${Date.now()}@test.local`, role: 'sub', invite: false }, a.token);
  ok('at twenty-six people a sub can have their own login', sub.status === 200, sub.body);
  const small = await account(BASE, 'small');
  const subNo = await req(BASE, 'POST', '/api/members',
    { name: 'Inspector Too Early', email: `insp2.${Date.now()}@test.local`, role: 'sub', invite: false }, small.token);
  ok('below it, the refusal explains what to do instead',
     subNo.status === 409 && /upload link/i.test(subNo.body.error || ''), subNo.body);
  ok('and names the headcount, not a plan', subNo.body.needsPeople === 26, subNo.body);

  section('taking somebody off brings it straight back down');
  const b = await account(BASE, 'shrink');
  await crewPhone(BASE, b.token, b.email, 'Temp Hand');
  const row = await addPerson(BASE, b.token, 'Second Hand');
  s = await seatsOf(BASE, b.token);
  ok('three people', s.used === 3 && s.total === expected(3), s);
  ok('two of the three joined since the baseline', s.added === 2 && s.billedPeople === 1, s);
  const mid = (await req(BASE, 'GET', '/api/members', undefined, b.token)).body;
  const id = (mid.members || []).find(m => m.name === 'Second Hand');
  const del = await req(BASE, 'DELETE', '/api/members/' + (id && id.id), undefined, b.token);
  ok('the row comes off', del.status === 200, del.body);
  ok('and the bill came down with it', del.body.seats.used === 2 && del.body.seats.total === 44, del.body.seats);
  ok('the notice counts who is actually here, not who ever was',
     del.body.seats.added === 1, del.body.seats);
  // All the way back to the baseline: the notice has to go away entirely, not
  // sit there claiming nought people joined.
  const temp = (await req(BASE, 'GET', '/api/members', undefined, b.token)).body;
  const dev = (temp.devices || []).find(d => d.name === 'Temp Hand');
  const delDev = await req(BASE, 'DELETE', '/api/field-code/device/' + (dev && dev.id), undefined, b.token);
  ok('the phone comes off too', delDev.status === 200, delDev.body);
  s = await seatsOf(BASE, b.token);
  ok('back to one person at the base price', s.used === 1 && s.total === 29, s);
  ok('and the notice is gone, not zeroed',
     s.added === 0 && s.addedSince === null, s);

  section('the old buy-a-seat endpoint refuses, and says why');
  const buy = await req(BASE, 'POST', '/api/billing/seats', { seats: 3 }, b.token);
  ok('it is a 409, not a silent success', buy.status === 409, { status: buy.status, body: buy.body });
  ok('and the message explains the model',
     /no longer bought separately|everyone on the account is billed/i
       .test((buy.body && buy.body.error) || ''), buy.body);
  ok('and it hands back the real numbers so the app can redraw',
     buy.body.seats && buy.body.seats.used === 1 && buy.body.seats.total === 29, buy.body.seats);
  s = await seatsOf(BASE, b.token);
  ok('nothing was bought', s.used === 1 && s.total === 29, s);

  section('the app is handed the same tiers, never its own copy of them');
  const cfg = (await req(BASE, 'GET', '/api/billing', undefined, b.token)).body.stripe;
  ok('pricing is published', cfg.pricing && cfg.pricing.baseSeats === 1
     && cfg.pricing.tiers.length === 3, cfg.pricing);
  ok('the fees match the server', cfg.pricing.tiers.map(t => t.fee).join(',') === '29,56,128', cfg.pricing);
  ok('the rates match too', cfg.pricing.tiers.map(t => t.rate).join(',') === '15,12,9', cfg.pricing);
  ok('the sub-account threshold is published, so the app need not guess',
     cfg.subsFrom === 26, cfg);

  section('the money: the subscription carries the headcount');
  await mock.listen(4242);
  const p = await account(BASE_PAID, 'paid');
  await crewPhone(BASE_PAID, p.token, p.email, 'Phone One');
  await crewPhone(BASE_PAID, p.token, p.email, 'Phone Two');
  let ps = await seatsOf(BASE_PAID, p.token);
  ok('three people before checkout', ps.used === 3, ps);
  const co = await req(BASE_PAID, 'POST', '/api/billing/checkout', { blocks: 0 }, p.token);
  ok('checkout is accepted', co.status === 200 && (co.body.url || co.body.updated), co.body);
  const sess = Object.values(mock.state.sessions).slice(-1)[0];
  ok('a session was created', !!sess, Object.keys(mock.state.sessions));
  const li = (sess && sess.line_items) || [];
  // The invoice has to read the way the pricing page does: the tier's own fee
  // and the tier's own per-person price, not one generic pair of prices.
  ok('the tier service fee is one line at quantity one',
     li.some(x => x.price === 'price_fee_crew' && Number(x.quantity) === 1), li);
  ok('the tier rate is one line at the headcount past the first',
     li.some(x => x.price === 'price_seat_crew' && Number(x.quantity) === 2), li);
  ok('and nothing else is on it', li.length === 2, li);
  ok('no other tier\'s prices are anywhere near it',
     !li.some(x => /_co$|_ent$/.test(x.price)), li);
  ok('the band rides along as metadata, for the receipt to read',
     sess.metadata && sess.metadata.plan === 'crew' && sess.metadata.people === '3', sess.metadata);

  section('a fourth phone repricing a live subscription');
  const customerId = Object.keys(mock.state.customers).slice(-1)[0];
  const liveSub = mock.makeSub(customerId, [{ price: 'price_fee_crew', quantity: 1 },
                                        { price: 'price_seat_crew', quantity: 2 }],
                           { status: 'active', metadata: { accountId: String(p.id) } });
  mock.state.subs[liveSub.id] = liveSub;
  await hook(BASE_PAID, 'customer.subscription.updated', liveSub);
  let pb = (await req(BASE_PAID, 'GET', '/api/billing', undefined, p.token)).body;
  ok('the subscription is live on the account', pb.subscription && pb.subscription.live === true, pb.subscription);
  await crewPhone(BASE_PAID, p.token, p.email, 'Phone Three');
  ps = await seatsOf(BASE_PAID, p.token);
  ok('a fourth phone joins and is announced', ps.used === 4 && ps.added >= 1, ps);
  ok('and the app already shows the new price', ps.total === expected(4), ps);
  mock.state.calls.length = 0;
  const re = await req(BASE_PAID, 'POST', '/api/billing/checkout', { blocks: 0 }, p.token);
  ok('a live subscription is updated in place, not re-bought', re.body && re.body.updated === true, re.body);
  const upd = mock.state.calls.filter(c => c.method === 'POST' && c.path === '/v1/subscriptions/' + liveSub.id);
  ok('Stripe was told, not just the local column', upd.length >= 1,
     mock.state.calls.map(c => c.method + ' ' + c.path));
  const items = mock.state.subs[liveSub.id].items.data;
  const seatItem = items.find(i => /^price_seat/.test(i.price.id));
  ok('the seat line now carries three — everyone past the first',
     seatItem && Number(seatItem.quantity) === 3, items);
  ok('and it is still Crew, because four people have not reached Company',
     seatItem.price.id === 'price_seat_crew'
     && items.some(i => i.price.id === 'price_fee_crew'), items);

  section('growing onto a tier swaps the prices rather than stacking them');
  for (let i = 0; i < 8; i++) await crewPhone(BASE_PAID, p.token, p.email, 'Hand ' + i);
  ps = await seatsOf(BASE_PAID, p.token);
  ok('twelve people, now on Company', ps.used === 12 && ps.band === 'company', ps);
  await req(BASE_PAID, 'POST', '/api/billing/checkout', { blocks: 0 }, p.token);
  const after = mock.state.subs[liveSub.id].items.data;
  ok('the fee line moved to Company\'s fee, it did not gain a second one',
     after.filter(i => /^price_fee/.test(i.price.id)).length === 1
     && after.some(i => i.price.id === 'price_fee_co'), after);
  ok('and the rate line moved with it, at eleven people',
     after.filter(i => /^price_seat/.test(i.price.id)).length === 1
     && after.some(i => i.price.id === 'price_seat_co' && Number(i.quantity) === 11), after);

  section('an invoice settles the baseline, so the notice goes quiet');
  await hook(BASE_PAID, 'invoice.paid',
    { id: 'in_' + Date.now(), customer: customerId, status: 'paid' });
  ps = await seatsOf(BASE_PAID, p.token);
  ok('once the invoice is raised, nothing has joined since', ps.added === 0, ps);
  ok('and the baseline is the headcount it was raised on', ps.billedPeople === 12, ps);
  ok('the price itself did not move', ps.used === 12 && ps.total === expected(12), ps);
  await crewPhone(BASE_PAID, p.token, p.email, 'Phone Four');
  ps = await seatsOf(BASE_PAID, p.token);
  ok('the next person after that starts a fresh notice', ps.added === 1 && ps.billedPeople === 12, ps);
  ok('which quotes the invoice that was actually raised', ps.wasTotal === expected(12), ps);
  ok('and the notice is priced at the tier they are actually on, not the one below',
     ps.nowTotal === undefined || ps.nowTotal === expected(13), ps);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('SUITE CRASHED:', e); process.exit(1); });

// A signed webhook, the way Stripe sends them.
async function hook(base, type, object) {
  const payload = JSON.stringify({ id: 'evt_' + Date.now(), type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WH_SECRET).update(`${t}.${payload}`).digest('hex');
  const r = await fetch(base + '/api/stripe/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${sig}` },
    body: payload,
  });
  return r.status;
}
