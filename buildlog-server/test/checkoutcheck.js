// checkoutcheck.js — one payable checkout page per account, whatever the
// owner does: press the button twice, open two tabs, change the basket, or
// have the server crash between asking Stripe and hearing back. Starts and
// restarts its own server against the local Stripe mock.
//   node test/checkoutcheck.js
const mock = require('./stripemock');
const { harness } = require('./billingharness');

const h = harness(18121);
const { ok, section, req } = h;
const sessionPosts = () => mock.state.calls.filter(c => c.method === 'POST' && c.path === '/v1/checkout/sessions');
const customerPosts = email => mock.state.calls.filter(c => c.method === 'POST' && c.path === '/v1/customers' && c.body.email === email);
const customersFor = email => Object.values(mock.state.customers).filter(c => c.email === email);
const openFor = cust => mock.sessionsFor(cust).filter(s => s.status === 'open');

(async () => {
  await mock.listen(4242);
  await h.start();

  section('pressing checkout twice reuses the same page');
  const A = await h.signup('twice');
  const c1 = await req('POST', '/api/billing/checkout', {}, A.token);
  const c2 = await req('POST', '/api/billing/checkout', {}, A.token);
  ok('first checkout opens a page', c1.status === 200 && /^https:\/\/checkout\.stripe\.test\//.test(c1.body.url || ''), c1);
  ok('the second is the same page', c2.status === 200 && c2.body.id === c1.body.id && c2.body.reused === true, c2.body);
  const custA = customersFor(A.email);
  ok('one Stripe customer for the account', custA.length === 1, custA.length);
  ok('one checkout session at Stripe', mock.sessionsFor(custA[0].id).length === 1, mock.sessionsFor(custA[0].id).length);
  ok('the customer create carried an idempotency key', customerPosts(A.email).every(c => !!c.idempotencyKey));
  ok('the session create carried an idempotency key', sessionPosts().every(c => /^buildlog-checkout-/.test(c.idempotencyKey)));
  const sessA = mock.state.sessions[c1.body.id];
  ok('the page is set to expire inside Stripe\'s 24 hours',
     sessA.expires_at > Date.now() / 1000 + 22 * 3600 && sessA.expires_at <= Date.now() / 1000 + 24 * 3600, sessA.expires_at);

  section('changing the basket closes the old page before opening a new one');
  const c3 = await req('POST', '/api/billing/checkout', { blocks: 2 }, A.token);
  ok('a new page for the new basket', c3.status === 200 && c3.body.id && c3.body.id !== c1.body.id, c3.body);
  ok('the old page can no longer be paid', mock.state.sessions[c1.body.id].status === 'expired', mock.state.sessions[c1.body.id].status);
  ok('exactly one page is payable', openFor(custA[0].id).length === 1, openFor(custA[0].id).map(s => s.id));

  section('a restart still finds the open page');
  await h.stop();
  await h.start();
  const c4 = await req('POST', '/api/billing/checkout', { blocks: 2 }, A.token);
  ok('after a restart the same page comes back', c4.status === 200 && c4.body.id === c3.body.id, c4.body);
  ok('still exactly one payable page', openFor(custA[0].id).length === 1);

  section('paid in another tab before any webhook arrives');
  const before = sessionPosts().length;
  const sub = mock.completeSession(c3.body.id);
  const c5 = await req('POST', '/api/billing/checkout', { blocks: 2 }, A.token);
  ok('no second page: the live subscription is used instead', c5.status === 200 && c5.body.updated === true && !c5.body.url, c5.body);
  ok('no session was created', sessionPosts().length === before);
  const billA = (await req('GET', '/api/billing', undefined, A.token)).body;
  ok('the account now shows that subscription', billA.subscription.id === sub.id && billA.subscription.status === 'active', billA.subscription);

  section('paid, but the subscription is not visible yet');
  const D = await h.signup('paidnosub');
  const d1 = await req('POST', '/api/billing/checkout', {}, D.token);
  mock.state.sessions[d1.body.id].status = 'complete';            // paid; no subscription listed yet
  const beforeD = sessionPosts().length;
  const d2 = await req('POST', '/api/billing/checkout', { blocks: 1 }, D.token);
  ok('a changed basket is refused rather than sold twice', d2.status === 409 && d2.body.completed === true, d2);
  const d3 = await req('POST', '/api/billing/checkout', {}, D.token);
  ok('and so is the same basket', d3.status === 409 && d3.body.completed === true, d3);
  ok('no new page was opened', sessionPosts().length === beforeD);

  section('a page Stripe expired is replaced');
  const E = await h.signup('expired');
  const e1 = await req('POST', '/api/billing/checkout', {}, E.token);
  mock.state.sessions[e1.body.id].status = 'expired';
  const wh = await h.webhook('checkout.session.expired', { ...mock.state.sessions[e1.body.id] });
  ok('the expiry webhook is accepted', wh.status === 200, wh);
  const e2 = await req('POST', '/api/billing/checkout', {}, E.token);
  ok('a fresh page is opened', e2.status === 200 && e2.body.id && e2.body.id !== e1.body.id, e2.body);

  section('Stripe acted but the answer was lost, then the server crashed');
  const B = await h.signup('lost');
  mock.state.failCheckoutCreates = 10;
  const b1 = await req('POST', '/api/billing/checkout', {}, B.token);
  ok('the owner is told to try again', b1.status === 502 && b1.body.retryable === true, b1);
  const custB = customersFor(B.email)[0];
  ok('Stripe did make one page', mock.sessionsFor(custB.id).length === 1, mock.sessionsFor(custB.id).length);
  mock.state.failCheckoutCreates = 0;
  await h.stop();
  await h.start();
  const b2 = await req('POST', '/api/billing/checkout', {}, B.token);
  const madeB = mock.sessionsFor(custB.id);
  ok('after restart the same page is recovered', b2.status === 200 && madeB.length === 1 && b2.body.id === madeB[0].id, { b2: b2.body, made: madeB.map(s => s.id) });
  ok('by replaying the original request', sessionPosts().some(c => c.replayed && c.body.customer === custB.id));
  mock.state.failCheckoutCreates = 3;
  const B2 = await h.signup('lostchange');
  const lost = await req('POST', '/api/billing/checkout', {}, B2.token);
  mock.state.failCheckoutCreates = 0;
  const custB2 = customersFor(B2.email)[0];
  const changed = await req('POST', '/api/billing/checkout', { blocks: 3 }, B2.token);
  ok('a lost page is found and closed before a different basket opens', lost.status === 502 && changed.status === 200
     && mock.sessionsFor(custB2.id).length === 2 && openFor(custB2.id).length === 1
     && openFor(custB2.id)[0].id === changed.body.id, mock.sessionsFor(custB2.id).map(s => [s.id, s.status]));

  section('five tabs at once on a brand-new account');
  const C = await h.signup('parallel');
  mock.state.delayMs['/v1/customers'] = 200;
  const all = await Promise.all([1, 2, 3, 4, 5].map(() => req('POST', '/api/billing/checkout', {}, C.token)));
  mock.state.delayMs['/v1/customers'] = 0;
  ok('every tab gets an answer', all.every(r => r.status === 200), all.map(r => r.status));
  ok('they all get the same page', new Set(all.map(r => r.body.id)).size === 1, all.map(r => r.body.id));
  const custC = customersFor(C.email);
  ok('one Stripe customer, not five', custC.length === 1, custC.length);
  ok('one session, not five', custC[0] && mock.sessionsFor(custC[0].id).length === 1);

  section('deleting the account closes its open page');
  const F = await h.signup('deleted');
  const f1 = await req('POST', '/api/billing/checkout', {}, F.token);
  const del = await req('POST', '/api/account/delete', { password: 'pw123456' }, F.token);
  ok('account deleted', del.status === 200, del);
  ok('its page can no longer be paid', mock.state.sessions[f1.body.id].status === 'expired', mock.state.sessions[f1.body.id].status);

  await h.finish(mock);
})().catch(async e => { console.error(e); await h.stop(); process.exit(1); });
