// fieldcheck.js — the crew API: scoped sessions, what a field token can and
// cannot reach, and photos landing in the office queue.
const BASE = process.env.BASE || 'http://localhost:3411';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 220) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, path, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

// A 1x1 jpeg, enough to be a real data: URL
const PIX = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

(async () => {
  console.log('\n=== Field crew API ===');
  const email = 'field' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  ok('office account created', su.status === 200 && su.body.token, su.body);
  const office = su.body.token;

  // Give the account a project with phases, the way the app would
  const state = {
    projects: [
      { id: 'p1', name: '47 Elmwood Ave Renovation', client: 'Parker Family',
        address: '47 Elmwood Ave, Minneapolis, MN 55401', siteId: 'BLD-2024-001', status: 'active',
        phases: [ { id: 'p1a', name: 'Site Preparation', status: 'complete', photos: [] },
                  { id: 'p1b', name: 'Foundation', status: 'active', photos: [] } ] },
      { id: 'p2', name: 'Summit Tower Fit-Out', client: 'Summit Development',
        address: '900 Marquette Ave, Minneapolis, MN', status: 'planned',
        phases: [ { id: 'p2a', name: 'Demo', status: '', photos: [] } ] },
      { id: 'p3', name: 'Cancelled Job', client: 'X', address: '', status: 'cancelled', phases: [] },
    ],
  };
  const put = await req('PUT', '/api/state', state, office);
  ok('state saved', put.status === 200, put.status);

  section('the access code');
  const fc = await req('GET', '/api/field-code', undefined, office);
  ok('code issued', fc.status === 200 && /^[A-Z0-9]{6}$/.test(fc.body.code || ''), fc.body);
  ok('no ambiguous characters in the code', !/[OI01]/.test(fc.body.code), fc.body.code);
  ok('device list starts empty', Array.isArray(fc.body.devices) && fc.body.devices.length === 0, fc.body.devices);
  const code = fc.body.code;

  const fc2 = await req('GET', '/api/field-code', undefined, office);
  ok('code is stable across reads', fc2.body.code === code, [code, fc2.body.code]);

  section('crew sign-in');
  const bad = await req('POST', '/api/field-login', { email, code: 'ZZZZZZ', name: 'Dave' });
  ok('wrong code refused', bad.status === 401, bad);
  const noName = await req('POST', '/api/field-login', { email, code, name: '' });
  ok('name is required so photos are credited', noName.status === 400, noName);
  const noSuch = await req('POST', '/api/field-login', { email: 'nobody@nowhere.test', code, name: 'Dave' });
  ok('unknown company email refused', noSuch.status === 401, noSuch);
  ok('same message for unknown email and wrong code', noSuch.body.error === bad.body.error, [noSuch.body.error, bad.body.error]);

  const fl = await req('POST', '/api/field-login', { email, code: code.toLowerCase(), name: 'Dave Kowalski' });
  ok('sign-in works, code is case-insensitive', fl.status === 200 && fl.body.token, fl.body);
  ok('company name returned', fl.body.company === 'Kim Construction', fl.body);
  const field = fl.body.token;

  section('a field token is fenced in');
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/billing'], ['GET', '/api/usage'],
                        ['GET', '/api/blobs'], ['GET', '/api/invite-uploads'], ['GET', '/api/field-code'],
                        ['GET', '/api/admin/accounts']]) {
    const r = await req(m, p, undefined, field);
    ok(`${p} refused (403)`, r.status === 403, r.status);
  }
  const putState = await req('PUT', '/api/state', { projects: [] }, field);
  ok('cannot overwrite company state', putState.status === 403, putState.status);

  section('bootstrap: jobs, addresses, phases');
  const bs = await req('GET', '/api/field/bootstrap', undefined, field);
  ok('bootstrap 200', bs.status === 200, bs.status);
  ok('company shown', bs.body.company === 'Kim Construction', bs.body.company);
  ok('crew name remembered', bs.body.name === 'Dave Kowalski', bs.body.name);
  ok('cancelled jobs left out', bs.body.projects.length === 2, bs.body.projects.map(p => p.id));
  ok('current job sorted first', bs.body.projects[0].id === 'p1', bs.body.projects.map(p => p.id));
  const p1 = bs.body.projects[0];
  ok('address included', /47 Elmwood Ave, Minneapolis/.test(p1.address), p1.address);
  ok('client included', p1.client === 'Parker Family', p1.client);
  ok('site id included', p1.siteId === 'BLD-2024-001', p1.siteId);
  ok('phases included in order', p1.phases.map(x => x.name).join('|') === 'Site Preparation|Foundation', p1.phases);
  ok('phase photo counts included', p1.phases[0].photos === 0, p1.phases[0]);
  ok('no photo payloads sent to the phone', !JSON.stringify(bs.body).includes('data:image'), 'payload contains image data');
  ok('uploads state reported', bs.body.uploads && bs.body.uploads.ok === true, bs.body.uploads);

  section('sending photos');
  const send = await req('POST', '/api/field/photos', {
    projectId: 'p1', phaseId: 'p1b',
    photos: [{ src: PIX, name: 'foundation_01.jpg', date: 'Sep 17, 2026', size: '1.2 KB', bytes: 1200, gps: '44.9778, -93.2650' },
             { src: PIX, name: 'foundation_02.jpg', date: 'Sep 17, 2026', size: '1.2 KB', bytes: 1200 }],
  }, field);
  ok('photos accepted', send.status === 200 && send.body.received === 2, send.body);

  const junk = await req('POST', '/api/field/photos', { projectId: 'p1', phaseId: 'p1b', photos: [{ src: 'javascript:alert(1)' }] }, field);
  ok('non-image payloads rejected', junk.status === 400, junk);
  const noProj = await req('POST', '/api/field/photos', { photos: [{ src: PIX }] }, field);
  ok('project is required', noProj.status === 400, noProj);

  section('the office picks them up');
  const q = await req('GET', '/api/invite-uploads', undefined, office);
  ok('upload queued for the office app', q.status === 200 && q.body.uploads.length === 1, q.body);
  const u = q.body.uploads[0];
  ok('routed to the right project', u.projectId === 'p1', u);
  ok('routed to the right phase', u.phaseId === 'p1b', u);
  ok('credited to the crew member', u.uploader === 'Dave Kowalski', u);
  ok('both photos present', u.photos.length === 2, u.photos.length);
  ok('gps carried through', u.photos[0].gps === '44.9778, -93.2650', u.photos[0]);

  const ack = await req('POST', '/api/invite-uploads/ack', { ids: [u.id] }, office);
  ok('office can ack', ack.status === 200, ack.body);
  const q2 = await req('GET', '/api/invite-uploads', undefined, office);
  ok('queue drains after ack', q2.body.uploads.length === 0, q2.body);

  section('the placeholder never becomes a public upload link');
  const inv = await req('GET', '/api/invites', undefined, office);
  ok('placeholder hidden from the invite list', inv.body.invites.length === 0, inv.body.invites);
  const pub = await fetch(BASE + '/api/invite/field-crew:1');
  ok('placeholder token is not usable as a link', pub.status === 404, pub.status);

  section('the office can see and cut off phones');
  const fc3 = await req('GET', '/api/field-code', undefined, office);
  ok('phone appears in the device list', fc3.body.devices.length === 1, fc3.body.devices);
  ok('device is named', fc3.body.devices[0].name === 'Dave Kowalski', fc3.body.devices[0]);
  ok('photo count tracked', fc3.body.devices[0].photos_sent === 2, fc3.body.devices[0]);

  const rot = await req('POST', '/api/field-code/rotate', undefined, office);
  ok('rotate 200', rot.status === 200, rot.body);
  ok('new code differs', rot.body.code !== code, [code, rot.body.code]);
  ok('one phone signed out', rot.body.signedOut === 1, rot.body);

  const after = await req('GET', '/api/field/bootstrap', undefined, field);
  ok('the old field token is dead', after.status === 401, after.status);
  const oldCode = await req('POST', '/api/field-login', { email, code, name: 'Dave Kowalski' });
  ok('the old code no longer works', oldCode.status === 401, oldCode.status);
  const newCode = await req('POST', '/api/field-login', { email, code: rot.body.code, name: 'Dave Kowalski' });
  ok('the new code works', newCode.status === 200, newCode.status);

  section('the crew page is served');
  const pageRes = await fetch(BASE + '/field');
  const html = await pageRes.text();
  ok('/field returns a page', pageRes.status === 200 && /<html/i.test(html), pageRes.status);
  ok('page is the crew app', /BuildLogger Field|Field Crew|field-login/i.test(html), html.slice(0, 120));

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
