// Approval links and keyboard access (RUD-9 frontend findings F1–F4).
//  F1  Turning a report link off keeps it until the server confirms, shows a
//      retryable error on HTTP/network failure, and is tied to its report and
//      sign-in.
//  F2  Link lists, new links and revokes that answer after the account
//      changed never touch the next account, even with the same job ids.
//  F3  Enter / Space on the account menu (and other keyed role=button
//      controls) runs the action once.
//  F4  Log in / sign up / back / Privacy / Terms are real links Tab reaches.
// Needs jsdom + fake-indexeddb (as smoke.js / isolationcheck.js):
//   node test/approvalkbcheck.js
const fs = require('fs'), nodeCrypto = require('crypto'), path = require('path');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..', 'public') + '/';
const HTML = fs.readFileSync(ROOT + 'index.html', 'utf8');

function load(fetchImpl) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously', url: 'http://localhost:3000/', virtualConsole: vc, pretendToBeVisual: true,
    beforeParse(w) {
      w.indexedDB = globalThis.indexedDB; w.IDBKeyRange = globalThis.IDBKeyRange;
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true;
      Object.defineProperty(w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
      w.TextEncoder = TextEncoder;
      w.fetch = (...a) => fetchImpl.fn(...a);
    },
  });
  return { w: dom.window, errors };
}
const resp = (status, body, hold) => ({ ok: status < 400, status, statusText: '',
  json: async () => { if (hold) await hold; return body; }, text: async () => JSON.stringify(body) });
const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };

const A = { id: 101, name: 'Alex Owner', email: 'alex@a-co.test', company: 'A Co', seat: 'owner' };
const B = { id: 202, name: 'Bea Owner', email: 'bea@b-co.test', company: 'B Co', seat: 'owner' };
const share = (co, token, extra) => ({ token, url: 'http://localhost:3000/r/' + token, projectId: 'p1', reportId: 'r1',
  views: 0, ...(extra || {}), co });

// One fake server for both companies, told apart by the sign-in token.
// `rules[co + ' ' + key]` overrides one route: { status, body, hold, bodyHold, reject }.
const calls = [];
function server(w, rules = {}) {
  return async (url, opts = {}) => {
    url = String(url);
    const auth = (opts.headers && opts.headers.Authorization) || '';
    const co = /tokA/.test(auth) ? 'A' : /tokB/.test(auth) ? 'B' : null;
    let route = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const key = (opts.method || 'GET') + ' ' + route.replace(/^\/api\/shares\/[^/]+\/revoke$/, '/api/shares/:t/revoke');
    calls.push(co + ' ' + (opts.method || 'GET') + ' ' + route);
    const rule = rules[co + ' ' + key];
    if (rule) {
      if (rule.hold) await rule.hold;
      if (rule.reject) throw new TypeError('Failed to fetch');
      return resp(rule.status || 200, rule.body || {}, rule.bodyHold);
    }
    if (key === 'GET /api/state') return resp(200, { data: { projects: [] }, updatedAt: co + '1' });
    if (key === 'PUT /api/state') return resp(200, { savedAt: co + '2' });
    if (key === 'GET /api/members') return resp(200, { owner: {}, members: [], seats: { used: 1 } });
    if (key === 'GET /api/billing') return resp(200, { plan: 'crew', youAre: 'owner' });
    if (key === 'GET /api/blobs') return resp(200, { ids: [] });
    if (key === 'GET /api/shares') return resp(200, { shares: [] });
    if (key === 'POST /api/shares/:t/revoke') return resp(200, { ok: true });
    if (key === 'POST /api/reports/share') return resp(200, share(co, 'new' + co));
    return resp(200, {});
  };
}

(async () => {
  const F = { fn: async () => resp(404, {}) };
  const { w, errors } = load(F);
  await wait(900);
  const G = e => w.eval(e);
  ok('page boots without script errors', errors.length === 0, errors);
  w.blToast = () => {};
  w.blConfirm = async () => true;
  G(`serverMode = true;`);

  async function enter(user, tok, approval) {
    G(`setAuthToken('${tok}')`);
    await w.serverEnterApp(user);
    // Same project and report ids in both companies: the trap in F2.
    w.__appr = approval || null;
    G(`projects = [{ id: 'p1', name: 'Job ' + ${JSON.stringify(user.company)}, phases: [],
        reports: [{ id: 'r1', title: 'Walkthrough', blocks: [] , approval: window.__appr || undefined }] }];
       if (!projects[0].reports[0].approval) delete projects[0].reports[0].approval; saveState();`);
  }
  const approvalTok = () => G(`(reportRef('p1','r1') && reportRef('p1','r1').r.approval || {}).token || null`);
  const approvalCo = () => G(`(reportRef('p1','r1') && reportRef('p1','r1').r.approval || {}).co || null`);
  const body = () => (G(`(document.getElementById('shareApprovalBody') || {}).textContent || ''`)).replace(/\s+/g, ' ');
  const revokes = () => calls.filter(c => /\/revoke$/.test(c));
  async function openShare() { await w.openApprovalShare('p1', 'r1'); await wait(10); }

  // ─────────────────────────── F1 ───────────────────────────
  section('F1 · a link is only turned off once the server says so');
  const failures = [
    ['HTTP 500', { status: 500, body: { error: 'Database is busy' } }, /Database is busy/],
    ['HTTP 404 (e.g. no access to that job)', { status: 404, body: { error: 'No such link' } }, /No such link/],
    ['network failure', { reject: true }, /Could not reach the server/],
    ['200 without ok:true', { status: 200, body: {} }, /did not confirm/],
  ];
  for (const [label, rule, msg] of failures) {
    G('serverLogout()');
    F.fn = server(w, { 'A POST /api/shares/:t/revoke': rule });
    await enter(A, 'tokA', share('A', 'shareA1'));
    await openShare();
    await w.revokeApprovalLink();
    await wait(10);
    ok(`${label}: the report keeps its link`, approvalTok() === 'shareA1', approvalTok());
    ok(`${label}: ...also in saved data`, /shareA1/.test(G(`JSON.stringify(projects)`)));
    ok(`${label}: the window says it is still on, with the reason`, /still on/.test(body()) && msg.test(body()), body());
    ok(`${label}: and offers to try again`, !!G(`document.getElementById('shareRevokeBtn') && !(document.getElementById('shareRevokeBtn')||{}).disabled`)
       && /again/i.test(G(`document.getElementById('shareRevokeBtn').textContent`)));
    ok(`${label}: the error is announced (role=alert)`, G(`(document.getElementById('shareRevokeError')||{getAttribute(){}}).getAttribute('role')`) === 'alert');
  }
  // Retry after a failure succeeds.
  F.fn = server(w);
  await w.revokeApprovalLink(); await wait(10);
  ok('retry after a failure turns it off and removes it', approvalTok() === null, approvalTok());
  ok('...and the window shows no link out', /no link out/.test(body()), body());

  // Busy: a second press while the first is in flight sends nothing more.
  G('serverLogout()');
  const slowRevoke = gate();
  F.fn = server(w, { 'A POST /api/shares/:t/revoke': { hold: slowRevoke.p, body: { ok: true } } });
  await enter(A, 'tokA', share('A', 'shareA2'));
  await openShare();
  calls.length = 0;
  const first = w.revokeApprovalLink(); await wait(10);
  ok('while turning off, the button is disabled and says so',
     G(`(document.getElementById('shareRevokeBtn')||{}).disabled`) && /Turning it off/.test(body()), body());
  ok('...and the link is still on the report meanwhile', approvalTok() === 'shareA2');
  await w.revokeApprovalLink(); await wait(10);
  slowRevoke.open(); await first; await wait(10);
  ok('a double press sends one revoke', revokes().length === 1, revokes());
  ok('...which removes it on success', approvalTok() === null);

  // The revoke is tied to its report: a link rebuilt meanwhile is not deleted.
  G('serverLogout()');
  const slowRevoke2 = gate();
  F.fn = server(w, { 'A POST /api/shares/:t/revoke': { hold: slowRevoke2.p, body: { ok: true } } });
  await enter(A, 'tokA', share('A', 'shareOld'));
  await openShare();
  const rv = w.revokeApprovalLink(); await wait(10);
  G(`reportRef('p1','r1').r.approval = ${JSON.stringify(share('A', 'shareRebuilt'))};`);
  slowRevoke2.open(); await rv; await wait(10);
  ok('a revoke that lands after the link was rebuilt leaves the new link', approvalTok() === 'shareRebuilt', approvalTok());

  // ─────────────────────────── F2 ───────────────────────────
  section('F2 · late answers for A never land in B (same project/report ids)');
  // Revoke: A's answer arrives after B signs in.
  G('serverLogout()');
  const lateRevoke = gate();
  F.fn = server(w, { 'A POST /api/shares/:t/revoke': { hold: lateRevoke.p, body: { ok: true } } });
  await enter(A, 'tokA', share('A', 'shareA3'));
  await openShare();
  const rvA = w.revokeApprovalLink(); await wait(10);
  G('serverLogout()');
  await enter(B, 'tokB', share('B', 'shareB3'));
  await openShare();
  const bBefore = body();
  lateRevoke.open(); await rvA; await wait(10);
  ok('A\'s late revoke does not remove B\'s link', approvalTok() === 'shareB3', approvalTok());
  ok('...nor redraw B\'s share window', body() === bBefore, body());
  ok('B\'s turn-off button is not left locked by A\'s request', !G(`(document.getElementById('shareRevokeBtn')||{}).disabled`));

  // Revoke confirm dialog open across a switch: nothing is sent.
  G('serverLogout()');
  F.fn = server(w);
  await enter(A, 'tokA', share('A', 'shareA4'));
  await openShare();
  const ask = gate();
  w.blConfirm = () => ask.p;
  calls.length = 0;
  const rvAsk = w.revokeApprovalLink(); await wait(10);
  G('serverLogout()');
  await enter(B, 'tokB', share('B', 'shareB4'));
  await openShare();
  ask.open(true); await rvAsk; await wait(10);
  w.blConfirm = async () => true;
  ok('a confirm answered after the switch sends no revoke', revokes().length === 0, revokes());
  ok('...and B keeps its link', approvalTok() === 'shareB4');

  // refreshApprovals: response headers late.
  for (const [label, ruleOf] of [
    ['response', g => ({ hold: g.p, body: { shares: [share('A', 'listA', { approvedAt: '2026-12-01T00:00:00Z', approvedName: 'A client' })] } })],
    ['response body', g => ({ bodyHold: g.p, body: { shares: [share('A', 'listA', { approvedAt: '2026-12-01T00:00:00Z', approvedName: 'A client' })] } })],
  ]) {
    G('serverLogout()');
    const g = gate();
    F.fn = server(w, { 'A GET /api/shares': ruleOf(g) });
    await enter(A, 'tokA');
    const r = w.refreshApprovals(); await wait(10);
    G('serverLogout()');
    await enter(B, 'tokB', share('B', 'shareB5'));
    g.open(); await r; await wait(10);
    ok(`A's link list (late ${label}) does not overwrite B's report`, approvalTok() === 'shareB5' && approvalCo() === 'B', G(`JSON.stringify(reportRef('p1','r1').r.approval)`));
    ok(`...and is not in B's saved data`, !/listA|A client/.test(G(`JSON.stringify(projects)`)));
  }
  // Positive control: same account, list applies.
  G('serverLogout()');
  F.fn = server(w, { 'A GET /api/shares': { body: { shares: [share('A', 'listA', { approvedName: 'A client', approvedAt: '2026-12-01T00:00:00Z' })] } } });
  await enter(A, 'tokA');
  await w.refreshApprovals();
  ok('in the same account the link list is applied', approvalTok() === 'listA', approvalTok());
  // A list fetched before a revoke went through does not bring the link back.
  const preList = gate();
  F.fn = server(w, { 'A GET /api/shares': { hold: preList.p, body: { shares: [share('A', 'listA')] } } });
  await openShare();
  const rl = w.refreshApprovals(); await wait(10);
  await w.revokeApprovalLink(); await wait(10);
  ok('revoke succeeded', approvalTok() === null);
  preList.open(); await rl; await wait(10);
  ok('an older link list does not bring a turned-off link back', approvalTok() === null, approvalTok());

  // createApprovalLink: A's new link arrives after B is in.
  G('serverLogout()');
  const lateMake = gate();
  F.fn = server(w, { 'A POST /api/reports/share': { hold: lateMake.p, body: share('A', 'madeForA') } });
  await enter(A, 'tokA');
  const mk = w.openApprovalShare('p1', 'r1');     // no link yet: makes one, held
  await wait(10);
  ok('the share window shows it is making the link', /Making the link/.test(body()), body());
  G('serverLogout()');
  await enter(B, 'tokB');
  G(`_shareRef = { pid: 'p1', rid: 'r1' }; renderApprovalShare(null);`);
  lateMake.open(); await mk; await wait(30);
  ok('A\'s late new link is not attached to B\'s report', approvalTok() === null, approvalTok());
  ok('...nor shown in B\'s share window', !/madeForA/.test(G(`document.getElementById('shareApprovalBody').innerHTML`)));
  // createApprovalLink network failure shows a retry, same account.
  F.fn = server(w, { 'B POST /api/reports/share': { reject: true } });
  await w.createApprovalLink(); await wait(10);
  ok('making a link offline says so and offers Try again', /Could not reach the server/.test(body()) && /Try again/.test(body()), body());
  F.fn = server(w);
  await w.createApprovalLink(); await wait(10);
  ok('...and Try again in the same account makes it', approvalTok() === 'newB', approvalTok());

  // ─────────────────────────── F3 ───────────────────────────
  section('F3 · Enter / Space run a keyed control once');
  G(`closeApprovalShare && closeApprovalShare()`);
  G('renderUserPill()');
  const pill = () => G(`document.querySelector('#userPill .user-pill')`);
  const isOpen = () => G(`document.getElementById('userMenuHost').classList.contains('open')`);
  ok('the account menu pill is rendered', !!pill());
  ok('...and has no second inline key handler', !pill().hasAttribute('onkeydown'));
  let toggles = 0;
  const realToggle = w.toggleUserDropdown;
  w.toggleUserDropdown = () => { toggles++; return realToggle(); };
  const press = (el, key) => {
    const e = new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    el.dispatchEvent(e); return e;
  };
  if (isOpen()) G('closeUserDropdown()');
  toggles = 0; press(pill(), 'Enter');
  ok('Enter toggles the account menu once', toggles === 1, toggles);
  ok('...and leaves it open', isOpen());
  toggles = 0; press(pill(), 'Enter');
  ok('a second Enter closes it (once)', toggles === 1 && !isOpen(), { toggles, open: isOpen() });
  toggles = 0; const sp = press(pill(), ' ');
  ok('Space toggles once and does not scroll the page', toggles === 1 && isOpen() && sp.defaultPrevented, toggles);
  G('closeUserDropdown()');
  toggles = 0; press(pill(), 'a');
  ok('other keys do nothing', toggles === 0);
  w.toggleUserDropdown = realToggle;

  // Elements that still carry their own Enter handler (sidebar) also run once.
  let navs = 0;
  const realNav = w.sidebarNav;
  w.sidebarNav = (...a) => { navs++; };
  press(G(`document.getElementById('nav-dash')`), 'Enter');
  ok('sidebar item with its own key handler runs once on Enter', navs === 1, navs);
  w.sidebarNav = realNav;
  // A clickable div with only onclick still works from the keyboard.
  G(`(() => { const d = document.createElement('div'); d.id = 'kbProbe'; d.setAttribute('onclick', 'window.__probe = (window.__probe||0) + 1');
       document.body.appendChild(d); blEnhanceA11y(d.parentNode); })()`);
  const probe = G(`document.getElementById('kbProbe')`);
  ok('a plain clickable div is made a focusable button', probe.getAttribute('role') === 'button' && probe.getAttribute('tabindex') === '0');
  press(probe, 'Enter'); press(probe, ' ');
  ok('...and Enter / Space each activate it once', G('window.__probe') === 2, G('window.__probe'));

  // ─────────────────────────── F4 ───────────────────────────
  section('F4 · log in, sign up, back and policy links reach the keyboard');
  const noHref = G(`[...document.querySelectorAll('a[onclick]')].filter(a => !a.hasAttribute('href')).map(a => a.textContent.trim())`);
  ok('no link in the page is click-only (every a[onclick] has an href)', noHref.length === 0, noHref);
  const srcNoHref = (HTML.match(/<a\b(?![^>]*\bhref=)[^>]*\bonclick=/g) || []);
  ok('...also in the source markup', srcNoHref.length === 0, srcNoHref);
  const links = [
    ['top bar Log in', '.ld-topnav .ld-nav-login'],
    ['top bar Start free', '.ld-topnav .ld-btn-primary'],
    ['hero Start free', '.ld-hero-ctas .ld-btn-primary'],
    ['footer Log in', '.ld-footer-links a[href="#pageLogin"]'],
    ['Create an account', '.login-signup-link a'],
    ['Back to site', '.login-back-to-site a'],
    ['login Privacy', '#pageLogin .legal-links a[data-legal="privacy"]'],
    ['login Terms', '#pageLogin .legal-links a[data-legal="terms"]'],
    ['sign-up Terms', '#signupModal a[data-legal="terms"]'],
    ['sign-up Privacy', '#signupModal a[data-legal="privacy"]'],
  ];
  for (const [label, sel] of links) {
    const a = G(`document.querySelector(${JSON.stringify(sel)})`);
    ok(`${label}: a focusable link (href, in tab order)`, !!a && a.hasAttribute('href') && a.tabIndex === 0, a && a.outerHTML.slice(0, 160));
  }
  ok('policy links point at the server pages', G(`document.querySelector('#pageLogin a[data-legal="privacy"]').getAttribute('href')`) === '/privacy'
     && G(`document.querySelector('#pageLogin a[data-legal="terms"]').getAttribute('href')`) === '/terms');
  ok('policy links open in a new tab safely', G(`[...document.querySelectorAll('a[data-legal]')].every(a => a.target === '_blank' && /noopener/.test(a.rel))`));
  // Activating them (Enter on a link fires click) runs the same action as a tap and does not change the address.
  G('serverLogout()');
  const opened = [];
  w.open = (u, t, f) => { opened.push(u); return null; };
  const hashBefore = G('location.hash');
  G(`document.querySelector('#pageLogin a[data-legal="terms"]').click()`);
  ok('activating Terms opens the policy page once', opened.length === 1 && /\/terms$/.test(opened[0]), opened);
  G(`document.querySelector('.login-signup-link a').click()`);
  ok('activating Create an account opens sign-up', G(`document.getElementById('signupModal').classList.contains('open')`));
  G(`closeSignupModal()`);
  G(`document.querySelector('.login-back-to-site a').click()`);
  ok('activating Back to site shows the landing page', G(`document.getElementById('pageLanding').style.display`) === 'block');
  G(`document.querySelector('.ld-topnav .ld-nav-login').click()`);
  ok('activating Log in shows the sign-in form', G(`document.getElementById('pageLanding').style.display`) === 'none');
  ok('...and none of them changes the address', G('location.hash') === hashBefore, G('location.hash'));

  ok('no script errors', errors.length === 0, errors);
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
