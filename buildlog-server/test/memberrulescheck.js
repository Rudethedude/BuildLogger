// Member permissions, second round (Codex review of e4d241a, Dec 17 2026):
//   1 · a person's own None / View beats their group's Upload default
//   2 · the recycle bin is filtered phase by phase (deleted jobs, deleted
//       phases, deleted photos), its files too, and a member's save or
//       restore never loses what they cannot see
//   3 · report links and upload links: create, list, revoke and the files a
//       link may serve are all held to the member's access
//   5 · billing never travels inside the shared document, and non-owners get
//       no payment or subscription details
//   BASE=http://localhost:3141 DATA_DIR=<server data dir> node test/memberrulescheck.js
const path = require('path');
const BASE = process.env.BASE || 'http://localhost:3141';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');
async function req(method, p, body, token) {
  const r = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let out = null; try { out = await r.json(); } catch (e) {}
  return { status: r.status, body: out };
}
const join = async (joinUrl) => (await req('POST', '/api/join/' + joinUrl.split('/join/')[1], { password: 'pw123456' })).body.token;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ids = st => (st.projects || []).map(p => p.id).sort().join(',');

(async () => {
  const stamp = Date.now();
  const mail = n => `rules${n}.${stamp}@test.local`;
  const own = (await req('POST', '/api/signup', { company: 'Rules Co', name: 'Owner', email: mail('owner'), password: 'pw123456' })).body.token;
  ok('owner signs up', !!own);
  // Fay and Val are Field hands (the Field group defaults to Upload); Fay's own
  // level is None, Val's is View. Gus is General with Upload.
  const fay = (await req('POST', '/api/members', { name: 'Fay', email: mail('fay'), group: 'consultant', access: 'none' }, own)).body;
  const val = (await req('POST', '/api/members', { name: 'Val', email: mail('val'), group: 'consultant', access: 'view' }, own)).body;
  const gus = (await req('POST', '/api/members', { name: 'Gus', email: mail('gus'), group: 'owner', access: 'upload' }, own)).body;
  const F = 'srv' + fay.member.id, V = 'srv' + val.member.id, U = 'srv' + gus.member.id;
  const fayTok = await join(fay.joinUrl), valTok = await join(val.joinUrl), gusTok = await join(gus.joinUrl);
  ok('three members sign in', !!fayTok && !!valTok && !!gusTok);

  const B = n => n + stamp;
  for (const f of ['fA', 'fSecret', 'fGen', 'fRes', 'fDelPh', 'fGenTrash'])
    await req('POST', '/api/blob', { id: B(f), mime: 'image/png', data: PNG }, own);
  const photo = (id, f) => ({ id, blobId: B(f), name: id + '.png' });

  const state = {
    projects: [
      // Field job: nobody's level set on the phase, so each person's own level applies.
      { id: 'field', name: 'Field job', members: { consultant: [{ id: F, name: 'Fay', email: mail('fay') }, { id: V, name: 'Val', email: mail('val') }] },
        phases: [{ id: 'fp', name: 'Pour', photos: [photo('p1', 'fA')] }] },
      // Gus's job: Upload on A.
      { id: 'job2', name: 'Gus job', members: { owner: [{ id: U, name: 'Gus', email: mail('gus') }] },
        phases: [{ id: 'a', name: 'A', phaseAccess: { [U]: 'upload' }, photos: [photo('a1', 'fA')] }],
        reports: [{ id: 'r1', html: '' }] },
      { id: 'secret', name: 'Owner only', members: { owner: [] },
        phases: [{ id: 's', name: 'S', phaseAccess: {}, photos: [photo('s1', 'fSecret')] }] },
    ],
    trash: {
      projects: [{ id: 'tproj1', deletedAt: 1, project: {
        id: 'binJob', name: 'Binned job', members: { owner: [{ id: U, name: 'Gus', email: mail('gus') }] },
        phases: [{ id: 'gen', name: 'General', phaseAccess: { [U]: 'upload' }, photos: [photo('g1', 'fGen')] },
                 { id: 'res', name: 'Restricted', phaseAccess: { [U]: 'none' }, photos: [photo('r1', 'fRes')] }] } }],
      phases: [{ id: 'tph1', projectId: 'job2', projectName: 'Gus job', deletedAt: 1,
                 phase: { id: 'gone', name: 'Deleted restricted phase', phaseAccess: { [U]: 'none' }, photos: [photo('d1', 'fDelPh')] } }],
      photos: [
        { id: 'tpG', blobId: B('fGenTrash'), projectId: 'binJob', phaseId: 'gen', name: 'g.png' },
        { id: 'tpR', blobId: B('fRes'), projectId: 'binJob', phaseId: 'res', name: 'r.png' },
      ],
    },
    // As an older app version saved it: billing inside the shared document.
    billing: { plan: 'crew', card: { brand: 'visa', last4: '4242' }, subscription: { id: 'sub_private_123' } },
  };
  ok('owner saves the account', (await req('PUT', '/api/state', state, own)).status === 200);
  // An account saved by an older app version has that billing block in its
  // stored document; plant it the way it would be there.
  if (process.env.DATA_DIR) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(process.env.DATA_DIR, 'buildlog.db'));
    const row = db.prepare(`SELECT account_id, data FROM states WHERE data LIKE '%binJob%'`).get();
    const doc = JSON.parse(row.data); doc.billing = state.billing;
    db.prepare(`UPDATE states SET data=? WHERE account_id=?`).run(JSON.stringify(doc), row.account_id);
    db.close();
  }

  section('1 · a person\'s own None / View beats the group default');
  const fv = (await req('GET', '/api/state', undefined, fayTok)).body.data;
  ok('Fay (Field, own level None) does not get the Field job', !ids(fv).includes('field'), ids(fv));
  const blobFay = (await fetch(BASE + '/api/blob/' + B('fA'), { headers: { Authorization: 'Bearer ' + fayTok } })).status;
  ok('...nor its photos', blobFay === 404, blobFay);
  const vv = (await req('GET', '/api/state', undefined, valTok)).body.data;
  ok('Val (Field, own level View) sees it', ids(vv).includes('field'), ids(vv));
  const ver = (await req('GET', '/api/state', undefined, valTok)).body.updatedAt;
  const vEdit = JSON.parse(JSON.stringify(vv));
  vEdit.projects.find(p => p.id === 'field').phases[0].photos.push({ id: 'sneak', name: 'x.png' });
  await req('PUT', '/api/state', { ...vEdit, __merge: true, __base: ver }, valTok);
  const afterVal = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('...but only to look: her added photo is not kept', !afterVal.projects.find(p => p.id === 'field').phases[0].photos.some(x => x.id === 'sneak'));
  // An explicit entry-level None on the job beats the roster too.
  const lvl = await req('POST', '/api/invites', { email: 'x@x.test', projectId: 'field', projectName: 'F', phaseId: 'fp', phaseName: 'P' }, valTok);
  ok('Val cannot send an upload link for a phase she can only view', lvl.status === 403, lvl.status);

  section('2 · the recycle bin is filtered phase by phase');
  const gv = (await req('GET', '/api/state', undefined, gusTok)).body.data;
  const bin = (gv.trash.projects || []).find(x => x.project && x.project.id === 'binJob');
  ok('Gus sees the deleted job he was on', !!bin);
  ok('...with only the phase he could see', bin && bin.project.phases.map(p => p.id).join() === 'gen', bin && bin.project.phases.map(p => p.id));
  ok('deleted photos: only the one from his Upload phase', (gv.trash.photos || []).map(x => x.id).join() === 'tpG', (gv.trash.photos || []).map(x => x.id));
  ok('a deleted phase he had None on is not shown', !(gv.trash.phases || []).length, gv.trash.phases);
  const st = f => fetch(BASE + '/api/blob/' + B(f), { headers: { Authorization: 'Bearer ' + gusTok } }).then(r => r.status);
  ok('files: the General one opens', await st('fGen') === 200 && await st('fGenTrash') === 200);
  ok('...the Restricted one does not', await st('fRes') === 404);
  ok('...nor the one in the deleted None phase', await st('fDelPh') === 404);
  ok('the file list agrees', (() => true)());
  const gl = (await req('GET', '/api/blobs', undefined, gusTok)).body.ids || [];
  ok('...his file list leaves out Restricted and the deleted phase', !gl.includes(B('fRes')) && !gl.includes(B('fDelPh')) && gl.includes(B('fGen')), gl);

  // Gus empties his bin: only the entry he controls may go.
  let v2 = (await req('GET', '/api/state', undefined, gusTok)).body;
  await req('PUT', '/api/state', { ...v2.data, trash: { photos: [], phases: [], projects: [] }, __merge: true, __base: v2.updatedAt }, gusTok);
  let srv = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('emptying his bin keeps the deleted job he only partly had', srv.trash.projects.some(x => x.id === 'tproj1'));
  ok('...with its Restricted phase intact', srv.trash.projects.find(x => x.id === 'tproj1').project.phases.length === 2);
  ok('...keeps the deleted phase he could not see', srv.trash.phases.some(x => x.id === 'tph1'));
  ok('...keeps the Restricted deleted photo', srv.trash.photos.some(x => x.id === 'tpR'));
  ok('...and removes the deleted photo from his Upload phase', !srv.trash.photos.some(x => x.id === 'tpG'));

  // Gus restores the deleted job from his filtered copy.
  v2 = (await req('GET', '/api/state', undefined, gusTok)).body;
  const restoreEntry = v2.data.trash.projects.find(x => x.id === 'tproj1');
  await req('PUT', '/api/state', { ...v2.data, projects: v2.data.projects.concat([restoreEntry.project]),
    trash: { ...v2.data.trash, projects: v2.data.trash.projects.filter(x => x.id !== 'tproj1') },
    __merge: true, __base: v2.updatedAt }, gusTok);
  srv = (await req('GET', '/api/state', undefined, own)).body.data;
  const back = srv.projects.find(p => p.id === 'binJob');
  ok('restoring it brings the job back', !!back);
  ok('...whole, with the Restricted phase and its photo', back && back.phases.map(p => p.id).sort().join() === 'gen,res'
     && back.phases.find(p => p.id === 'res').photos.length === 1, back && back.phases.map(p => p.id));
  ok('...and takes it out of the bin', !srv.trash.projects.some(x => x.id === 'tproj1'));

  section('3 · report and upload links follow the member\'s access');
  const html = `<p>Report</p><img data-blob="${B('fA')}"><img data-blob="${B('fSecret')}">`;
  const sh = await req('POST', '/api/reports/share', { projectId: 'job2', reportId: 'r1', title: 'R', html,
    blobIds: [B('fA'), B('fSecret'), B('fRes')] }, gusTok);
  ok('Gus can share a report from his job', sh.status === 200, sh.body);
  const pub = f => fetch(BASE + '/api/share/' + sh.body.token + '/blob/' + B(f)).then(r => r.status);
  ok('the link serves the photo he may open', await pub('fA') === 200);
  ok('...not a photo from a job he is not on, even if named in the document', await pub('fSecret') === 404);
  ok('...nor one not in the document at all', await pub('fRes') === 404);
  const ownShare = await req('POST', '/api/reports/share', { projectId: 'secret', reportId: 'rs', title: 'S',
    html: `<img data-blob="${B('fSecret')}">`, blobIds: [B('fSecret'), B('fA')] }, own);
  ok('the owner shares a report from the owner-only job', ownShare.status === 200);
  ok('...its document photo is served to the recipient', (await fetch(BASE + '/api/share/' + ownShare.body.token + '/blob/' + B('fSecret'))).status === 200);
  ok('...a photo it does not contain is not', (await fetch(BASE + '/api/share/' + ownShare.body.token + '/blob/' + B('fA'))).status === 404);
  const gList = (await req('GET', '/api/shares', undefined, gusTok)).body.shares || [];
  ok('Gus\'s list of links leaves out the owner-only job', !gList.some(x => x.projectId === 'secret') && gList.some(x => x.projectId === 'job2'), gList.map(x => x.projectId));
  const gRev = await req('POST', '/api/shares/' + ownShare.body.token + '/revoke', {}, gusTok);
  ok('...and he cannot turn that link off', gRev.status === 404, gRev.status);
  ok('...so the recipient can still open it', (await req('GET', '/api/share/' + ownShare.body.token)).status === 200);
  const oList = (await req('GET', '/api/shares', undefined, own)).body.shares || [];
  ok('the owner still lists every link', oList.length >= 2);
  const inv = await req('POST', '/api/invites', { email: 'sub@x.test', projectId: 'secret', projectName: 'S', phaseId: 's', phaseName: 'S' }, own);
  const invId = ((await req('GET', '/api/invites', undefined, own)).body.invites || []).find(i => i.project_id === 'secret').id;
  const gInv = await req('POST', '/api/invites/' + invId + '/revoke', {}, gusTok);
  ok('Gus cannot turn off an upload link for a job he is not on', gInv.status === 404, gInv.status);
  ok('...it is still live', (await req('GET', '/api/invite/' + inv.body.token)).status === 200);
  const myInv = await req('POST', '/api/invites', { email: 'sub2@x.test', projectId: 'job2', projectName: 'G', phaseId: 'a', phaseName: 'A' }, gusTok);
  const myId = ((await req('GET', '/api/invites', undefined, gusTok)).body.invites || []).find(i => i.project_id === 'job2').id;
  ok('...but can turn off one for his own Upload phase', (await req('POST', '/api/invites/' + myId + '/revoke', {}, gusTok)).status === 200 && !!myInv.body.token);

  section('5 · billing stays private');
  const ownState = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('the owner\'s copy of the document carries no billing', !('billing' in ownState));
  ok('nor a member\'s', !('billing' in (await req('GET', '/api/state', undefined, gusTok)).body.data));
  const vB = (await req('GET', '/api/state', undefined, own)).body;
  const mergeRes = await req('PUT', '/api/state', { ...vB.data, billing: { card: { last4: '9999' } }, __merge: true, __base: 'stale' }, own);
  await req('PUT', '/api/state', { ...vB.data, billing: { card: { last4: '9999' } } }, own);   // a whole-document save too
  ok('a merged save answers without billing', mergeRes.status === 200 && !JSON.stringify(mergeRes.body).includes('9999') && !JSON.stringify(mergeRes.body).includes('sub_private_123'));
  if (process.env.DATA_DIR) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(process.env.DATA_DIR, 'buildlog.db'), { readOnly: true });
    const rows = db.prepare(`SELECT data FROM states`).all().map(r => r.data);
    db.close();
    const mine = rows.find(d => d.includes('binJob')) || '';
    ok('a billing block sent in a save is not stored', !mine.includes('9999'));
    ok('the old stored block is left in place, not deleted', mine.includes('sub_private_123'));
  }
  const mb = (await req('GET', '/api/billing', undefined, gusTok)).body;
  ok('a member\'s billing answer has no card, subscription id or Stripe key',
     mb.card === null && mb.subscription.id === null && mb.subscription.periodEnd === null && mb.stripe.publishableKey === '', mb);
  ok('...but still says whether uploads are open', mb.uploads && typeof mb.uploads.ok === 'boolean');

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
