// stripeui.js — the app's billing UI under both server modes, in jsdom.
const fs = require('fs');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 240) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');

// Every fetch the app makes during these tests, so assertions can inspect them.
function makeDom(billingPayload, usagePayload, calls) {
  // jsdom refuses to navigate and reports it here; that is our redirect signal.
  const nav = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (/Not implemented: navigation/i.test(e.message || '')) nav.push(e.message); });
  vc.on('error', () => {});
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost:3000/',
    virtualConsole: vc,
    pretendToBeVisual: true,
    beforeParse(w) {
      w.indexedDB = globalThis.indexedDB;
      w.IDBKeyRange = globalThis.IDBKeyRange;
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.scrollTo = () => {};
      w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      w.fetch = async (url, opts = {}) => {
        const u = String(url);
        calls.push({ url: u, method: (opts.method || 'GET'), body: opts.body ? JSON.parse(opts.body) : null });
        const json = (status, obj) => ({ ok: status < 400, status,
          json: async () => obj, text: async () => JSON.stringify(obj) });
        if (u.includes('/api/ping')) return json(200, { ok: true, app: 'buildlog-server' });
        if (u.includes('/api/billing/checkout')) return json(200, calls._checkout || { ok: true, url: 'https://checkout.stripe.test/c/cs_1' });
        if (u.includes('/api/billing/portal')) return json(200, { ok: true, url: 'https://billing.stripe.test/p/bps_1' });
        if (u.includes('/api/billing/refresh')) return json(200, { ok: true });
        if (u.includes('/api/billing/cancel')) return json(calls._cancelStatus || 200,
          calls._cancel || { ok: true, subscription: { ...billingPayload.subscription, cancelAtPeriodEnd: true } });
        if (u.includes('/api/billing/resume')) return json(calls._resumeStatus || 200,
          calls._resume || { ok: true, subscription: { ...billingPayload.subscription, cancelAtPeriodEnd: false } });
        if (u.includes('/api/billing')) return json(200, billingPayload);
        if (u.includes('/api/usage')) return json(200, usagePayload);
        if (u.includes('/api/storage-blocks')) return json(calls._sbStatus || 200, calls._sb || { ok: true, blocks: 1, limit: 1, billed: true });
        if (u.includes('/api/blob')) return json(200, { ok: true });
        if (u.includes('/api/me')) return json(200, { user: { id: 1, company: 'C', name: 'R', email: 'r@t.local', role: 'customer' } });
        return json(200, {});
      };
    },
  });
  dom._nav = nav;
  return dom;
}

// `let` at the top level of a classic script is a global lexical binding, not a
// property of window — reaching it from outside needs eval in global scope.
const setG = (w, js) => w.eval(js);
const getG = (w, expr) => w.eval(expr);

const STRIPE_BILLING = {
  plan: 'crew', trialEnds: null, card: { brand: 'Visa', last4: '4242', expMonth: 11, expYear: 2031, name: 'Rudy Kim' },
  blocks: 2,
  seats: { used: 3, office: 2, field: 1, base: 29, seatsUSD: 30, total: 59,
           lines: [{ from: 2, to: 3, n: 2, rate: 15, usd: 30 }], billed: 2, perHead: 59 / 3,
           nextSeat: 15, band: 'crew', bandName: 'Crew', videoGB: 250, fieldWindowDays: 30,
           subAccounts: false, billedPeople: 3, added: 0, addedSince: null, wasTotal: 59 },

  subscription: { id: 'sub_1', status: 'active', periodEnd: '2026-11-01T00:00:00.000Z', cancelAtPeriodEnd: false, live: true },
  uploads: { ok: true },
  stripe: { configured: true, publishableKey: 'pk_test_x', pricing: { base: 29, baseSeats: 1, brackets: [{ upTo: 10, usd: 15 }, { upTo: 25, usd: 12 }, { usd: 9 }] }, storagePrice: 5, subsFrom: 26 },
};
const LOCAL_BILLING = {
  plan: 'crew', trialEnds: new Date(Date.now() + 30 * 86400000).toISOString(), card: null, blocks: 0,
  seats: { used: 3, office: 2, field: 1, base: 29, seatsUSD: 30, total: 59,
           lines: [{ from: 2, to: 3, n: 2, rate: 15, usd: 30 }], billed: 2, perHead: 59 / 3,
           nextSeat: 15, band: 'crew', bandName: 'Crew', videoGB: 250, fieldWindowDays: 30,
           subAccounts: false, billedPeople: 3, added: 0, addedSince: null, wasTotal: 59 },

  subscription: { id: null, status: null, periodEnd: null, cancelAtPeriodEnd: false, live: false },
  uploads: { ok: true },
  stripe: { configured: false, publishableKey: '', pricing: { base: 29, baseSeats: 1, brackets: [{ upTo: 10, usd: 15 }, { upTo: 25, usd: 12 }, { usd: 9 }] }, storagePrice: 5, subsFrom: 26 },
};
const USAGE = { used: 1e9, limit: 4.5e11, remaining: 4.4e11, percent: 0.2, warn: false, critical: false,
                full: false, plan: 'crew', blocks: 2, files: 12, blockBytes: 1073741824 * 100,
                uploads: { ok: true }, billingConfigured: true };

const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // ══ Stripe configured ════════════════════════════════════════════════════
  section('Stripe configured: the card form is gone');
  let calls = [];
  let dom = makeDom(STRIPE_BILLING, USAGE, calls);
  let w = dom.window;
  await wait(600);

  ok('app script parsed and ran', typeof w.renderBillingModal === 'function');
  ok('startCheckout exists', typeof w.startCheckout === 'function');
  ok('openBillingPortal exists', typeof w.openBillingPortal === 'function');
  ok('loadBilling exists', typeof w.loadBilling === 'function');
  ok('handleBillingReturn exists', typeof w.handleBillingReturn === 'function');

  setG(w, 'billing = ' + JSON.stringify(STRIPE_BILLING) + '; authToken = "tok"; serverMode = true;');
  w.renderBillingModal();

  const localCard = w.document.getElementById('billingLocalCard');
  const panel = w.document.getElementById('billingStripePanel');
  ok('manual card form hidden', localCard && localCard.style.display === 'none', localCard && localCard.style.display);
  ok('stripe panel shown', panel && panel.style.display !== 'none' && panel.innerHTML.length > 0);

  const numberField = w.document.getElementById('fCardNumber');
  ok('card number input is not reachable', !!numberField && numberField.closest('#billingLocalCard').style.display === 'none');
  ok('panel contains no card/cvc inputs', !/input[^>]*(cc-number|cc-csc)/.test(panel.innerHTML), panel.innerHTML.slice(0, 200));
  ok('panel says the number never reaches BuildLogger', /never touches BuildLogger/i.test(panel.textContent));
  ok('saved card summary shown', /4242/.test(panel.textContent) && /Visa/.test(panel.textContent));
  ok('portal button offered when subscribed', /Manage billing/i.test(panel.textContent), panel.textContent.slice(0, 160));

  const banner = w.document.getElementById('billingTrialBanner');
  ok('active banner says how many people and what it costs',
     /3 people/.test(banner.textContent) && /\$59 a month/.test(banner.textContent)
       && /active/i.test(banner.textContent), banner.textContent);
  ok('banner names the renewal date', /renews/i.test(banner.textContent), banner.textContent);
  ok('banner mentions the extra storage', /2 × 100 GB/.test(banner.textContent) || /2 × 100 GB/.test(banner.textContent), banner.textContent);

  section('the tiers are a price reference, not a menu');
  const plansEl = w.document.getElementById('billingPlansEl');
  ok('three tiers rendered', plansEl.querySelectorAll('.billing-plan').length === 3);
  ok('the one the headcount puts it on is marked', plansEl.querySelectorAll('.billing-plan.current').length === 1);
  // Nobody picks a band, so the cards must not pretend to be buttons.
  ok('they are not focusable', plansEl.querySelectorAll('.billing-plan[tabindex]').length === 0,
     plansEl.innerHTML.slice(0, 200));
  ok('they claim no button role', !/role="button"/.test(plansEl.innerHTML));
  ok('and report no pressed state', !/aria-pressed/.test(plansEl.innerHTML));
  ok('each reads out both halves of its price and the range it covers',
     /aria-label="Crew, \$29 a month plus \$15 a person, 1–10 people, you are here"/.test(plansEl.innerHTML),
     plansEl.innerHTML.slice(0, 400));
  ok('the fee and the rate both come from the server, not from a copy in the app',
     /\$56<span>\/mo<\/span>/.test(plansEl.innerHTML)
     && /\+ \$9 a person/.test(plansEl.innerHTML), plansEl.innerHTML.slice(0, 1200));

  section('the bill is itemised by bracket, with the total under it');
  const seatsEl = w.document.getElementById('billingSeats');
  const seatTxt = seatsEl.textContent.replace(/\s+/g, ' ');
  ok('it says how many people are on the account', /3 people on this account/.test(seatTxt), seatTxt.slice(0, 160));
  ok('and what the next one costs', /next person costs .*\$15 a month/.test(seatTxt), seatTxt.slice(0, 220));
  ok('the service fee is a line of its own',
     /Crew service, including the first person\s*\$29/.test(seatTxt), seatTxt);
  ok('the people are a line of their own',
     /2 people after the first\s*at \$15 each\s*\$30/.test(seatTxt), seatTxt);
  ok('the total is stated', /Every month\s*\$59/.test(seatTxt), seatTxt);
  ok('and so is the per-head figure, which is the real argument',
     /\$19\.67 a person/.test(seatTxt), seatTxt);

  section('starting the subscription hands off to Stripe');
  calls.length = 0;
  dom._nav.length = 0;
  await w.startSubscription();
  await wait(80);
  const co = calls.find(c => c.url.includes('/api/billing/checkout'));
  ok('checkout endpoint called', !!co, calls.map(c => c.url));
  ok('no plan is sent, because there is none to send',
     co && co.body.plan === undefined, co && co.body);
  // jsdom will not navigate, but it reports the attempt; the URL assigned is
  // whatever the checkout response carried.
  ok('browser navigated away to Stripe', dom._nav.length === 1, dom._nav);
  ok('no PUT /api/billing was made', !calls.some(c => c.method === 'PUT' && c.url.endsWith('/api/billing')), calls.map(c => c.method + ' ' + c.url));

  section('an in-place update does not redirect');
  calls.length = 0; dom._nav.length = 0;
  calls._checkout = { ok: true, updated: true, plan: 'crew', people: 3, seats: 2, blocks: 3 };
  await w.startCheckout(3);
  await wait(80);
  ok('stayed on the page', dom._nav.length === 0, dom._nav);
  ok('billing reloaded after the change', calls.some(c => c.url.endsWith('/api/billing')), calls.map(c => c.url));
  delete calls._checkout;

  section('billing portal');
  calls.length = 0; dom._nav.length = 0;
  await w.openBillingPortal();
  await wait(80);
  ok('portal endpoint called', calls.some(c => c.url.includes('/api/billing/portal')), calls.map(c => c.url));
  ok('browser navigated to the portal', dom._nav.length === 1, dom._nav);

  section('persistBilling stands aside');
  calls.length = 0;
  w.persistBilling();
  await wait(30);
  ok('no PUT to /api/billing under Stripe', !calls.some(c => c.method === 'PUT'), calls.map(c => c.method + ' ' + c.url));

  section('buying storage without a plan falls into checkout');
  calls.length = 0; dom._nav.length = 0;
  calls._sbStatus = 409;
  calls._sb = { error: 'Start the subscription first — storage is added to it', useCheckout: true };
  await w.buyStorageBlock(2);
  await wait(80);
  ok('checkout started from the storage button', calls.some(c => c.url.includes('/api/billing/checkout')), calls.map(c => c.url));
  const sbco = calls.find(c => c.url.includes('/api/billing/checkout'));
  ok('the requested block count is carried over', sbco && sbco.body.blocks === 2, sbco && sbco.body);
  delete calls._sbStatus; delete calls._sb;

  // ── Unsubscribing from inside the app ──────────────────────────────────
  section('the way out is in the billing window');
  setG(w, "billing.subscription = " + JSON.stringify(STRIPE_BILLING.subscription) + ";");
  w.renderBillingModal();
  const cancelRow = w.document.getElementById('billingCancelRow');
  ok('a live subscription offers a way to cancel',
     /Cancel subscription/i.test(cancelRow.textContent), cancelRow.textContent.slice(0, 140));
  ok('and says the use is paid through the period',
     /until the end of\s+the period you have paid for/i.test(cancelRow.textContent),
     cancelRow.textContent.slice(0, 200));

  w.openCancelSub();
  const cbody = w.document.getElementById('cancelSubBody');
  ok('the confirmation names the plan', /Crew/.test(cbody.textContent), cbody.textContent.slice(0, 120));
  ok('...and the date use runs to', /\b\w{3} \d{1,2}, 2026\b/.test(cbody.textContent), cbody.textContent.slice(0, 160));
  ok('...says uploads stop after it', /stop uploading/i.test(cbody.textContent), cbody.textContent);
  ok('...and that nothing is deleted', /Nothing is deleted/i.test(cbody.textContent), cbody.textContent);
  ok('...and that it can be undone before then', /Change your mind/i.test(cbody.textContent), cbody.textContent);
  ok('the destructive button carries the date, not just a word',
     /Cancel on \w{3} \d{1,2}, 2026/.test(w.document.getElementById('cancelSubGo').textContent),
     w.document.getElementById('cancelSubGo').textContent);
  ok('the safe choice is the filled button, the cancel one is not',
     w.document.querySelector('#cancelSubModal .btn-confirm').textContent.trim() === 'Keep my subscription' &&
     w.document.getElementById('cancelSubGo').className.includes('btn-danger'));
  ok('the reason is optional', w.document.getElementById('fCancelReason').value === '');

  calls.length = 0;
  w.document.getElementById('fCancelReason').value = 'We are not using it enough';
  w.document.getElementById('fCancelNote').value = 'Crew kept forgetting to upload.';
  await w.confirmCancelSub();
  await wait(60);
  const cancelCall = calls.find(c => c.url.includes('/api/billing/cancel'));
  ok('it posts the cancellation', cancelCall && cancelCall.method === 'POST', calls.map(c => c.url));
  ok('with the reason and the note together',
     cancelCall && /not using it enough — Crew kept forgetting/.test(cancelCall.body.reason), cancelCall && cancelCall.body);
  ok('the app takes the server answer, not its own guess',
     getG(w, 'billing.subscription.cancelAtPeriodEnd') === true, getG(w, 'JSON.stringify(billing.subscription)'));
  ok('the confirmation closes behind it',
     !w.document.getElementById('cancelSubModal').classList.contains('open'));
  ok('and the billing window now offers to restart',
     /Restart subscription/i.test(w.document.getElementById('billingCancelRow').textContent),
     w.document.getElementById('billingCancelRow').textContent.slice(0, 140));

  calls.length = 0;
  await w.resumeSub();
  await wait(60);
  const resumeCall = calls.find(c => c.url.includes('/api/billing/resume'));
  ok('restarting posts to resume', resumeCall && resumeCall.method === 'POST', calls.map(c => c.url));
  ok('and the window goes back to offering a cancel',
     /Cancel subscription/i.test(w.document.getElementById('billingCancelRow').textContent),
     w.document.getElementById('billingCancelRow').textContent.slice(0, 140));

  section('a server that refuses leaves the subscription alone');
  w.openCancelSub();
  calls._cancelStatus = 409;
  calls._cancel = { error: 'There is no active subscription to cancel' };
  await w.confirmCancelSub();
  await wait(60);
  const cerr = w.document.getElementById('cancelSubErr');
  ok('the refusal is shown, in the server\'s own words',
     cerr.style.display === 'block' && /no active subscription/i.test(cerr.textContent), cerr.textContent);
  ok('the window stays open so it can be retried',
     w.document.getElementById('cancelSubModal').classList.contains('open'));
  ok('nothing was marked as cancelled locally',
     getG(w, 'billing.subscription.cancelAtPeriodEnd') === false, getG(w, 'JSON.stringify(billing.subscription)'));
  ok('the button is usable again', w.document.getElementById('cancelSubGo').disabled === false);
  calls._cancelStatus = 200; calls._cancel = null;
  w.closeCancelSub();

  section('cancelling and lapsing read clearly');
  setG(w, "billing.subscription = { id: 'sub_1', status: 'active', periodEnd: '2026-11-01T00:00:00.000Z', cancelAtPeriodEnd: true, live: true };");
  w.renderBillingModal();
  // The date is rendered in the viewer's local timezone, so assert on shape.
  ok('cancellation banner shows the end date',
     /Cancelling/i.test(banner.textContent) && /\b\w{3} \d{1,2}, 2026\b/.test(banner.textContent), banner.textContent);

  setG(w, "billing.subscription = { id: 'sub_1', status: 'past_due', periodEnd: null, cancelAtPeriodEnd: false, live: true };");
  w.renderBillingModal();
  ok('past_due banner asks for a new card', /didn't go through/i.test(banner.textContent), banner.textContent);
  ok('past_due banner promises nothing was removed', /nothing has been removed/i.test(banner.textContent), banner.textContent);

  setG(w, "billing.subscription = { id: null, status: 'canceled', periodEnd: null, cancelAtPeriodEnd: false, live: false };"
        + "billing.trialEnds = null;"
        + "billing.uploads = { ok: false, reason: 'Your subscription has ended. Restart it to keep adding photos — everything already uploaded stays available.' };");
  w.renderBillingModal();
  ok('lapsed banner uses the server wording', /subscription has ended/i.test(banner.textContent), banner.textContent);
  ok('lapsed banner promises the photos stay', /stays available/i.test(banner.textContent), banner.textContent);
  ok('no trial date is invented under Stripe', getG(w, 'billing.trialEnds') === null, getG(w, 'billing.trialEnds'));
  const panel2 = w.document.getElementById('billingStripePanel');
  ok('with no subscription the button adds a payment method', /Add a payment method/i.test(panel2.textContent), panel2.textContent.slice(0, 120));

  section('a 402 upload pauses the outbox');
  setG(w, "blOutbox = ['abc']; blBillingPaused = true;");
  w.updateOutboxBadge();
  const badge = w.document.getElementById('outboxBadge');
  ok('badge says the subscription ended', /subscription ended/i.test(badge.textContent), badge.textContent);
  setG(w, 'blBillingPaused = false; blStorageFull = true;');
  w.updateOutboxBadge();
  ok('storage-full wording still distinct', /storage full/i.test(badge.textContent), badge.textContent);

  dom.window.close();

  // ══ Stripe not configured ════════════════════════════════════════════════
  section('Self-hosted: nothing changed');
  calls = [];
  dom = makeDom(LOCAL_BILLING, Object.assign({}, USAGE, { billingConfigured: false }), calls);
  w = dom.window;
  await wait(600);
  setG(w, 'billing = ' + JSON.stringify(LOCAL_BILLING) + '; authToken = "tok"; serverMode = true;');
  w.renderBillingModal();

  const lc = w.document.getElementById('billingLocalCard');
  const sp = w.document.getElementById('billingStripePanel');
  ok('manual card form visible', lc && lc.style.display !== 'none', lc && lc.style.display);
  ok('stripe panel hidden', sp && sp.style.display === 'none', sp && sp.style.display);
  ok('card form shown when no card saved', w.document.getElementById('billingCardForm').style.display === 'block');
  ok('trial banner still used', /Free trial/i.test(w.document.getElementById('billingTrialBanner').textContent));

  // Off Stripe, starting a subscription is a local write and never a redirect.
  calls.length = 0;
  w.startSubscription();
  await wait(60);
  ok('it stays local (PUT, not checkout)',
     calls.some(c => c.method === 'PUT' && c.url.endsWith('/api/billing')) &&
     !calls.some(c => c.url.includes('/checkout')), calls.map(c => c.method + ' ' + c.url));
  ok('and the band is still the one the headcount gives, not one that was chosen',
     getG(w, 'seatInfo().band') === 'crew', getG(w, 'seatInfo().band'));

  // The Luhn path must still work for self-hosted operators
  w.document.getElementById('fCardNumber').value = '4242 4242 4242 4242';
  w.document.getElementById('fCardExp').value = '12/30';
  w.document.getElementById('fCardCvc').value = '123';
  w.document.getElementById('fCardName').value = 'Rudy Kim';
  w.saveCard();
  ok('card summary recorded locally', getG(w, 'billing.card && billing.card.last4') === '4242', getG(w, 'JSON.stringify(billing.card)'));
  ok('brand detected', getG(w, 'billing.card.brand') === 'Visa', getG(w, 'JSON.stringify(billing.card)'));
  ok('card number field cleared after save', w.document.getElementById('fCardNumber').value === '');
  ok('cvc field cleared after save', w.document.getElementById('fCardCvc').value === '');

  w.document.getElementById('fCardNumber').value = '4242 4242 4242 4243';
  w.saveCard();
  ok('bad card number still rejected', w.document.getElementById('billingCardErr').style.display === 'block');

  dom.window.close();
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
