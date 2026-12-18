// The app side of the member rules (Codex review of e4d241a, Dec 17 2026):
//   1 · a person's own None / View on the roster survives into the crew list a
//       new job is seeded from, and into every new phase — never lifted to the
//       group's Upload default
//   4 · a team member is not the account owner: owner-only controls are not
//       theirs; job editing follows their Upload access, as on the server
// Needs jsdom + fake-indexeddb (as smoke.js):  node test/memberuicheck.js
const fs = require('fs'), nodeCrypto = require('crypto'), path = require('path');
require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
  const dom = new JSDOM(fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), {
    runScripts: 'dangerously', url: 'http://localhost:3000/', virtualConsole: vc, pretendToBeVisual: true,
    beforeParse(w) {
      w.indexedDB = globalThis.indexedDB; w.IDBKeyRange = globalThis.IDBKeyRange;
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true;
      Object.defineProperty(w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
      w.TextEncoder = TextEncoder;
      w.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    },
  });
  const w = dom.window;
  await wait(900);
  const G = e => w.eval(e);
  ok('page boots without script errors', errors.length === 0, errors);

  section('1 · own None / View survives into new jobs and phases');
  G(`currentUser = { id: 'srv_1', name: 'Owner', email: 'o@x', role: 'owner', seat: 'owner', accountId: 1 };
     teamRoster = [
       { id: 'srv5', serverId: 5, name: 'Fay', email: 'fay@x', group: 'consultant', access: 'none' },
       { id: 'srv6', serverId: 6, name: 'Val', email: 'val@x', group: 'consultant', access: 'view' },
       { id: 'srv7', serverId: 7, name: 'Ari', email: 'ari@x', group: 'consultant', access: 'upload' },
       { id: 'srv8', serverId: 8, name: 'Lou', email: 'lou@x', group: 'consultant' },
     ];
     defaultCrew = {}; rebuildDefaultCrew();`);
  const crew = JSON.parse(G('JSON.stringify(cloneDefaultCrew())'));
  const fayEntry = (crew.consultant || []).find(m => m.id === 'srv5');
  ok('the crew list a new job is seeded from keeps Fay\'s own level', fayEntry && fayEntry.access === 'none', fayEntry);
  const lv = JSON.parse(G(`(() => {
    const p = { id: 'newJob', name: 'New', phases: [{ id: 'a', name: 'A', photos: [] }] };
    ensureProjectMembers(p);
    ensurePhaseAccess(p.phases[0], p);
    // a phase added later
    p.phases.push({ id: 'b', name: 'B', photos: [] });
    ensurePhaseAccess(p.phases[1], p);
    return JSON.stringify({ a: p.phases[0].phaseAccess, b: p.phases[1].phaseAccess });
  })()`));
  ok('Fay (Field, own None) gets None on a new job', lv.a.srv5 === 'none', lv.a);
  ok('Val (Field, own View) gets View', lv.a.srv6 === 'view', lv.a);
  ok('Ari (Field, own Upload) gets Upload', lv.a.srv7 === 'upload', lv.a);
  ok('Lou, with no level of her own, gets the Field default', lv.a.srv8 === 'upload', lv.a);
  ok('...and the same on a phase added later', lv.b.srv5 === 'none' && lv.b.srv6 === 'view', lv.b);

  section('4 · a team member is not the owner');
  G(`currentUser = { id: 'srv9', name: 'Mem', email: 'm@x', role: 'owner', seat: 'member', accountId: 1 };`);
  ok('isOwner() is false for a team member', G('isOwner()') === false);
  ok('...who can still edit company settings the server lets them (templates, folders)', G('canEditCompanySettings()') === true);
  G(`window.__jobView = { id: 'jv', name: 'View job', members: { consultant: [{ id: 'srv9', name: 'Mem' }] },
        phases: [{ id: 'p1', name: 'P1', phaseAccess: { srv9: 'view' }, photos: [] }] };
     window.__jobMixed = { id: 'jm', name: 'Mixed job', members: { consultant: [{ id: 'srv9', name: 'Mem' }] },
        phases: [{ id: 'q1', name: 'Q1', phaseAccess: { srv9: 'upload' }, photos: [] },
                 { id: 'q2', name: 'Q2', phaseAccess: { srv9: 'view' }, photos: [] }] };
     window.__jobAll = { id: 'ja', name: 'All mine', members: { consultant: [{ id: 'srv9', name: 'Mem' }] },
        phases: [{ id: 'z1', name: 'Z1', phaseAccess: { srv9: 'upload' }, photos: [] }] };`);
  ok('a job where they only View: no editing', G('canEditJob(__jobView)') === false);
  ok('...and no deleting', G('canDeleteJob(__jobView)') === false);
  ok('Upload on one phase: may edit the job (as the server allows)', G('canEditJob(__jobMixed)') === true);
  ok('...but not delete it (needs Upload on all of it)', G('canDeleteJob(__jobMixed)') === false);
  ok('Upload on every phase: may delete it', G('canDeleteJob(__jobAll)') === true);
  ok('their level on a View phase reads View', G(`phaseLevelFor(__jobMixed, __jobMixed.phases[1])`) === 'view');
  // The checklist on a View phase is read-only for them; on an Upload phase it is theirs.
  G(`projects = [__jobMixed]; currentProjId = 'jm'; activePhaseId = 'q2';`);
  ok('canUpload is false on their View phase', G(`canUpload(__jobMixed.phases[1])`) === false);
  ok('...and true on their Upload phase', G(`canUpload(__jobMixed.phases[0])`) === true);
  G(`currentUser = { id: 'srv_1', name: 'Owner', email: 'o@x', role: 'owner', seat: 'owner', accountId: 1 };`);
  ok('the owner is the owner', G('isOwner()') === true && G('canDeleteJob(__jobView)') === true);
  G(`currentUser = { id: 'srv_1', name: 'Sub', email: 's@x', role: 'gc', seat: 'sub', accountId: 1 };`);
  ok('a sub edits nothing', G('isOwner()') === false && G('canEditCompanySettings()') === false && G('canEditJob(__jobAll)') === false);

  ok('no script errors', errors.length === 0, errors);
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
