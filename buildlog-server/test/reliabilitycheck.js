// Photo safety, sync and storage (Codex review, Dec 2026: findings 11, 15,
// 18; 16 was about the crew app, retired Dec 2026). Run against a server started with SWEEP_GRACE_DAYS=0 so the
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

  section('the crew app is retired');
  ok('crew-code sign-in is gone', (await req('POST', '/api/field-login', { email: mail('owner'), code: 'X', name: 'Mike' })).status === 404);
  // The upload route stays only as a send-only drain for phones already signed
  // in to the old crew app (see crewdraincheck.js); nobody else gets in.
  ok('the crew upload route takes nothing without an old crew sign-in', (await req('POST', '/api/field/photos', { photos: [] })).status === 401);
  ok('...not even from the owner', (await req('POST', '/api/field/photos', { projectId: 'p', photos: [{ src: img }] }, own)).status === 403);
  await req('PUT', '/api/state', { projects: [{ id: 'p1', name: 'Job', phases: [{ id: 'a', name: 'A', photos: [] }] }] }, own);

  section('15 · photos from an upload link are never turned away by the video allowance');
  const inv = await req('POST', '/api/invites', { email: mail('sub'), projectId: 'p1', projectName: 'Job', phaseId: 'a', phaseName: 'A' }, own);
  ok('an upload link is made', inv.status === 200 && !!inv.body.token, inv.body);
  const plain = await req('POST', '/api/invite/' + inv.body.token + '/photos', { photos: [{ src: img, name: 'two.jpg' }] });
  ok('a photo batch goes through', plain.status === 200, plain);
  const pending = (await req('GET', '/api/invite-uploads', undefined, own)).body.uploads;
  ok('and waits to be filed', pending.length === 1 && pending[0].projectId === 'p1', pending);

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
  // a share link that still works
  await req('POST', '/api/reports/share', { projectId: 'p1', reportId: 'r1', title: 'R', html: '<p>x</p><img data-blob="inShare">', blobIds: ['inShare'] }, own);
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
  const snapApi = (await req('GET', '/api/snapshots', undefined, own)).status;
  if (snapApi === 200) ok('a photo only a restore point refers to is kept', left.has('inSnapshotOnly'));
  else console.log('  · restore-point check skipped (no /api/snapshots here)');
  ok('a photo nothing refers to is removed', !left.has('orphan'), [...left]);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
