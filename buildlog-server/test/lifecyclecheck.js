// lifecyclecheck.js — Stripe delivers webhooks late, twice and out of order.
// Whatever order they come in, the account must end up saying what Stripe
// says about its current subscription: a late invoice can't bring a
// cancelled subscription back, an old subscription can't overwrite the one
// that replaced it, and a failed handler is retried rather than lost.
//   node test/lifecyclecheck.js
const mock = require('./stripemock');
const { harness } = require('./billingharness');

const h = harness(18122);
const { ok, section, req } = h;

(async () => {
  await mock.listen(4242);
  await h.start();
  const A = await h.signup('life');
  const billing = async () => (await req('GET', '/api/billing', undefined, A.token)).body.subscription;

  // Bought through checkout, the way a customer would.
  const co = await req('POST', '/api/billing/checkout', {}, A.token);
  const sub1 = mock.completeSession(co.body.id);
  const cust = sub1.customer;
  await h.webhook('checkout.session.completed', { ...mock.state.sessions[co.body.id] });
  let s = await billing();
  ok('the first subscription is live', s.id === sub1.id && s.status === 'active', s);

  section('a late invoice cannot undo a cancellation');
  mock.state.subs[sub1.id].status = 'canceled';
  await h.webhook('customer.subscription.deleted', { ...mock.state.subs[sub1.id] });
  s = await billing();
  ok('cancelled', s.status === 'canceled' && s.live === false, s);
  const latePaid = await h.webhook('invoice.paid', { id: 'in_late1', object: 'invoice', customer: cust, subscription: sub1.id, status: 'paid' });
  s = await billing();
  ok('a delayed invoice.paid is accepted', latePaid.status === 200, latePaid);
  ok('...and leaves the account cancelled', s.status === 'canceled' && s.live === false, s);
  await h.webhook('invoice.payment_failed', { id: 'in_late2', object: 'invoice', customer: cust, subscription: sub1.id });
  s = await billing();
  ok('a delayed invoice.payment_failed leaves it cancelled too', s.status === 'canceled', s);

  section('an old snapshot arriving last cannot reactivate it');
  await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub1.id], status: 'active' });
  s = await billing();
  ok('a stale "active" snapshot is ignored in favour of Stripe', s.status === 'canceled', s);

  section('a replacement subscription is not overwritten by the old one');
  const co2 = await req('POST', '/api/billing/checkout', {}, A.token);
  ok('a cancelled account can check out again', co2.status === 200 && !!co2.body.url, co2);
  const sub2 = mock.completeSession(co2.body.id);
  await h.webhook('checkout.session.completed', { ...mock.state.sessions[co2.body.id] });
  s = await billing();
  ok('the new subscription is the account\'s', s.id === sub2.id && s.status === 'active', s);
  await h.webhook('invoice.payment_failed', { id: 'in_old1', object: 'invoice', customer: cust, subscription: sub1.id });
  await h.webhook('customer.subscription.deleted', { ...mock.state.subs[sub1.id] });
  await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub1.id], status: 'active' });
  await h.webhook('invoice.paid', { id: 'in_old2', object: 'invoice', customer: cust, subscription: sub1.id });
  s = await billing();
  ok('late events for the old subscription leave the new one in charge', s.id === sub2.id && s.status === 'active', s);
  await h.webhook('invoice.paid', { id: 'in_oneoff', object: 'invoice', customer: cust, subscription: null });
  s = await billing();
  ok('an invoice with no subscription changes nothing', s.id === sub2.id && s.status === 'active', s);

  section('payment failure and recovery on the current subscription');
  mock.state.subs[sub2.id].status = 'past_due';
  // Newer API versions put the subscription under parent.subscription_details.
  await h.webhook('invoice.payment_failed', { id: 'in_new1', object: 'invoice', customer: cust,
    parent: { type: 'subscription_details', subscription_details: { subscription: sub2.id } } });
  s = await billing();
  ok('past_due, read from the current subscription', s.status === 'past_due' && s.live === true, s);
  mock.state.subs[sub2.id].status = 'active';
  await h.webhook('invoice.paid', { id: 'in_new2', object: 'invoice', customer: cust,
    parent: { type: 'subscription_details', subscription_details: { subscription: sub2.id } } });
  s = await billing();
  ok('active again once Stripe says so', s.status === 'active', s);
  // Stripe already marked it past_due again by the time a late paid event lands.
  mock.state.subs[sub2.id].status = 'past_due';
  await h.webhook('invoice.paid', { id: 'in_new3', object: 'invoice', customer: cust, subscription: sub2.id });
  s = await billing();
  ok('a paid event does not claim "active" when Stripe says otherwise', s.status === 'past_due', s);
  mock.state.subs[sub2.id].status = 'active';
  await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] });

  section('a handler that fails is retried, not swallowed');
  mock.state.subs[sub2.id].cancel_at_period_end = true;
  mock.state.failSubReads = 10;
  const evtId = 'evt_retry_' + Date.now();
  const first = await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] }, { id: evtId });
  ok('Stripe unreachable: the webhook answers 500 so Stripe retries', first.status === 500, first);
  mock.state.failSubReads = 0;
  s = await billing();
  ok('nothing was half-applied', s.cancelAtPeriodEnd === false, s);
  const again = await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] }, { id: evtId });
  ok('the retry is processed, not dropped as a duplicate', again.status === 200 && !(again.body && again.body.duplicate), again);
  s = await billing();
  ok('and its change is applied', s.cancelAtPeriodEnd === true, s);
  const dup = await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] }, { id: evtId });
  ok('a third delivery is a duplicate', dup.body && dup.body.duplicate === true, dup.body);
  mock.state.subs[sub2.id].cancel_at_period_end = false;
  await h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] });

  section('two events at once are applied one after the other');
  // The first event's read of Stripe answers slowly and says "active"; the
  // cancellation happens meanwhile and its event's read answers at once.
  // Run side by side, the slow one would land last and resurrect the
  // subscription. One at a time, the second read sees "canceled".
  const subPath = '/v1/subscriptions/' + sub2.id;
  mock.state.delayMs[subPath] = [600, 0];
  const slow = h.webhook('customer.subscription.updated', { ...mock.state.subs[sub2.id] });
  await new Promise(r => setTimeout(r, 150));
  mock.state.subs[sub2.id].status = 'canceled';
  const fast = h.webhook('customer.subscription.deleted', { ...mock.state.subs[sub2.id] });
  const both = await Promise.all([slow, fast]);
  delete mock.state.delayMs[subPath];
  ok('both accepted', both.every(r => r.status === 200), both);
  s = await billing();
  ok('the account ends up cancelled, as Stripe has it', s.status === 'canceled', s);

  section('a second live subscription does not silently replace the first');
  const B = await h.signup('twolive');
  const cb = await req('POST', '/api/billing/checkout', {}, B.token);
  const live1 = mock.completeSession(cb.body.id);
  await h.webhook('checkout.session.completed', { ...mock.state.sessions[cb.body.id] });
  const stray = mock.makeSub(live1.customer, [{ price: 'price_fee_crew', quantity: 1 }], { metadata: { accountId: String(B.id) } });
  mock.state.subs[stray.id] = stray;
  await h.webhook('customer.subscription.created', { ...stray });
  const sb = (await req('GET', '/api/billing', undefined, B.token)).body.subscription;
  ok('the account keeps the subscription it was paying on', sb.id === live1.id && sb.status === 'active', sb);

  await h.finish(mock);
})().catch(async e => { console.error(e); await h.stop(); process.exit(1); });
