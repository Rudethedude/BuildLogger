// Owner page and crew app checks for the Codex follow-up (Dec 2026): findings 3, 8, 12, 16, 23 and
// photos from before company tagging. Needs jsdom + fake-indexeddb (as smoke.js):
//   node test/clientcheck.js
const fs = require('fs'), nodeCrypto = require('crypto');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));
const path = require('path');
const ROOT = path.join(__dirname, '..', 'public') + '/';

function load(file, fetchImpl) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(fs.readFileSync(ROOT + file, 'utf8'), {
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
const resp = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), blob: async () => new Blob([JSON.stringify(body)]) });

(async () => {
  // ───────────────────────── owner page ─────────────────────────
  const F = { fn: async () => resp(404, {}) };
  const { w, errors } = load('index.html', F);
  await wait(900);
  const G = e => w.eval(e);
  ok('page boots without script errors', errors.length === 0, errors);

  section('8 · local passwords use PBKDF2');
  const u = {};
  await w.setLocalPassword(u, 'Secret123');
  const want = nodeCrypto.pbkdf2Sync('Secret123', u.salt, 310000, 32, 'sha256').toString('hex');
  ok('stored as PBKDF2-SHA256, 310,000 rounds', u.kdf === 'pbkdf2-sha256' && u.iter === 310000 && u.passHash === want, u);
  ok('no plain password kept', !('password' in u));
  ok('right password accepted', await w.checkLocalPassword(u, 'Secret123') === true);
  ok('wrong password refused', await w.checkLocalPassword(u, 'Secret124') === false);
  const old = {};
  w.setLegacyLocalPassword(old, 'abc12345');
  ok('an older account still signs in', await w.checkLocalPassword(old, 'abc12345') === true);
  ok('...and is moved to PBKDF2 when it does', old.kdf === 'pbkdf2-sha256', old);
  ok('...and still signs in after that', await w.checkLocalPassword(old, 'abc12345') === true);

  section('3 · switching accounts leaves nothing of the previous one');
  G(`billing.plan = 'pro'; billing.card = { last4: '4242' }; billing.subscription.id = 'sub_A';`);
  G('clearWorkspace()');
  ok('billing is reset with the rest of the workspace', G('billing.plan') === 'crew' && G('billing.card') === null && G('billing.subscription.id') === null, G('JSON.stringify(billing)'));
  ok('billing is not in a fresh workspace\'s save', !G('serverPayload()').includes('sub_A'));

  // A slow account load that finishes after sign-out must not land.
  F.fn = async (url, opts) => {
    if (String(url).endsWith('/api/state') && (!opts || !opts.method)) {
      await wait(300);
      return resp(200, { data: { projects: [{ id: 'fromA', name: 'Company A job', phases: [] }] }, updatedAt: 'v1' });
    }
    return resp(200, {});
  };
  G(`serverMode = true; setAuthToken('tokA');`);
  const entering = w.serverEnterApp({ id: 101, name: 'A', email: 'a@x', company: 'A Co', seat: 'owner' }).catch(e => e);
  await wait(50);
  G('serverLogout()');
  await entering; await wait(50);
  ok('an account that finishes loading after sign-out is not shown', !G(`projects.some(p => p.id === 'fromA')`), G('projects.map(p=>p.id)'));
  ok('...and nothing is marked ready to save', G('_serverStateReady') === false);

  // A save that answers after the account changed must not be applied.
  F.fn = async (url, opts) => {
    if (String(url).endsWith('/api/state') && (!opts || !opts.method)) return resp(200, { data: { projects: [{ id: 'bJob', name: 'B job', phases: [] }] }, updatedAt: 'vB' });
    if (String(url).endsWith('/api/state') && opts.method === 'PUT') {
      await wait(300);
      return resp(200, { merged: true, savedAt: 'vB2', state: { projects: [{ id: 'leaked', name: 'merged from B', phases: [] }] } });
    }
    return resp(200, {});
  };
  G(`setAuthToken('tokB');`);
  await w.serverEnterApp({ id: 202, name: 'B', email: 'b@x', company: 'B Co', seat: 'owner' });
  G(`projects.push({ id: 'bNew', name: 'new', phases: [] });`);
  const saving = w.pushServerState();
  await wait(50);
  G(`newSessionGen(); clearWorkspace(); projects = [{ id: 'cJob', name: 'C', phases: [] }];`);
  await saving;
  ok('a save answered after the account changed is ignored', !G(`projects.some(p => p.id === 'leaked')`) && G(`projects.some(p => p.id === 'cJob')`), G('projects.map(p=>p.id)'));

  section('photos from before company tagging are offered, never assumed');
  G(`serverLogout()`);
  F.fn = async (url, opts) => {
    if (String(url).endsWith('/api/state') && (!opts || !opts.method))
      return resp(200, { data: { projects: [{ id: 'j', name: 'J', phases: [{ id: 'p', name: 'P', photos: [{ id: 'i1', blobId: 'oursOld' }] }] }] }, updatedAt: 'v' });
    return resp(500, {});
  };
  G(`localStorage.setItem('bl_outbox_v2', JSON.stringify({ unowned: ['oursOld', 'someoneElses'] }));`);
  let asked = null;
  w.blConfirm = async (msg) => { asked = msg; return true; };
  G(`setAuthToken('tokD');`);
  await w.serverEnterApp({ id: 303, name: 'D', email: 'd@x', company: 'D Co', seat: 'owner' });
  await w.offerUnownedPhotos(G('_sessionGen'));
  ok('the person is asked first', !!asked && /1 photo/.test(asked), asked);
  ok('only the photo this account\'s jobs use is taken on', G(`blOutbox.includes('oursOld') && !blOutbox.includes('someoneElses')`), G('blOutbox'));
  ok('the other stays parked', JSON.parse(G(`localStorage.getItem('bl_outbox_v2')`)).unowned.join() === 'someoneElses', G(`localStorage.getItem('bl_outbox_v2')`));
  const before = G(`blOutbox.length`);
  G('_unownedAsked = false'); w.blConfirm = async () => false;
  G(`localStorage.setItem('bl_outbox_v2', JSON.stringify({ unowned: ['oursOld'] }))`); G(`blOutbox = []`);
  await w.offerUnownedPhotos(G('_sessionGen'));
  ok('saying no leaves them parked', G('blOutbox.length') === 0 && JSON.parse(G(`localStorage.getItem('bl_outbox_v2')`)).unowned.length === 1);

  section('photo uploads stop when the account changes');
  const sent = [];
  F.fn = async (url, opts) => { if (/\/api\/blob/.test(String(url))) sent.push(opts.headers.Authorization); return resp(200, {}); };
  w.blobGet = async () => { await wait(200); return new w.Blob(['x'], { type: 'image/jpeg' }); };
  G(`blOutbox = ['pend1']; _outboxOwner = 303; saveOutbox(); _blPushing = false;`);
  const pushing = w.pushOutbox();
  await wait(50);
  G(`newSessionGen(); setAuthToken('tokE'); _outboxOwner = 404; blOutbox = [];`);
  await pushing;
  ok('nothing is sent with the next account\'s sign-in', !sent.some(h => /tokE/.test(h)), sent);
  ok('the first account\'s photo is still waiting under its own name', (JSON.parse(G(`localStorage.getItem('bl_outbox_v2')`))['303'] || []).includes('pend1'), G(`localStorage.getItem('bl_outbox_v2')`));

  section('23 · restoring a backup');
  G(`serverLogout(); serverMode = false; setAuthToken(null); projects = [{ id: 'keep', name: 'Current', phases: [] }];`);
  let toast = '';
  w.blToast = (m) => { toast = m; };
  w.blConfirm = async () => true;
  const img = 'data:image/jpeg;base64,' + Buffer.from('jpegbytes').toString('base64');
  F.fn = async (url) => {
    if (String(url).startsWith('data:')) { const b64 = String(url).split(',')[1]; return { ok: true, blob: async () => new w.Blob([Buffer.from(b64, 'base64')], { type: 'image/jpeg' }) }; }
    return resp(404, {});
  };
  const putIds = [];
  const realPut = w.blobPut;
  w.blobPut = async (id, b) => { putIds.push(id); return realPut(id, b); };
  w.blobGet = async () => null;
  const backup = { app: 'BuildLogger', version: 2, exportedAt: '2026-12-01T00:00:00Z',
    projects: [{ id: 'restored', name: 'From backup', phases: [{ id: 'ph', name: 'P', photos: [{ id: 'a', blobId: 'inBackup' }, { id: 'b', blobId: 'notAnywhere' }] }] }],
    media: { inBackup: img } };
  // A failure while applying puts the current data back.
  const realApply = w.applyState; let first = true;
  w.applyState = (st) => { if (first) { first = false; throw new Error('boom'); } return realApply(st); };
  await w.restoreBackup(backup);
  w.applyState = realApply;
  ok('if applying fails, the current data is kept', G(`projects.map(p=>p.id).join()`) === 'keep', G(`projects.map(p=>p.id)`));
  ok('...and the person is told', /unchanged/.test(toast), toast);
  let confirmText = '';
  w.blConfirm = async (m) => { confirmText = m; return true; };
  await w.restoreBackup(backup);
  ok('the missing file is named before anything is replaced', /1 photo or file .* not in the backup/.test(confirmText), confirmText);
  ok('the backup replaces the data', G(`projects.map(p=>p.id).join()`) === 'restored');
  ok('the file in the backup is stored', putIds.includes('inBackup'));
  ok('the result says what is missing', /1 missing/.test(toast), toast);
  w.blConfirm = async () => false;
  await w.restoreBackup({ ...backup, projects: [{ id: 'never', phases: [] }] });
  ok('saying no changes nothing', G(`projects.map(p=>p.id).join()`) === 'restored');
  ok('no script errors in the owner page', errors.length === 0, errors);

  // ───────────────────────── crew app ─────────────────────────
  section('12, 16 · crew app sends stable batches with the sign-in they started under');
  const CF = { fn: async () => resp(404, {}) };
  const crew = load('field.html', CF);
  await wait(600);
  const C = e => crew.w.eval(e);
  const calls = [];
  let failNext = true;
  CF.fn = async (url, opts) => {
    if (String(url).endsWith('/api/field/photos')) {
      const b = JSON.parse(opts.body);
      calls.push({ auth: opts.headers.Authorization, batchId: b.batchId, n: b.photos.length });
      if (failNext) { failNext = false; throw new Error('lost reply'); }
      return resp(200, { ok: true });
    }
    return resp(200, {});
  };
  C(`S.token = 'crewT'; S.accountId = '7'; S.company = 'Co';`);
  for (const n of ['one', 'two']) await crew.w.eval(`outAdd({ owner: '7', projectId: 'p', phaseId: 'a', name: '${n}.jpg', src: 'data:x', bytes: 1 })`);
  await crew.w.flush();
  await crew.w.eval(`outAdd({ owner: '7', projectId: 'p', phaseId: 'a', name: 'three.jpg', src: 'data:x', bytes: 1 })`);
  await crew.w.flush();
  ok('first try sent 2 photos', calls[0] && calls[0].n === 2, calls);
  ok('the retry sends the same batch id with the same 2 photos', calls[1] && calls[1].batchId === calls[0].batchId && calls[1].n === 2, calls);
  ok('the photo taken later goes in its own batch', calls[2] && calls[2].batchId !== calls[0].batchId && calls[2].n === 1, calls);
  ok('the queue is empty afterwards', (await crew.w.eval('outAll()')).length === 0);

  calls.length = 0;
  CF.fn = async (url, opts) => {
    if (String(url).endsWith('/api/field/photos')) { calls.push({ auth: opts.headers.Authorization }); await wait(200); return resp(200, { ok: true }); }
    return resp(200, {});
  };
  await crew.w.eval(`outAdd({ owner: '7', projectId: 'p', phaseId: 'a', name: 'x.jpg', src: 'data:x', bytes: 1 })`);
  await crew.w.eval(`outAdd({ owner: '7', projectId: 'q', phaseId: 'b', name: 'y.jpg', src: 'data:x', bytes: 1 })`);
  const f = crew.w.flush();
  await wait(50);
  C(`S.token = 'otherT'; S.accountId = '8';`);
  await f;
  ok('a flush stops once a different company signs in', calls.length === 1 && /crewT/.test(calls[0].auth), calls);
  ok('...and never uses the new sign-in', !calls.some(c => /otherT/.test(c.auth)));

  section('12 · untagged photos are not claimed automatically');
  await crew.w.eval(`(async () => { const all = await outAll(); for (const it of all) await outDrop(it.id); })()`);
  await crew.w.eval(`outAdd({ projectId: 'p', phaseId: 'a', name: 'old.jpg', src: 'data:x', bytes: 1 })`);
  crew.w.confirm = () => false;
  C(`S.token = 'crewT2'; S.accountId = '9';`);
  await crew.w.offerUntagged();
  ok('saying no leaves it untagged', (await crew.w.eval('outAll()'))[0].owner == null);
  C(`S.token = 'crewT3';`);
  crew.w.confirm = () => true;
  CF.fn = async () => resp(200, { ok: true });
  await crew.w.offerUntagged();
  await wait(100);
  const left = await crew.w.eval('outAll()');
  ok('saying yes sends it to this company', left.length === 0 || String(left[0].owner) === '9', left);
  ok('no script errors in the crew app', crew.errors.length === 0, crew.errors);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
