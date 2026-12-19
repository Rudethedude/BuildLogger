// smoke.js — rebuilt regression pass: the app still boots and every surface
// still renders after the billing changes.
const fs = require('fs');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(x).slice(0, 200) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));

const html = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8');
const errors = [];

(async () => {
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'http://localhost:3000/', virtualConsole: vc, pretendToBeVisual: true,
    beforeParse(w) {
      w.indexedDB = globalThis.indexedDB; w.IDBKeyRange = globalThis.IDBKeyRange;
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true;
      w.fetch = async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' });
    },
  });
  const w = dom.window, d = w.document;
  await wait(900);
  const G = e => w.eval(e);

  section('boot');
  ok('no script errors during boot', errors.length === 0, errors.join(' | '));
  ok('projects loaded', G('projects.length') > 0, G('projects.length'));
  ok('landing/login page present', !!d.getElementById('loginUser'));

  section('core functions survive');
  for (const fn of ['renderProjectsPage', 'renderProjectsLibrary', 'renderPhotosLibrary',
                    'renderDocsLibrary', 'renderDetail', 'showPage', 'openProject', 'goToProjects',
                    'openBillingModal', 'renderBillingModal', 'refreshUsage', 'sweepStorage',
                    'buyStorageBlock', 'startCheckout', 'openBillingPortal', 'loadBilling',
                    'pushOutbox', 'queueBlobUpload', 'updateOutboxBadge', 'blToast',
                    'saveState', 'loadState', 'blOpenModal', 'blCloseModal', 'escHtml',
                    'stampLines', 'readExif', 'migratePhotoStorage', 'printActivePage']) {
    ok(fn + '()', typeof w[fn] === 'function');
  }

  section('library renders on every tab');
  G('currentUser = { name: "Rudy", company: "Kim Construction", role: "owner" };');
  try { w.enterApp && w.enterApp(); } catch (e) {}
  try { w.goToProjects(); } catch (e) { errors.push('goToProjects: ' + e.message); }
  await wait(200);
  // Scoped to the page that is actually showing. An unscoped '.lib' picks up
  // whichever page happens to come first in the document, which is not a fact
  // about the app and should not be one about the test.
  const projLib = d.querySelector('.page.active .lib');
  ok('projects tab uses the library shell', !!projLib);
  ok('projects table has rows', (projLib && projLib.querySelectorAll('tbody tr').length) > 0,
     projLib && projLib.querySelectorAll('tbody tr').length);

  // Open a project, which is what puts the photos and documents libraries up
  const firstId = G('projects[0].id');
  try { w.openProject(firstId); } catch (e) { errors.push('openProject: ' + e.message); }
  await wait(250);
  ok('project detail opens', G('currentProjId') === firstId, G('currentProjId'));
  const libs = d.querySelectorAll('.lib');
  ok('a library shell is showing in the project', libs.length > 0, libs.length);
  try { w.renderDetail(); } catch (e) { errors.push('renderDetail: ' + e.message); }
  await wait(150);
  ok('renderDetail() completes', true);
  try { w.renderDocsLibrary(); } catch (e) { errors.push('renderDocsLibrary: ' + e.message); }
  ok('documents library renders', true);

  ok('no errors from navigation', errors.length === 0, errors.join(' | '));

  section('billing modal opens without a server');
  try { w.openBillingModal(); } catch (e) { errors.push('openBillingModal: ' + e.message); }
  await wait(120);
  ok('modal opened', d.getElementById('billingModal').classList.contains('open'));
  ok('the three tiers rendered', d.querySelectorAll('#billingPlansEl .billing-plan').length === 3);
  ok('the bill is there with them, itemised',
     /on this account/i.test(d.getElementById('billingSeats').textContent)
       && /service, including the first person/i.test(d.getElementById('billingSeats').textContent)
       && /Every month/i.test(d.getElementById('billingSeats').textContent),
     d.getElementById('billingSeats').textContent.slice(0, 120));
  ok('offline: falls back to the local card form',
     d.getElementById('billingLocalCard').style.display !== 'none',
     d.getElementById('billingLocalCard').style.display);
  ok('stripe panel stays hidden with no server', d.getElementById('billingStripePanel').style.display === 'none');
  try { w.closeBillingModal(); } catch (e) { errors.push('closeBillingModal: ' + e.message); }
  ok('modal closed', !d.getElementById('billingModal').classList.contains('open'));

  section('billing return handler is safe with no query string');
  let threw = null;
  try { await w.handleBillingReturn(); } catch (e) { threw = e.message; }
  ok('handleBillingReturn() no-ops cleanly', threw === null, threw);

  section('accessibility of the new controls');
  w.eval('billing.stripe = { configured: true, publishableKey: "pk", planPrices: { solo: 19, crew: 49, company: 99 }, storagePrice: 5 };');
  w.eval('billing.subscription = { id: "sub_1", status: "active", periodEnd: null, cancelAtPeriodEnd: false, live: true };');
  w.renderBillingModal();
  const tiles = d.querySelectorAll('#billingPlansEl .billing-plan');
  // The tiers are a price reference, not a menu: nobody picks one, so the cards
  // are deliberately not controls. A card that looks clickable and isn't is worse
  // than a card that looks like what it is.
  ok('tier cards are not fake buttons',
     [...tiles].every(t => !t.getAttribute('role') && t.getAttribute('tabindex') === null
                        && t.getAttribute('aria-pressed') === null));
  ok('every tier card has an accessible name', [...tiles].every(t => (t.getAttribute('aria-label') || '').length > 5));
  ok('exactly one tier is marked current',
     [...tiles].filter(t => t.classList.contains('current')).length === 1);
  ok('the current tier says so in its name',
     [...tiles].some(t => /you are here/i.test(t.getAttribute('aria-label') || '')));
  const panelBtn = d.querySelector('#billingStripePanel button');
  ok('portal button is a real button', panelBtn && panelBtn.tagName === 'BUTTON' && panelBtn.type === 'button');

  section('no card fields anywhere under Stripe');
  const visibleCardInputs = [...d.querySelectorAll('input[autocomplete^="cc-"]')]
    .filter(i => { const c = i.closest('#billingLocalCard'); return !c || c.style.display !== 'none'; });
  ok('all card inputs are in the hidden fallback', visibleCardInputs.length === 0,
     visibleCardInputs.map(i => i.id).join(','));

  ok('still no script errors at the end', errors.length === 0, errors.join(' | '));

  console.log(`\n${pass}/${pass + fail} passed`);
  dom.window.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
