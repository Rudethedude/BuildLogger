// Account isolation on one device (Codex review, Dec 17 2026, items A–C).
// Signing out of company A and into company B on the same phone must carry
// nothing of A into B: not A's people (A), not A's billing (B), not a backup
// restore A started (C) — including answers from the server that arrive late.
// Needs jsdom + fake-indexeddb (as smoke.js):
//   node test/isolationcheck.js
const fs = require('fs'), nodeCrypto = require('crypto'), path = require('path');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..', 'public') + '/';

function load(fetchImpl) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(fs.readFileSync(ROOT + 'index.html', 'utf8'), {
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
const resp = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

const A = { id: 101, name: 'Alex Owner', email: 'alex@a-co.test', company: 'A Co', seat: 'owner' };
const B = { id: 202, name: 'Bea Owner', email: 'bea@b-co.test', company: 'B Co', seat: 'owner' };
const A_STAFF = { id: 7, name: 'Alice Staff', email: 'alice@a-co.test', group: 'owner', role: 'member', access: 'upload' };
const A_FIELD = { id: 8, name: 'Frank Field', email: 'frank@a-co.test', group: 'consultant', role: 'member', access: 'upload' };

// One fake server for both companies, told apart by the sign-in token.
// `hold` delays a route for one company so its answer lands after the switch.
function server(w, hold) {
  return async (url, opts = {}) => {
    url = String(url);
    if (url.startsWith('data:')) {
      const b64 = url.split(',')[1];
      return { ok: true, blob: async () => new w.Blob([Buffer.from(b64, 'base64')], { type: 'image/jpeg' }) };
    }
    const auth = (opts.headers && opts.headers.Authorization) || '';
    const co = /tokA/.test(auth) ? 'A' : /tokB/.test(auth) ? 'B' : null;
    const route = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const key = (opts.method || 'GET') + ' ' + route;
    if (hold && hold[co + ' ' + key]) await hold[co + ' ' + key];
    if (key === 'GET /api/state') return resp(200, { data: { projects: [] }, updatedAt: co + '1' });
    if (key === 'PUT /api/state') return resp(200, { savedAt: co + '2' });
    if (key === 'GET /api/members') {
      return resp(200, co === 'A'
        ? { owner: { name: A.name, email: A.email }, members: [A_STAFF, A_FIELD], seats: { used: 3 } }
        : { owner: { name: B.name, email: B.email }, members: [], seats: { used: 1 } });
    }
    if (key === 'GET /api/billing') {
      return resp(200, co === 'A'
        ? { plan: 'crew', card: { brand: 'visa', last4: '4242' }, subscription: { id: 'sub_A_private', status: 'active', live: true }, youAre: 'owner' }
        : { plan: 'crew', card: null, subscription: { id: null, status: null }, youAre: 'owner' });
    }
    if (key === 'GET /api/blobs') return resp(200, { ids: [] });
    const up = /^(POST|PUT) \/api\/blob(?:\/([^/]+))?/.exec(key);
    if (up) {
      let id = up[2] ? decodeURIComponent(up[2]) : '';
      if (!id) { try { id = JSON.parse(opts.body).id; } catch (e) {} }
      uploads.push(co + ' ' + id);
    }
    return resp(200, {});
  };
}
const uploads = [];   // every photo upload the fake server saw: 'A fileId' / 'B fileId'
const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
const names = v => JSON.stringify(v);

(async () => {
  const F = { fn: async () => resp(404, {}) };
  const { w, errors } = load(F);
  await wait(900);
  const G = e => w.eval(e);
  ok('page boots without script errors', errors.length === 0, errors);
  w.blToast = () => {};
  G(`serverMode = true;`);

  async function enter(user, tok) {
    G(`setAuthToken('${tok}')`);
    await w.serverEnterApp(user);
  }
  const hasA = () => {
    const blob = names({ teamRoster: G('teamRoster'), teamData: G('teamData'), crew: G('cloneDefaultCrew()') });
    return /Alice Staff|Frank Field|alex@a-co|Sarah Mitchell|Dave Kowalski/.test(blob) ? blob : null;
  };

  // ─────────────────────────── A ───────────────────────────
  section('A · the next account inherits none of the last one\'s people');
  F.fn = server(w);
  await enter(A, 'tokA');
  await w.loadTeam();
  ok('company A sees its own people', /Alice Staff/.test(names(G('teamRoster'))) && G('teamData.owner.name') === A.name, G('teamRoster'));
  G('serverLogout()');
  ok('signing out leaves no roster, team or crew list behind', !hasA(), hasA());
  await enter(B, 'tokB');
  ok('company B starts with none of A\'s people (before its team loads)', !hasA(), hasA());
  await w.loadTeam();
  ok('...nor after its team loads', !hasA(), hasA());
  const crew = G('JSON.stringify(cloneDefaultCrew())');
  ok('a new job in B is seeded with B\'s owner', /Bea Owner/.test(crew), crew);
  const seeded = G(`(() => { const p = { id: 'newB', name: 'New', phases: [] }; ensureProjectMembers(p); return JSON.stringify(p.members); })()`);
  ok('...and nobody from A', !/Alice|Frank|Alex|Sarah|Dave/.test(seeded), seeded);

  // A team list for A that answers after B is in.
  G('serverLogout()');
  const slowTeam = gate();
  F.fn = server(w, { 'A GET /api/members': slowTeam.p });
  await enter(A, 'tokA');
  const lateTeam = w.loadTeam();
  await wait(30);
  G('serverLogout()');
  await enter(B, 'tokB');
  slowTeam.open();
  await Promise.race([lateTeam, wait(300)]);
  await wait(30);
  ok('a team list for A that arrives after B signs in is dropped', !hasA(), hasA());
  ok('...and B\'s seat count is not A\'s', !(G('billing.seats') && G('billing.seats.used') === 3), G('billing.seats'));

  // ─────────────────────────── B ───────────────────────────
  section('B · billing stays with its own account, and out of the shared document');
  G('serverLogout()');
  F.fn = server(w);
  await enter(A, 'tokA');
  await w.loadBilling();
  ok('A\'s billing loads for A', G('billing.subscription.id') === 'sub_A_private');
  ok('billing details are never put in the shared document', !/sub_A_private|4242|"billing"/.test(G('serverPayload()')), G('serverPayload()').slice(0, 200));
  G('serverLogout()');
  const slowBill = gate();
  F.fn = server(w, { 'A GET /api/billing': slowBill.p });
  await enter(A, 'tokA');
  const lateBill = w.loadBilling();
  await wait(30);
  G('serverLogout()');
  await enter(B, 'tokB');
  slowBill.open();
  await Promise.race([lateBill, wait(300)]);
  await wait(30);
  ok('a billing answer for A that arrives after B signs in is dropped', G('billing.subscription.id') !== 'sub_A_private' && !G('billing.card'), G('JSON.stringify(billing.subscription)'));
  ok('B\'s save carries nothing of A\'s billing', !/sub_A_private|4242/.test(G('serverPayload()')));
  // A document saved by an older app version still carries a billing block.
  G(`applyState({ projects: [], billing: { subscription: { id: 'sub_from_doc' }, card: { last4: '1111' }, plan: 'enterprise' } })`);
  ok('a billing block inside a synced document is ignored', G('billing.subscription.id') !== 'sub_from_doc' && !G('billing.card') && G('billing.plan') !== 'enterprise', G('JSON.stringify(billing)').slice(0, 200));

  // ─────────────────────────── C ───────────────────────────
  section('C · a backup restore started in A never lands in B');
  G('serverLogout()');
  F.fn = server(w);
  await enter(A, 'tokA');
  w.blConfirm = async () => true;
  const realPut = w.blobPut;
  const slowPut = gate();
  w.blobPut = async (id, b) => { await slowPut.p; return realPut(id, b); };
  w.blobGet = async () => null;
  const img = 'data:image/jpeg;base64,' + Buffer.from('jpegbytes-A').toString('base64');
  const backup = { app: 'BuildLogger', version: 2, exportedAt: '2026-12-01T00:00:00Z',
    projects: [{ id: 'restoredA', name: 'A backup job', phases: [{ id: 'ph', name: 'P', photos: [{ id: 'x', blobId: 'fileFromA' }] }] }],
    media: { fileFromA: img } };
  const restoring = w.restoreBackup(backup).catch(e => e);
  await wait(60);
  G('serverLogout()');
  await enter(B, 'tokB');
  G(`projects = [{ id: 'bOwn', name: 'B job', phases: [] }]; saveState();`);
  slowPut.open();
  await restoring; await wait(50);
  w.blobPut = realPut;
  ok('B\'s projects are untouched', G(`projects.map(p => p.id).join()`) === 'bOwn', G('projects.map(p => p.id)'));
  ok('A\'s backup file is not queued to upload into B', !G('blOutbox').includes('fileFromA'), G('blOutbox'));
  const box = JSON.parse(G(`localStorage.getItem('bl_outbox_v2')`) || '{}');
  ok('...and never sent to B\'s server', !uploads.some(u => /^B .*fileFromA/.test(u)), uploads);
  ok('...nor parked under B\'s name', !((box['202'] || []).includes('fileFromA')), box);
  ok('B\'s save does not carry A\'s job', !/restoredA/.test(G('serverPayload()')));

  // The same restore with no account switch still works.
  const restoringOwn = w.restoreBackup(backup);
  await restoringOwn;
  ok('a restore that stays in the same account still completes', G(`projects.map(p => p.id).join()`) === 'restoredA', G('projects.map(p => p.id)'));

  ok('no script errors', errors.length === 0, errors);
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
