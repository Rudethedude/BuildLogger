// stripecheck.js — the full Stripe path, against the local mock API.
// Webhook signatures are real HMACs against the real secret; only the Stripe
// REST API is mocked.
const crypto = require('crypto');
const mock = require('./stripemock');

const BASE = process.env.BASE || 'http://localhost:3112';
const WH_SECRET = 'whsec_test_secret_for_buildlogger';
const GB = 1024 * 1024 * 1024;

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 300) : '')); }
};
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

// Exactly how Stripe signs a webhook: t=<unix>,v1=<hmac-sha256 of "t.payload">
function signed(payload, secret = WH_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const mac = crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return `t=${ts},v1=${mac}`;
}
let evtSeq = 0;
async function webhook(type, object, opts = {}) {
  const evt = { id: opts.id || `evt_test_${++evtSeq}_${Date.now()}`, object: 'event', type,
                created: Math.floor(Date.now() / 1000), data: { object } };
  const payload = JSON.stringify(evt);
  const r = await fetch(BASE + '/api/stripe/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json',
               'Stripe-Signature': opts.badSig ? 't=1,v1=deadbeef' : signed(payload, opts.secret) },
    body: payload,
  });
  let j = null; try { j = await r.json(); } catch (e) { j = { raw: await r.text().catch(() => '') }; }
  return { status: r.status, body: j, eventId: evt.id };
}

(async () => {
  await mock.listen(Number(process.env.STRIPE_MOCK_PORT || 4242));   // the server's STRIPE_API_BASE port

  console.log('\n=== Stripe configured ===');
  const email = 'stripe' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  ok('signup succeeds', su.status === 200 && su.body.token, su.body);
  const tok = su.body.token;
  const accountId = su.body.user.id;

  section('configuration is reported to the app');
  let b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('stripe.configured true', b.stripe.configured === true, b.stripe);
  ok('publishable key sent to the browser', b.stripe.publishableKey === 'pk_test_buildlogger', b.stripe);
  ok('no subscription yet', b.subscription.status === null, b.subscription);
  ok('uploads allowed during signup trial', b.uploads.ok === true, b.uploads);

  section('first purchase goes through Checkout');
  const co = await req('POST', '/api/billing/checkout', { plan: 'crew', blocks: 2 }, tok);
  ok('checkout 200', co.status === 200, co);
  ok('returns a Checkout URL', /^https:\/\/checkout\.stripe\.test\//.test(co.body.url || ''), co.body);
  ok('not an in-place update', !co.body.updated, co.body);

  const custCall = mock.state.calls.find(c => c.method === 'POST' && c.path === '/v1/customers');
  ok('a Stripe customer was created', !!custCall, mock.state.calls.map(c => c.path));
  ok('customer carries accountId metadata', custCall && custCall.body.metadata.accountId === String(accountId), custCall && custCall.body);
  ok('customer billed to the account email', custCall && custCall.body.email === email, custCall && custCall.body.email);

  const sessCall = mock.state.calls.find(c => c.path === '/v1/checkout/sessions');
  ok('checkout is subscription mode', sessCall.body.mode === 'subscription', sessCall.body.mode);
  ok('the tier service fee is the first line item',
     sessCall.body.line_items[0].price === 'price_fee_crew', sessCall.body.line_items);
  ok('and a one-person account has no per-person line at all',
     !sessCall.body.line_items.some(i => /^price_seat/.test(i.price)), sessCall.body.line_items);
  ok('storage line item quantity 2', sessCall.body.line_items[1] && sessCall.body.line_items[1].price === 'price_storage'
      && sessCall.body.line_items[1].quantity === '2', sessCall.body.line_items);
  ok('session metadata carries accountId', sessCall.body.metadata.accountId === String(accountId), sessCall.body.metadata);
  ok('subscription metadata carries accountId too', sessCall.body.subscription_data.metadata.accountId === String(accountId), sessCall.body.subscription_data);
  ok('success_url returns to the app', /billing=success/.test(sessCall.body.success_url), sessCall.body.success_url);

  const customerId = custCall ? Object.keys(mock.state.customers)[0] : null;

  section('webhook signature is verified');
  const badSig = await webhook('checkout.session.completed', { id: 'cs_x', metadata: { accountId: String(accountId) } }, { badSig: true });
  ok('bad signature rejected with 400', badSig.status === 400, badSig);
  const wrongSecret = await webhook('checkout.session.completed', { id: 'cs_y', metadata: { accountId: String(accountId) } }, { secret: 'whsec_wrong' });
  ok('signature from the wrong secret rejected', wrongSecret.status === 400, wrongSecret);

  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('a rejected webhook changed nothing', b.subscription.status === null, b.subscription);

  const earlyCx = await req('POST', '/api/billing/cancel', {}, tok);
  ok('there is nothing to cancel before there is a subscription', earlyCx.status === 409, earlyCx);

  section('checkout.session.completed activates the account');
  const sub = mock.makeSub(customerId, [
    { price: 'price_crew', quantity: 1 },
    { price: 'price_storage', quantity: 2 },
  ], { metadata: { accountId: String(accountId) } });
  mock.state.subs[sub.id] = sub;
  mock.addCard(customerId, { brand: 'visa', last4: '4242', expMonth: 11, expYear: 2031, name: 'Rudy Kim' });

  const done = await webhook('checkout.session.completed', {
    id: 'cs_real', object: 'checkout.session', customer: customerId,
    subscription: sub.id, metadata: { accountId: String(accountId) },
  });
  ok('webhook accepted', done.status === 200 && done.body.received, done);

  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('the tier is the one the headcount puts it on, not one read off Stripe',
     b.plan === 'crew', b.plan);
  ok('blocks set from the subscription', b.blocks === 2, b.blocks);
  ok('subscription recorded as active', b.subscription.status === 'active', b.subscription);
  ok('subscription id stored', b.subscription.id === sub.id, b.subscription);
  ok('period end stored', !!b.subscription.periodEnd, b.subscription);
  ok('card summary pulled from Stripe', b.card && b.card.last4 === '4242' && b.card.brand === 'Visa', b.card);
  ok('card expiry captured', b.card.expMonth === 11 && b.card.expYear === 2031, b.card);
  ok('cardholder name captured', b.card.name === 'Rudy Kim', b.card);

  const u = (await req('GET', '/api/usage', undefined, tok)).body;
  ok('quota is the tier\'s video plus the blocks',
     u.limit === (250 + 200) * GB, { limit: u.limit, expect: (250 + 200) * GB });
  ok('usage says billing is configured', u.billingConfigured === true, u);

  section('the same event is only applied once');
  // Storage is the one thing on the subscription the customer still chooses, so
  // it is what a replay has to be proved not to move.
  // Handlers read the subscription back from Stripe, so the mock holds what
  // Stripe would hold at the moment each event is sent.
  const at = q => ({ ...sub, items: { data: [{ id: 'si_st', price: { id: 'price_storage' }, quantity: q, current_period_end: sub.current_period_end }] } });
  mock.state.subs[sub.id] = at(4);
  const dup = await webhook('customer.subscription.updated', at(4), { id: 'evt_dup_fixed' });
  ok('first delivery accepted', dup.status === 200 && !dup.body.duplicate, dup.body);
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('blocks taken from the subscription', b.blocks === 4, b.blocks);

  // Replay the same id after the subscription changed again: must be ignored
  mock.state.subs[sub.id] = at(9);
  await webhook('customer.subscription.updated', at(9), { id: 'evt_dup_fixed' });
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('replayed event ignored (still 4 blocks)', b.blocks === 4, b.blocks);

  section('somebody joining reprices a live subscription in place');
  mock.state.subs[sub.id] = mock.makeSub(customerId, [
    { id: 'si_base', price: 'price_fee_crew', quantity: 1 },
  ], { id: sub.id, metadata: { accountId: String(accountId) } });

  // Two field hands join the team: three people, so two on the seat line.
  for (const who of ['Mike Torres', 'Jo Blake']) {
    await req('POST', '/api/members', { name: who, invite: false, group: 'consultant' }, tok);
  }
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('three people on the account now', b.seats.used === 3, b.seats);
  ok('and the app is already quoting the new total', b.seats.total === 59, b.seats);

  const upd = await req('POST', '/api/billing/checkout', { blocks: 3 }, tok);
  ok('checkout 200 with a live subscription', upd.status === 200, upd);
  ok('returns updated, not a URL', upd.body.updated === true && !upd.body.url, upd.body);
  ok('and reports the headcount it billed', upd.body.people === 3 && upd.body.seats === 2, upd.body);

  const subUpdCall = mock.state.calls.filter(c => c.method === 'POST' && c.path === `/v1/subscriptions/${sub.id}`).pop();
  ok('the existing fee item was reused, not duplicated',
     subUpdCall.body.items[0].id === 'si_base'
     && subUpdCall.body.items[0].price === 'price_fee_crew', subUpdCall.body.items);
  ok('the fee stays at quantity one however many people there are',
     subUpdCall.body.items[0].quantity === '1', subUpdCall.body.items);
  const seatLine = subUpdCall.body.items.find(i => /^price_seat/.test(i.price));
  ok('a per-person line was added for everyone past the first',
     seatLine && seatLine.quantity === '2', subUpdCall.body.items);
  ok('and it is Crew\'s rate, because three people are on Crew',
     seatLine.price === 'price_seat_crew', subUpdCall.body.items);
  const storeLine = subUpdCall.body.items.find(i => i.price === 'price_storage');
  ok('storage item added with quantity 3', storeLine && storeLine.quantity === '3', subUpdCall.body.items);
  ok('proration requested', subUpdCall.body.proration_behavior === 'create_prorations', subUpdCall.body.proration_behavior);

  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('app state follows the updated subscription', b.plan === 'crew' && b.blocks === 3, b);

  section('storage blocks are a subscription quantity');
  const sb = await req('POST', '/api/storage-blocks', { blocks: 5 }, tok);
  ok('block change 200', sb.status === 200, sb);
  ok('reported as billed', sb.body.billed === true, sb.body);
  const sbCall = mock.state.calls.filter(c => c.method === 'POST' && c.path === `/v1/subscriptions/${sub.id}`).pop();
  const storageItem = sbCall.body.items.find(i => i.price === 'price_storage');
  ok('quantity raised to 5 on Stripe', storageItem && storageItem.quantity === '5', sbCall.body.items);
  ok('storage item reused rather than re-added', !!(storageItem && storageItem.id), sbCall.body.items);
  ok('quota reflects 250 GB for the band + 500 GB of blocks',
     sb.body.limit === (250 + 500) * GB, sb.body.limit);

  const sbZero = await req('POST', '/api/storage-blocks', { blocks: 0 }, tok);
  ok('dropping to zero blocks 200', sbZero.status === 200, sbZero);
  const zeroCall = mock.state.calls.filter(c => c.method === 'POST' && c.path === `/v1/subscriptions/${sub.id}`).pop();
  ok('storage item deleted, not set to 0', zeroCall.body.items.some(i => i.deleted === 'true'), zeroCall.body.items);

  section('the legacy local routes stand aside for Stripe');
  const putPlan = await req('PUT', '/api/billing', { plan: 'company' }, tok);
  ok('PUT plan refused with 409', putPlan.status === 409, putPlan);
  ok('and explains that there is no tier to choose',
     /whichever one is cheapest/i.test(putPlan.body.error || ''), putPlan.body);
  const putCard = await req('PUT', '/api/billing', { card: { brand: 'Visa', last4: '1111', expMonth: 1, expYear: 2030 } }, tok);
  ok('PUT card refused with 409', putCard.status === 409, putCard);
  ok('and points at the portal', putCard.body.usePortal === true, putCard.body);
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('the refused card write changed nothing', b.card.last4 === '4242', b.card);

  section('billing portal');
  const portal = await req('POST', '/api/billing/portal', undefined, tok);
  ok('portal 200', portal.status === 200, portal);
  ok('returns a portal URL', /^https:\/\/billing\.stripe\.test\//.test(portal.body.url || ''), portal.body);
  const portalCall = mock.state.calls.filter(c => c.path === '/v1/billing_portal/sessions').pop();
  ok('portal bound to this customer', portalCall.body.customer === customerId, portalCall.body);
  ok('portal returns to the app', /billing=return/.test(portalCall.body.return_url), portalCall.body.return_url);

  section('refresh pulls Stripe state back without a webhook');
  // The band is never read back off the subscription — it is whichever stretch
  // of the curve the headcount falls in. So a subscription carrying something
  // unrecognisable must not be able to move the account into another band.
  mock.state.subs[sub.id].items.data = [{ id: 'si_odd', price: { id: 'price_from_another_era' }, quantity: 1,
                                          current_period_end: mock.state.subs[sub.id].current_period_end }];
  const rf = await req('POST', '/api/billing/refresh', undefined, tok);
  ok('refresh 200', rf.status === 200, rf);
  ok('the band still follows the three people on the account', rf.body.plan === 'crew', rf.body);
  ok('and storage went to zero, because the subscription has no storage line',
     rf.body.blocks === 0, rf.body);

  section('payment failure and recovery');
  mock.state.subs[sub.id].status = 'past_due';
  await webhook('invoice.payment_failed', { id: 'in_1', customer: customerId, subscription: sub.id });
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('marked past_due', b.subscription.status === 'past_due', b.subscription);
  ok('past_due still counts as live', b.subscription.live === true, b.subscription);
  ok('uploads continue while past_due', b.uploads.ok === true, b.uploads);

  mock.state.subs[sub.id].status = 'active';
  await webhook('invoice.paid', { id: 'in_2', customer: customerId, subscription: sub.id });
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('back to active after payment', b.subscription.status === 'active', b.subscription);

  section('unsubscribing from the app, not the portal');
  const stillActive = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('starts from a live subscription', stillActive.subscription.live === true, stillActive.subscription);

  const cx = await req('POST', '/api/billing/cancel', { reason: 'Season has ended' }, tok);
  ok('cancel 200', cx.status === 200, cx);
  ok('it comes back marked as ending', cx.body.subscription.cancelAtPeriodEnd === true, cx.body);
  const cxCall = mock.state.calls.filter(c => c.path === `/v1/subscriptions/${sub.id}` && c.method === 'POST').pop();
  ok('Stripe was told to stop at the period end',
     cxCall && cxCall.body.cancel_at_period_end === 'true', cxCall && cxCall.body);
  ok('the reason went with it',
     cxCall && cxCall.body.cancellation_details &&
     cxCall.body.cancellation_details.comment === 'Season has ended', cxCall && cxCall.body);
  ok('the subscription items were not touched',
     mock.state.subs[sub.id].items.data.length === 1, mock.state.subs[sub.id].items.data);

  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('billing reports it as ending', b.subscription.cancelAtPeriodEnd === true, b.subscription);
  ok('it is still live until then', b.subscription.live === true, b.subscription);
  ok('and names the date it runs to', !!b.subscription.periodEnd, b.subscription);
  ok('nothing about the band changed', b.plan === 'crew', b.plan);
  ok('uploads carry on until the date', b.uploads.ok === true, b.uploads);

  const cx2 = await req('POST', '/api/billing/cancel', {}, tok);
  ok('cancelling twice is refused, not double-charged in reverse', cx2.status === 409, cx2);

  const noSession = await req('POST', '/api/billing/cancel', {});
  ok('cancel needs a session', noSession.status === 401, noSession);

  section('changing your mind before the date');
  const rs = await req('POST', '/api/billing/resume', undefined, tok);
  ok('resume 200', rs.status === 200, rs);
  ok('no longer ending', rs.body.subscription.cancelAtPeriodEnd === false, rs.body);
  const rsCall = mock.state.calls.filter(c => c.path === `/v1/subscriptions/${sub.id}` && c.method === 'POST').pop();
  ok('Stripe was told to carry on', rsCall && rsCall.body.cancel_at_period_end === 'false', rsCall && rsCall.body);
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('billing agrees', b.subscription.cancelAtPeriodEnd === false, b.subscription);
  ok('still in the same band', b.plan === 'crew', b.plan);
  const rs2 = await req('POST', '/api/billing/resume', undefined, tok);
  ok('resuming what is not ending is refused', rs2.status === 409, rs2);

  section('cancellation keeps the data and the grace period');
  const recent = Math.floor(Date.now() / 1000) - 2 * 86400;   // ended 2 days ago
  Object.assign(mock.state.subs[sub.id], { status: 'canceled', current_period_end: recent });
  await webhook('customer.subscription.deleted', { ...mock.state.subs[sub.id] });
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('status canceled', b.subscription.status === 'canceled', b.subscription);
  ok('the band is preserved so nothing is stranded', b.plan === 'crew', b.plan);
  ok('uploads still allowed inside the grace window', b.uploads.ok === true, b.uploads);

  const blobOkRes = await req('POST', '/api/blob', { id: 'grace' + Date.now(), data: Buffer.from('y'.repeat(1024)).toString('base64') }, tok);
  ok('blob upload works inside grace', blobOkRes.status === 200, blobOkRes);

  const old = Math.floor(Date.now() / 1000) - 40 * 86400;     // ended 40 days ago
  Object.assign(mock.state.subs[sub.id], { status: 'canceled', current_period_end: old });
  await webhook('customer.subscription.deleted', { ...mock.state.subs[sub.id] });
  b = (await req('GET', '/api/billing', undefined, tok)).body;
  ok('uploads blocked past the grace window', b.uploads.ok === false, b.uploads);
  ok('the reason is plain english', /subscription has ended/i.test(b.uploads.reason || ''), b.uploads);

  const blocked = await req('POST', '/api/blob', { id: 'blocked' + Date.now(), data: Buffer.from('z'.repeat(1024)).toString('base64') }, tok);
  ok('blob upload refused with 402', blocked.status === 402, blocked);
  ok('402 marked as a billing problem', blocked.body.billing === true, blocked.body);

  // Reading is never blocked — that is the promise the product makes
  const blobs = await req('GET', '/api/blobs', undefined, tok);
  ok('existing photos still listable', blobs.status === 200, blobs);
  const state = await req('GET', '/api/state', undefined, tok);
  ok('state still readable after cancellation', state.status === 200, state.status);

  section('over-quota guards still apply to purchases');
  // Move the account to a live subscription again, then try to drop below usage
  mock.state.subs[sub.id].status = 'active';
  await webhook('customer.subscription.updated', { ...mock.state.subs[sub.id], status: 'active' });
  const bigDown = await req('POST', '/api/billing/checkout', { plan: 'solo', blocks: 0 }, tok);
  ok('small account may still downgrade', bigDown.status === 200, bigDown);

  section('unauthenticated access');
  const anon = await req('POST', '/api/billing/checkout', { plan: 'crew' });
  ok('checkout needs a session', anon.status === 401, anon.status);
  const anonPortal = await req('POST', '/api/billing/portal');
  ok('portal needs a session', anonPortal.status === 401, anonPortal.status);

  section('refresh keeps owner billing details private');
  const member = await req('POST', '/api/members', {
    name: 'Billing privacy reader', email: 'reader.' + Date.now() + '@test.local',
  }, tok);
  const joined = await req('POST', '/api/join/' + member.body.joinUrl.split('/join/')[1], { password: 'pw123456' });
  ok('a team member can sign in', !!joined.body.token, joined);
  const reads = () => mock.state.calls.filter(c => c.method === 'GET' && c.path === '/v1/subscriptions').length;
  const callsBefore = reads();
  const memberRefresh = await req('POST', '/api/billing/refresh', {}, joined.body.token);
  ok('a team member cannot refresh private billing', memberRefresh.status === 403, memberRefresh);
  ok('the refusal contains no card details', !memberRefresh.body.card, memberRefresh.body);
  ok('the refusal never lists Stripe subscriptions', reads() === callsBefore);
  await req('DELETE', '/api/members/' + member.body.member.id, undefined, tok);

  console.log(`\n${pass}/${pass + fail} passed`);
  mock.server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
