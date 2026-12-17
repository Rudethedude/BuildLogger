// Job and phase access for team members, enforced by the server (Codex
// review, Dec 17 2026, item D). The owner sets Upload / View / None per person
// per phase; a member's own sign-in must get exactly that — on the state, on
// files, on upload links — and a member's save must never change or delete
// what they cannot touch.
//   BASE=http://localhost:3111 node test/accesscheck.js
const BASE = process.env.BASE || 'http://localhost:3111';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let out = null;
  try { out = await r.json(); } catch (e) {}
  return { status: r.status, body: out };
}
const join = async (joinUrl, password) =>
  (await req('POST', '/api/join/' + joinUrl.split('/join/')[1], { password })).body.token;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const ids = st => (st.projects || []).map(p => p.id).sort().join(',');
const phaseIds = (st, pid) => ((st.projects || []).find(p => p.id === pid) || { phases: [] }).phases.map(ph => ph.id).sort().join(',');

(async () => {
  const stamp = Date.now();
  const mail = n => `acc${n}.${stamp}@test.local`;
  const own = (await req('POST', '/api/signup', { company: 'Access Co', name: 'Owner',
                 email: mail('owner'), password: 'pw123456' })).body.token;
  ok('owner signs up', !!own);

  // Two ordinary members, Dana and Eli, and a sub.
  const dana = await req('POST', '/api/members', { name: 'Dana', email: mail('dana'), group: 'owner' }, own);
  const eli = await req('POST', '/api/members', { name: 'Eli', email: mail('eli'), group: 'consultant' }, own);
  ok('two members added', dana.status === 200 && eli.status === 200, [dana.body, eli.body]);
  const D = 'srv' + dana.body.member.id, E = 'srv' + eli.body.member.id;
  const danaTok = await join(dana.body.joinUrl, 'pw123456');
  const eliTok = await join(eli.body.joinUrl, 'pw123456');
  ok('both sign in with their own password', !!danaTok && !!eliTok);

  // Files: one per phase so each level's media can be checked.
  for (const f of ['fUp', 'fView', 'fNone', 'fOther', 'fTrash'])
    await req('POST', '/api/blob', { id: f + stamp, mime: 'image/png', data: PNG }, own);
  const F = f => f + stamp;
  const photo = (id, f) => ({ id, blobId: F(f), name: id + '.png' });

  // Job 1: Dana is on it — Upload on phase A, View on B, None on C. Eli is on
  // it as Field (default Upload) with nothing set, so the group default applies.
  // Job 2: nobody but the owner.
  const state = {
    projects: [
      { id: 'job1', name: 'Job One', updatedAt: '2026-12-01T00:00:00Z',
        members: { owner: [{ id: 'srv_owner', name: 'Owner' }, { id: D, name: 'Dana', email: mail('dana') }],
                   consultant: [{ id: E, name: 'Eli', email: mail('eli') }], gc: [] },
        phases: [
          { id: 'phA', name: 'Upload phase', phaseAccess: { [D]: 'upload' }, photos: [photo('a1', 'fUp')] },
          { id: 'phB', name: 'View phase',   phaseAccess: { [D]: 'view', [E]: 'view' }, photos: [photo('b1', 'fView')] },
          { id: 'phC', name: 'None phase',   phaseAccess: { [D]: 'none', [E]: 'none' }, photos: [photo('c1', 'fNone')] },
        ] },
      { id: 'job2', name: 'Owner only', members: { owner: [{ id: 'srv_owner', name: 'Owner' }] },
        phases: [{ id: 'phX', name: 'Secret', phaseAccess: {}, photos: [photo('x1', 'fOther')] }] },
    ],
    trash: { photos: [{ id: 'tp1', src: '', blobId: F('fTrash'), projectId: 'job2', phaseId: 'phX' }], phases: [], projects: [] },
    reportTemplates: [{ id: 't1', name: 'Shared template' }],
  };
  const put = await req('PUT', '/api/state', state, own);
  ok('owner saves the account', put.status === 200, put.body);

  section('reading: each person gets their own levels');
  const ownView = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('the owner sees every job and phase', ids(ownView) === 'job1,job2' && phaseIds(ownView, 'job1') === 'phA,phB,phC');
  const dv = (await req('GET', '/api/state', undefined, danaTok)).body.data;
  ok('Dana sees only the job she is on', ids(dv) === 'job1', ids(dv));
  ok('...with her Upload and View phases, not the None one', phaseIds(dv, 'job1') === 'phA,phB', phaseIds(dv, 'job1'));
  ok('...and none of the owner-only job\'s recycle bin', (dv.trash.photos || []).length === 0, dv.trash);
  ok('...but the company settings (templates) as staff', (dv.reportTemplates || []).length === 1);
  const ev = (await req('GET', '/api/state', undefined, eliTok)).body.data;
  ok('Eli, with nothing set, gets his group\'s default (Field = Upload) on phase A', phaseIds(ev, 'job1') === 'phA,phB', phaseIds(ev, 'job1'));

  section('files follow the same levels');
  const blob = async (f, tok) => (await fetch(BASE + '/api/blob/' + F(f), { headers: { Authorization: 'Bearer ' + tok } })).status;
  ok('Dana can open a photo in her Upload phase', await blob('fUp', danaTok) === 200);
  ok('...and in her View phase', await blob('fView', danaTok) === 200);
  ok('...not in her None phase', await blob('fNone', danaTok) === 404);
  ok('...not on a job she is not on', await blob('fOther', danaTok) === 404);
  ok('...not from a job she is not on, via the recycle bin', await blob('fTrash', danaTok) === 404);
  ok('the owner opens all of them', (await Promise.all(['fUp', 'fView', 'fNone', 'fOther', 'fTrash'].map(f => blob(f, own)))).every(s => s === 200));
  const list = (await req('GET', '/api/blobs', undefined, danaTok)).body.ids || [];
  ok('Dana\'s file list holds only what she can see', list.includes(F('fUp')) && list.includes(F('fView')) && !list.includes(F('fNone')) && !list.includes(F('fOther')), list);
  const mt = (await req('GET', '/api/media-token', undefined, danaTok)).body.token;
  ok('a video link token is held to the same files', (await fetch(BASE + '/api/blob/' + F('fNone') + '?mt=' + mt)).status === 404
    && (await fetch(BASE + '/api/blob/' + F('fUp') + '?mt=' + mt)).status === 200);

  section('writing: a member changes only what they may');
  // Dana's copy, edited every way she might try: a photo added to her Upload
  // phase (allowed); one added to her View phase, the View phase renamed,
  // herself given Upload on it, Eli removed from the job (none allowed); and a
  // job of her own (allowed). The owner-only job and None phase are absent
  // from her copy, as they would be in the app.
  const edited = JSON.parse(JSON.stringify(dv));
  const j = edited.projects[0];
  j.phases[0].photos.push({ id: 'a2', name: 'new.png' });
  j.phases[1].photos.push({ id: 'b2', name: 'sneaky.png' });
  j.phases[1].name = 'Renamed by Dana';
  j.phases[1].phaseAccess[D] = 'upload';
  j.phases[0].phaseAccess[D] = 'upload';
  j.members.consultant = [];
  j.members.owner.push({ id: 'srvX', name: 'Friend', email: 'friend@x' });
  edited.projects.push({ id: 'danaJob', name: 'Dana\'s new job', members: { owner: [{ id: D, name: 'Dana' }] },
                         phases: [{ id: 'dn1', name: 'Start', phaseAccess: { [D]: 'upload' }, photos: [] }] });
  const ver = (await req('GET', '/api/state', undefined, danaTok)).body.updatedAt;
  const dput = await req('PUT', '/api/state', { ...edited, __merge: true, __base: ver }, danaTok);
  ok('Dana\'s save is accepted', dput.status === 200, dput.body);
  ok('...and what comes back is still only her view', !dput.body.state || ids(dput.body.state) === 'danaJob,job1', dput.body.state && ids(dput.body.state));
  const after = (await req('GET', '/api/state', undefined, own)).body.data;
  const j1 = after.projects.find(p => p.id === 'job1');
  const ph = id => j1.phases.find(x => x.id === id);
  ok('her photo in the Upload phase is kept', ph('phA').photos.some(p => p.id === 'a2'));
  ok('her photo in the View phase is not', !ph('phB').photos.some(p => p.id === 'b2'), ph('phB').photos);
  ok('the View phase keeps its name', ph('phB').name === 'View phase', ph('phB').name);
  ok('she could not raise her own level', ph('phB').phaseAccess[D] === 'view', ph('phB').phaseAccess);
  ok('the None phase she could not see is untouched', ph('phC') && ph('phC').photos.length === 1 && ph('phC').phaseAccess[D] === 'none');
  ok('the job\'s people list is unchanged', j1.members.consultant.length === 1 && !j1.members.owner.some(m => m.id === 'srvX'), j1.members);
  ok('the job she is not on is untouched', !!after.projects.find(p => p.id === 'job2') && after.projects.find(p => p.id === 'job2').phases[0].photos.length === 1);
  ok('the recycle-bin entry she could not see survives', after.trash.photos.some(t => t.id === 'tp1'), after.trash);
  ok('her own new job is kept', after.projects.some(p => p.id === 'danaJob'));

  // Dana's copy, emptied: deleting the job needs Upload on all of it.
  const ver2 = (await req('GET', '/api/state', undefined, danaTok)).body.updatedAt;
  await req('PUT', '/api/state', { projects: [], trash: { photos: [], phases: [], projects: [] }, __merge: true, __base: ver2 }, danaTok);
  const after2 = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('emptying her copy does not delete a job she only partly has', ids(after2).includes('job1') && ids(after2).includes('job2'), ids(after2));
  ok('...nor its None phase', after2.projects.find(p => p.id === 'job1').phases.some(x => x.id === 'phC'));
  ok('...but does delete the job that is entirely hers', !ids(after2).includes('danaJob'), ids(after2));
  ok('...and the hidden recycle-bin entry is still there', after2.trash.photos.some(t => t.id === 'tp1'));
  // A plain (non-merge) save is held to the same rules.
  await req('PUT', '/api/state', { projects: [] }, danaTok);
  const after3 = (await req('GET', '/api/state', undefined, own)).body.data;
  ok('a whole-document save from a member cannot wipe the account', ids(after3).includes('job1') && ids(after3).includes('job2'), ids(after3));

  section('upload links and photos arriving through them');
  const linkUp = await req('POST', '/api/invites', { email: 'sub@x.test', projectId: 'job1', projectName: 'Job One', phaseId: 'phA', phaseName: 'A' }, danaTok);
  ok('Dana can send an upload link for her Upload phase', linkUp.status === 200, linkUp.body);
  const linkView = await req('POST', '/api/invites', { email: 'sub@x.test', projectId: 'job1', projectName: 'Job One', phaseId: 'phB', phaseName: 'B' }, danaTok);
  ok('...not for her View phase', linkView.status === 403, linkView.status);
  const linkOther = await req('POST', '/api/invites', { email: 'sub@x.test', projectId: 'job2', projectName: 'Owner only' }, danaTok);
  ok('...nor for a job she is not on', linkOther.status === 403, linkOther.status);
  const ownLink = await req('POST', '/api/invites', { email: 'sub@x.test', projectId: 'job2', projectName: 'Owner only', phaseId: 'phX', phaseName: 'X' }, own);
  await req('POST', '/api/invite/' + ownLink.body.token + '/photos', { photos: [{ src: 'data:image/png;base64,' + PNG, name: 's.png', bytes: 60 }] });
  await req('POST', '/api/invite/' + linkUp.body.token + '/photos', { photos: [{ src: 'data:image/png;base64,' + PNG, name: 'd.png', bytes: 60 }] });
  const dUploads = (await req('GET', '/api/invite-uploads', undefined, danaTok)).body.uploads || [];
  ok('Dana is handed only the arriving photos for her Upload phase', dUploads.length === 1 && dUploads[0].phaseId === 'phA', dUploads.map(u => u.phaseId));
  const oUploads = (await req('GET', '/api/invite-uploads', undefined, own)).body.uploads || [];
  const secret = oUploads.find(u => u.projectId === 'job2');
  await req('POST', '/api/invite-uploads/ack', { ids: [secret.id] }, danaTok);
  ok('...and cannot mark the owner-only job\'s photos as filed', ((await req('GET', '/api/invite-uploads', undefined, own)).body.uploads || []).some(u => u.id === secret.id));
  const invList = (await req('GET', '/api/invites', undefined, danaTok)).body.invites || [];
  ok('her list of upload links leaves out the job she is not on', !invList.some(i => i.project_id === 'job2'), invList.map(i => i.project_id));
  const share = await req('POST', '/api/reports/share', { projectId: 'job2', reportId: 'r1', html: '<p>x</p>' }, danaTok);
  ok('she cannot share a report from a job she is not on', share.status === 403, share.status);

  section('subs and the owner are as before');
  const sub = await req('POST', '/api/members', { email: mail('sub'), role: 'sub', projects: ['job1'] }, own);
  if (sub.status === 200 && sub.body.joinUrl) {
    const subTok = await join(sub.body.joinUrl, 'pw123456');
    const sv = (await req('GET', '/api/state', undefined, subTok)).body.data;
    ok('a sub still sees the jobs it was given', ids(sv) === 'job1', ids(sv));
    ok('...and still cannot save', (await req('PUT', '/api/state', { projects: [] }, subTok)).status === 403);
  } else {
    ok('sub accounts need the top tier here — skipped (refused as expected)', sub.status === 402 || sub.status === 403 || sub.status === 409, sub);
  }
  const ver4 = (await req('GET', '/api/state', undefined, own)).body.updatedAt;
  const ownDel = JSON.parse(JSON.stringify(after3));
  ownDel.projects = ownDel.projects.filter(p => p.id !== 'job2');
  await req('PUT', '/api/state', { ...ownDel, __merge: true, __base: ver4 }, own);
  ok('the owner can still delete any job', !ids((await req('GET', '/api/state', undefined, own)).body.data).includes('job2'));

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
