'use strict';
// API-level customer journey; no browser, payment provider or cloud storage.
const assert = require('node:assert/strict');
const base = process.env.BASE;
if (!base || !['127.0.0.1', 'localhost'].includes(new URL(base).hostname)) {
  throw new Error('journeycheck requires an explicit local BASE');
}
let passed = 0;
async function request(method, route, body, token) {
  const response = await fetch(base + route, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
  return { status: response.status, body: await response.json() };
}
function check(name, condition) { assert.ok(condition, name); passed++; console.log('  ✓ ' + name); }
(async () => {
  const email = `journey.${Date.now()}@test.local`, password = 'journey-test-password';
  const signup = await request('POST', '/api/signup', { company: 'Journey', name: 'Owner', email, password });
  check('new owner signs up', signup.status === 200 && !!signup.body.token);
  const token = signup.body.token;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const upload = await request('POST', '/api/blob', { id: 'journey-photo', mime: 'image/png', data: png.toString('base64') }, token);
  check('photo stored on local backend', upload.status === 200 && upload.body.stored === 'disk');
  const save = await request('PUT', '/api/state', { projects: [{ id: 'journey-job', name: 'Job site', phases: [
    { id: 'journey-phase', name: 'Foundation', photos: [{ id: 'journey-meta', blobId: 'journey-photo', name: 'site.png' }] },
  ] }] }, token);
  check('job and photo metadata saved', save.status === 200);
  check('owner signs out', (await request('POST', '/api/logout', {}, token)).status === 200);
  check('old session rejected', (await request('GET', '/api/state', undefined, token)).status === 401);
  const login = await request('POST', '/api/login', { email, password });
  check('owner signs back in', login.status === 200 && !!login.body.token);
  const next = login.body.token;
  const state = await request('GET', '/api/state', undefined, next);
  check('saved job and photo survive sign-in', state.status === 200 && state.body.data.projects[0].phases[0].photos[0].blobId === 'journey-photo');
  const photo = await fetch(base + '/api/blob/journey-photo', { headers: { Authorization: 'Bearer ' + next } });
  check('photo bytes survive sign-in', photo.status === 200 && Buffer.from(await photo.arrayBuffer()).equals(png));
  check('deletion requires correct password', (await request('POST', '/api/account/delete', { password: 'wrong' }, next)).status === 401);
  check('owner deletes account', (await request('POST', '/api/account/delete', { password }, next)).body.deleted === 'account');
  check('deletion ends active session', (await request('GET', '/api/state', undefined, next)).status === 401);
  check('deleted owner cannot sign in', (await request('POST', '/api/login', { email, password })).status === 401);
  console.log(`${passed}/${passed} passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
