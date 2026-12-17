// Seats, member logins and what a sub account can reach. The permission checks
// here are the point: a filter that only runs in the browser is not a
// permission, so every one of them is probed with a real token.
const BASE = process.env.BASE || 'http://localhost:3111';
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, path, body, token) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let out = null;
  try { out = await r.json(); } catch (e) {}
  return { status: r.status, body: out };
}

(async () => {
  const stamp = Date.now();
  const mail = n => `seat${n}.${stamp}@test.local`;

  section('an account starts with one seat in use — the owner');
  const signup = await req('POST', '/api/signup', { company: 'Seat Co', name: 'Rudy',
                             email: mail('owner'), password: 'pw123456' });
  ok('signup 200', signup.status === 200, signup);
  const own = signup.body.token;

  let b = (await req('GET', '/api/billing', undefined, own)).body;
  ok('one is used, by the owner', b.seats.used === 1, b.seats);
  ok('and it costs the base price, with nothing on the seat line',
     b.seats.base === 29 && b.seats.seatsUSD === 0 && b.seats.total === 29, b.seats);
  ok('there is no allowance to have left over — every person is billed',
     b.seats.included === undefined && b.seats.left === undefined, b.seats);
  ok('and it is one count — office and field crew all have their own sign-in',
     b.seats.field === undefined && b.seats.office === undefined, b.seats);
  ok('and the owner is told they are the owner', b.youAre === 'owner', b.youAre);

  let team = (await req('GET', '/api/members', undefined, own)).body;
  ok('the team list starts empty', team.members.length === 0, team.members);
  ok('and names the owner', team.owner.email === mail('owner'), team.owner);

  section('inviting someone takes a seat');
  const inv = await req('POST', '/api/members', { email: mail('pm'), name: 'Dana' }, own);
  ok('invite 200', inv.status === 200, inv);
  ok('it comes back pending, with no password yet', inv.body.member.pending === true, inv.body.member);
  ok('a link to pass on', /\/join\/[A-Za-z0-9_-]{20,}/.test(inv.body.joinUrl || ''), inv.body.joinUrl);
  ok('the seat count moved, and so did the bill',
     inv.body.seats.used === 2 && inv.body.seats.total === 44, inv.body.seats);
  ok('the same address twice is refused',
     (await req('POST', '/api/members', { email: mail('pm') }, own)).status === 409);
  ok('the owner\'s own address is refused',
     (await req('POST', '/api/members', { email: mail('owner') }, own)).status === 409);
  ok('a bad address is refused',
     (await req('POST', '/api/members', { email: 'not-an-email' }, own)).status === 400);

  section('accepting the invitation');
  const token = inv.body.joinUrl.split('/join/')[1];
  const look = await req('GET', '/api/join/' + token);
  ok('the link says which company it is for', look.body.company === 'Seat Co', look.body);
  ok('and which address it is for', look.body.email === mail('pm'), look.body);
  ok('a short password is refused',
     (await req('POST', '/api/join/' + token, { password: 'abc' })).status === 400);
  const joined = await req('POST', '/api/join/' + token, { password: 'pw123456', name: 'Dana Parker' });
  ok('joining 200', joined.status === 200, joined);
  const memberTok = joined.body.token;
  ok('it hands back a session', !!memberTok);
  ok('the member is in the owner\'s company', joined.body.user.company === 'Seat Co', joined.body.user);
  ok('and is marked as a member, not the owner', joined.body.user.seat === 'member', joined.body.user);
  ok('the link cannot be used twice',
     (await req('POST', '/api/join/' + token, { password: 'pw123456' })).status === 404);

  section('the member can sign in on their own address');
  const relog = await req('POST', '/api/login', { email: mail('pm'), password: 'pw123456' });
  ok('login 200', relog.status === 200, relog);
  ok('and lands in the same company', relog.body.user.company === 'Seat Co', relog.body.user);
  ok('a wrong password is refused',
     (await req('POST', '/api/login', { email: mail('pm'), password: 'nope12345' })).status === 401);

  section('what a member may and may not do');
  const st = await req('GET', '/api/state', undefined, memberTok);
  ok('they read the account\'s work', st.status === 200, st.status);
  ok('and can write to it',
     (await req('PUT', '/api/state', { projects: [{ id: 'p1', name: 'Job', phases: [] }] }, memberTok)).status === 200);
  ok('they cannot see the team list', (await req('GET', '/api/members', undefined, memberTok)).status === 403);
  ok('they cannot invite anyone',
     (await req('POST', '/api/members', { email: mail('x') }, memberTok)).status === 403);
  ok('they cannot touch billing at all',
     (await req('PUT', '/api/billing', { plan: 'solo' }, memberTok)).status === 403);
  ok('and the dead seats endpoint still turns them away before it explains itself',
     (await req('POST', '/api/billing/seats', { extra: 5 }, memberTok)).status === 403);
  ok('they cannot cancel the subscription',
     (await req('POST', '/api/billing/cancel', {}, memberTok)).status === 403);
  const mb = await req('GET', '/api/billing', undefined, memberTok);
  ok('they can see the plan they are on', mb.status === 200 && mb.body.plan === 'crew', mb.body && mb.body.plan);
  ok('and are told they are not the owner', mb.body.youAre === 'member', mb.body.youAre);
  ok('their password change touches their own login, not the owner\'s',
     (await req('POST', '/api/change-password', { currentPassword: 'pw123456', newPassword: 'pw654321' }, memberTok)).status === 200);
  ok('...the owner\'s password still works',
     (await req('POST', '/api/login', { email: mail('owner'), password: 'pw123456' })).status === 200);
  ok('...and the member\'s new one does too',
     (await req('POST', '/api/login', { email: mail('pm'), password: 'pw654321' })).status === 200);

  section('field crew join the team like anyone else');
  const addPerson = async (key, name) => req('POST', '/api/members', { email: mail(key), name }, own);
  ok('a field hand is added', (await addPerson('mike', 'Mike Torres')).status === 200);
  let seat = (await req('GET', '/api/billing', undefined, own)).body.seats;
  ok('and takes a seat', seat.used === 3, seat);
  ok('a second one is a second seat', (await addPerson('jo', 'Jo Blake')).status === 200);
  seat = (await req('GET', '/api/billing', undefined, own)).body.seats;
  ok('...and counts', seat.used === 4, seat);

  section('there is no number to run out of');
  for (const n of ['b', 'c', 'd', 'e', 'f', 'g']) {
    ok(`seat for ${n}`, (await req('POST', '/api/members', { email: mail(n) }, own)).status === 200);
  }
  seat = (await req('GET', '/api/billing', undefined, own)).body.seats;
  ok('ten people', seat.used === 10, seat);
  ok('and the tenth was still $15 — the bracket runs to ten', seat.total === 164, seat);
  const full = await req('POST', '/api/members', { email: mail('h') }, own);
  ok('the eleventh office person goes in like the rest', full.status === 200, full.status);
  ok('nothing is said about seats, because there is nothing to say',
     full.body.needsSeat === undefined, full.body);
  seat = full.body.seats;
  ok('and the eleventh is priced at the next bracket down', seat.used === 11 && seat.total === 176, seat);
  ok('the app is told what the next one costs, not whether it fits', seat.nextSeat === 12, seat);

  section('the old crew-code sign-in is gone');
  ok('crew-code sign-in is not offered any more',
     (await req('POST', '/api/field-login', { email: mail('owner'), code: 'ABCDEF', name: 'Sam' })).status === 404);
  ok('nor is the crew code', (await req('GET', '/api/field-code', undefined, own)).status === 404);
  seat = (await req('GET', '/api/billing', undefined, own)).body.seats;
  ok('the count did not move', seat.used === 11, seat);
  ok('nothing about uploading changed',
     (await req('GET', '/api/billing', undefined, own)).body.uploads.ok === true);

  section('taking someone off takes them off the bill');
  const mike = (await req('GET', '/api/members', undefined, own)).body.members.find(m => m.email === mail('mike'));
  const was = (await req('GET', '/api/billing', undefined, own)).body.seats.total;
  const rm = await req('DELETE', `/api/members/${mike && mike.id}`, undefined, own);
  ok('removing 200', rm.status === 200, rm);
  ok('and the bill came down by one person at this bracket',
     rm.body.seats.used === 10 && rm.body.seats.total === was - 12,
     { was, now: rm.body.seats.total });

  section('seats are not a thing to buy any more');
  const buy = await req('POST', '/api/billing/seats', { extra: 2 }, own);
  ok('the old endpoint refuses', buy.status === 409, buy.status);
  ok('and says why in words the app can show',
     /no longer bought separately/i.test(buy.body.error || ''), buy.body);
  ok('while handing back the live numbers so the app can redraw',
     buy.body.seats && buy.body.seats.used === 10, buy.body.seats);
  ok('and the next office person goes in regardless',
     (await req('POST', '/api/members', { email: mail('i') }, own)).status === 200);

  section('there is no plan to choose either');
  const pick = await req('PUT', '/api/billing', { plan: 'solo' }, own);
  ok('naming one is refused', pick.status === 409, pick.status);
  ok('and the refusal explains that the tier follows the headcount',
     /whichever one is cheapest/i.test(pick.body.error || ''), pick.body);
  ok('naming the tier it is actually on is a no-op, not an error',
     (await req('PUT', '/api/billing', { plan: 'company' }, own)).status === 200);

  section('removing someone frees the seat');
  const list = (await req('GET', '/api/members', undefined, own)).body;
  const dana = list.members.find(m => m.email === mail('pm'));
  const liveSeats = (await req('GET', '/api/billing', undefined, own)).body.seats;
  ok('the team list shows every seat but the owner\'s',
     list.members.length === liveSeats.used - 1,
     { listed: list.members.length, used: liveSeats.used });
  ok('with the one who accepted no longer pending', dana && dana.pending === false, dana);
  const beforeOff = (await req('GET', '/api/billing', undefined, own)).body.seats.used;
  const off = await req('PATCH', `/api/members/${dana.id}`, { disabled: true }, own);
  ok('switching someone off 200', off.status === 200, off);
  ok('gives the seat back', off.body.seats.used === beforeOff - 1, off.body.seats);
  ok('and their session stops working',
     (await req('GET', '/api/state', undefined, memberTok)).status === 401);
  const wasListed = (await req('GET', '/api/members', undefined, own)).body.members.length;
  const del = await req('DELETE', `/api/members/${dana.id}`, undefined, own);
  ok('deleting 200', del.status === 200, del);
  ok('the list is shorter',
     (await req('GET', '/api/members', undefined, own)).body.members.length === wasListed - 1);

  section('sub accounts come in at a headcount, not at a plan');
  const subTry = await req('POST', '/api/members', { email: mail('sub'), role: 'sub' }, own);
  ok('refused at this size', subTry.status === 409, subTry.status);
  ok('and names the headcount it needs, since there is no plan to point at',
     subTry.body.needsPeople === 26 && subTry.body.needsPlan === undefined, subTry.body);
  ok('while still naming the thing they can use today',
     /upload link/i.test(subTry.body.error || ''), subTry.body.error);

  // Grow the crew past the threshold the way it really happens now: people added to the team.
  let grown = (await req('GET', '/api/billing', undefined, own)).body.seats.used;
  for (let i = grown; i < 26; i++) {
    const r = await addPerson('hand' + i, 'Hand ' + i);
    if (r.status !== 200) ok('hand ' + i + ' is added', false, r.body);
  }
  b = (await req('GET', '/api/billing', undefined, own)).body;
  ok('twenty-six people on the account', b.seats.used === 26, b.seats);
  ok('which is the top band', b.seats.band === 'enterprise', b.seats);
  ok('it has no cap — the band is a label, not a limit',
     b.seats.unlimited === undefined && b.seats.nextSeat === 9, b.seats);
  ok('and sub accounts are open', b.seats.subAccounts === true, b.seats);

  await req('PUT', '/api/state', { projects: [
    { id: 'p1', name: 'Tower A', phases: [{ id: 'ph1', name: 'Steel', photos: [{ id: 'x1', src: '' }] }] },
    { id: 'p2', name: 'Tower B', phases: [{ id: 'ph2', name: 'Fit out', photos: [{ id: 'x2', src: '' }] }] },
  ], globalContacts: [{ name: 'Secret Client' }], reportTemplates: [{ id: 't1' }],
     trash: { photos: [{ id: 'gone' }], projects: [], phases: [] } }, own);

  const beforeSub = (await req('GET', '/api/billing', undefined, own)).body.seats.used;
  const sub = await req('POST', '/api/members', { email: mail('sub'), role: 'sub', projects: ['p1'] }, own);
  ok('a sub account goes in at this size', sub.status === 200, sub);
  ok('and does not take a seat',
     (await req('GET', '/api/billing', undefined, own)).body.seats.used === beforeSub, beforeSub);
  const subTok = (await req('POST', '/api/join/' + sub.body.joinUrl.split('/join/')[1],
                            { password: 'pw123456' })).body.token;
  ok('the sub can sign in', !!subTok);

  section('what the sub account can actually reach');
  const subState = await req('GET', '/api/state', undefined, subTok);
  ok('they get a state', subState.status === 200, subState.status);
  const got = subState.body.data || {};
  ok('only the project they were given', (got.projects || []).map(p => p.id).join() === 'p1',
     (got.projects || []).map(p => p.id));
  ok('the other job is not in the payload at all',
     !JSON.stringify(got).includes('Tower B'), JSON.stringify(got).slice(0, 200));
  ok('nor the contact book', (got.globalContacts || []).length === 0, got.globalContacts);
  ok('nor the deleted items', (got.trash.photos || []).length === 0, got.trash);
  ok('nor the report templates', (got.reportTemplates || []).length === 0, got.reportTemplates);
  ok('they cannot write to the account',
     (await req('PUT', '/api/state', { projects: [] }, subTok)).status === 403);
  ok('they cannot upload a photo',
     (await req('POST', '/api/blob', { id: 'nope', data: 'AAAA', mime: 'image/jpeg' }, subTok)).status === 403);
  ok('they cannot send a report for approval',
     (await req('POST', '/api/reports/share', { projectId: 'p1', reportId: 'r', html: '<p>x</p>' }, subTok)).status === 403);
  ok('they cannot invite a sub of their own',
     (await req('POST', '/api/members', { email: mail('z') }, subTok)).status === 403);
  ok('they cannot see billing',
     (await req('PUT', '/api/billing', { plan: 'solo' }, subTok)).status === 403);
  ok('and the owner\'s own state is untouched by all this',
     ((await req('GET', '/api/state', undefined, own)).body.data.projects || []).length === 2);

  section('one account cannot reach another');
  const other = await req('POST', '/api/signup', { company: 'Other Co', name: 'Sam',
                            email: mail('other'), password: 'pw123456' });
  const otherTok = other.body.token;
  const theirList = (await req('GET', '/api/members', undefined, otherTok)).body;
  ok('a fresh account sees its own empty team', theirList.members.length === 0, theirList.members);
  ok('and cannot delete someone else\'s member',
     (await req('DELETE', `/api/members/${sub.body.member.id}`, undefined, otherTok)).status === 404);
  ok('nor rename them',
     (await req('PATCH', `/api/members/${sub.body.member.id}`, { name: 'Hacked' }, otherTok)).status === 404);
  ok('the member is untouched',
     (await req('GET', '/api/members', undefined, own)).body.members.find(m => m.id === sub.body.member.id).name !== 'Hacked');

  section('signed out means signed out');
  ok('no token, no team list', (await req('GET', '/api/members', undefined)).status === 401);
  ok('no token, no seats', (await req('POST', '/api/billing/seats', { extra: 1 })).status === 401);
  ok('a made-up join token is refused', (await req('GET', '/api/join/madeup')).status === 404);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
