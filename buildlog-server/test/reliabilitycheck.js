// Photo safety, sync and storage (Codex review, Dec 2026: findings 11, 15,
// 16, 18). Run against a server started with SWEEP_GRACE_DAYS=0 so the
// storage clean-up can be tested without waiting a week:
//   SWEEP_GRACE_DAYS=0 DATA_DIR=… PORT=3131 node server.js
//   BASE=http://localhost:3131 node test/reliabilitycheck.js
const BASE = process.env.BASE || 'http://localhost:3131';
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
const img = 'data:image/jpeg;base64,' + Buffer.from('fakejpeg').toString('base64');

(async () => {
  const stamp = Date.now();
  const mail = n => `rel${n}.${stamp}@test.local`;
  const own = (await req('POST', '/api/signup', { company: 'Rel Co', name: 'Owner',
                 email: mail('owner'), password: 'pw123456' })).body.token;
  ok('owner signs up', !!own);

  section('16 · a crew batch sent twice is filed once');
  const code = (await req('GET', '/api/field-code', undefined, own)).body.code;
  const crew = await req('POST', '/api/field-login', { email: mail('owner'), code, name: 'Mike' });
  const crewTok = crew.body.token;
  ok('crew sign-in tells the phone which company it is', crew.body.accountId != null, crew.body);
  await req('PUT', '/api/state', { projects: [{ id: 'p1', name: 'Job', phases: [{ id: 'a', name: 'A', photos: [] }] }] }, own);
  const batch = { batchId: 'phoneX:1,2', projectId: 'p1', phaseId: 'a',
                  photos: [{ src: img, name: 'one.jpg', gps: '44.97780, -93.26500' }] };
  const first = await req('POST', '/api/field/photos', batch, crewTok);
  ok('the first send is stored', first.status === 200 && !first.body.duplicate, first.body);
  const again = await req('POST', '/api/field/photos', batch, crewTok);
  ok('the resend is recognised', again.status === 200 && again.body.duplicate === true, again.body);
  const pending = (await req('GET', '/api/invite-uploads', undefined, own)).body.uploads;
  ok('and only one batch waits to be filed', pending.length === 1, pending.length);
  ok('with its location kept', pending[0] && pending[0].photos[0].gps === '44.97780, -93.26500', pending[0]);

  section('15 · ordinary crew photos are never turned away by the video allowance');
  const plain = await req('POST', '/api/field/photos', { projectId: 'p1', phaseId: 'a', photos: [{ src: img, name: 'two.jpg' }] }, crewTok);
  ok('a photo batch with no video goes through', plain.status === 200, plain);

  section('18 · company settings from two devices both survive');
  const s0 = await req('GET', '/api/state', undefined, own);
  const base = s0.body.updatedAt;
  await req('PUT', '/api/state', { __merge: true, __base: base, reportTemplates: [{ id: 'tA', name: 'From the office' }] }, own);
  const merged = await req('PUT', '/api/state', { __merge: true, __base: base, reportTemplates: [{ id: 'tB', name: 'From the truck' }] }, own);
  const names = ((merged.body.state || {}).reportTemplates || []).map(t => t.id).sort();
  ok('a stale save is merged, not overwritten', merged.body.merged === true, merged.body);
  ok('both templates are kept', names.join() === 'tA,tB', names);

  section('11 · the storage clean-up keeps everything still needed');
  const put = id => req('POST', '/api/blob', { id, mime: 'image/jpeg', data: Buffer.from('x' + id).toString('base64') }, own);
  for (const id of ['live', 'inTrash', 'inReport', 'inShare', 'inSnapshotOnly', 'orphan']) await put(id);
  // a crew video stored but its batch not yet filed
  await req('POST', '/api/blob', { id: 'crewClip', mime: 'video/mp4', data: Buffer.from('clip').toString('base64') }, own);
  await req('POST', '/api/field/photos', { projectId: 'p1', phaseId: 'a',
    photos: [{ kind: 'video', blobId: 'crewClip', name: 'clip.mp4' }] }, crewTok);
  // a share link that still works
  await req('POST', '/api/reports/share', { projectId: 'p1', reportId: 'r1', title: 'R', html: '<p>x</p>', blobIds: ['inShare'] }, own);
  // the snapshot holds inSnapshotOnly; then the live data moves on without it
  await req('PUT', '/api/state', { projects: [{ id: 'p1', name: 'Job', phases: [{ id: 'a', name: 'A',
    photos: [{ id: 'x', blobId: 'inSnapshotOnly' }] }] }] }, own);
  await req('POST', '/api/snapshots', { reason: 'test' }, own);
  await req('PUT', '/api/state', {
    projects: [{ id: 'p1', name: 'Job', phases: [{ id: 'a', name: 'A', photos: [{ id: 'x', blobId: 'live' }] }],
                 reports: [{ id: 'r2', html: '<img data-blob="inReport">' }] }],
    trash: { photos: [], phases: [], projects: [{ id: 't1', project: { id: 'old', phases: [{ photos: [{ blobId: 'inTrash' }] }] } }] },
  }, own);
  const sweep = await req('POST', '/api/blobs/sweep', {}, own);
  ok('the sweep runs', sweep.status === 200, sweep.body);
  const left = new Set((await req('GET', '/api/blobs', undefined, own)).body.ids);
  ok('a photo in a project is kept', left.has('live'));
  ok('a photo inside a deleted project in the trash is kept', left.has('inTrash'));
  ok('a photo in a saved report is kept', left.has('inReport'));
  ok('a photo in a live share link is kept', left.has('inShare'));
  ok('a crew video waiting to be filed is kept', left.has('crewClip'));
  const snapApi = (await req('GET', '/api/snapshots', undefined, own)).status;
  if (snapApi === 200) ok('a photo only a restore point refers to is kept', left.has('inSnapshotOnly'));
  else console.log('  · restore-point check skipped (no /api/snapshots here)');
  ok('a photo nothing refers to is removed', !left.has('orphan'), [...left]);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
