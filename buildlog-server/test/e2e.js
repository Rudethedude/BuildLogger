// e2e.js — the whole loop, in two real browsers at once:
// the office app hands out a code, a crew phone signs in with it, shoots a
// photo, and the office app picks that photo up on its own.
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.env.BASE || 'http://localhost:3413';
const SHOTS = process.env.SHOTS || '/home/claude/shots/e2e';
const JPEG = process.env.FIELD_TEST_JPEG || '/tmp/claude-0/site-shot.jpg';
fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(x).slice(0, 260) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

(async () => {
  const browser = await chromium.launch();
  const email = 'e2e' + Date.now() + '@test.local';

  // ══ The office, on a desktop ══
  const office = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const desk = await office.newPage();
  const deskErrors = [];
  desk.on('pageerror', e => deskErrors.push(e.message));
  await desk.goto(BASE + '/');
  await desk.waitForTimeout(1500);

  section('office signs up');
  await desk.evaluate(async (em) => {
    const r = await fetch('/api/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company: 'Kim Construction', name: 'Rudy', email: em, password: 'pw123456' }),
    });
    const j = await r.json();
    setAuthToken(j.token);
    await serverEnterApp(j.user);
  }, email);
  await desk.waitForTimeout(1200);
  ok('office app is in', await desk.evaluate(() => !!authToken));

  // The demo projects the app ships with are the jobs the crew will see.
  // serverEnterApp already scheduled the push; it runs on a 2s timer.
  await desk.evaluate(() => { saveState(); scheduleServerSave(); });
  await desk.waitForFunction(async () => {
    const r = await fetch('/api/state', { headers: { Authorization: 'Bearer ' + authToken } });
    const j = await r.json();
    return !!(j.data && (j.data.projects || []).length);
  }, null, { timeout: 20000 });
  const projCount = await desk.evaluate(() => projects.length);
  ok('office has projects to push', projCount > 0, projCount);

  section('the header reads correctly after a server login');
  const pill = (await desk.textContent('#userPill')).replace(/\s+/g, ' ').trim();
  ok('user pill shows a real role, not undefined', !/undefined/i.test(pill), pill);
  ok('role chip is labelled', /General/.test(pill), pill);
  ok('role chip keeps its styling class', await desk.isVisible('.user-role-tag.role-owner'), pill);
  ok('server owner can upload photos',
     await desk.evaluate(() => canUpload(projects[0].phases[0])));

  section('office opens the Field Crew panel');
  await desk.evaluate(() => openFieldModal());
  await desk.waitForTimeout(1200);
  ok('panel opened', await desk.isVisible('#fieldModal'));
  const code = (await desk.textContent('#fieldCodeVal')).trim();
  ok('a real code is shown', /^[A-Z0-9]{6}$/.test(code), code);
  const url = (await desk.textContent('#fieldUrl')).trim();
  ok('sign-in address shown', /\/field$/.test(url), url);
  ok('no phones yet', /No crew phones/.test(await desk.textContent('#fieldDevices')));
  await desk.screenshot({ path: `${SHOTS}/office-field-panel.png` });

  // ══ The crew, on a phone ══
  section('crew phone signs in with that code');
  const crew = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  });
  const phone = await crew.newPage();
  const phoneErrors = [];
  phone.on('pageerror', e => phoneErrors.push(e.message));
  await phone.goto(BASE + '/field');
  await phone.waitForTimeout(600);
  await phone.fill('#email', email);
  await phone.fill('#code', code);
  await phone.fill('#name', 'Dave Kowalski');
  await phone.click('#loginBtn');
  await phone.waitForSelector('#scJobs.on', { timeout: 10000 });
  ok('crew is in', await phone.isVisible('#scJobs'));

  // The office pushes its state on a short debounce, so under load the crew
  // can sign in a moment before it lands. Wait for the jobs rather than
  // assume the push has already happened.
  for (let i = 0; i < 20; i++) {
    if ((await phone.$$('#jobsList .row')).length) break;
    await phone.waitForTimeout(500);
    await phone.evaluate(() => { try { boot(); } catch (e) { location.reload(); } });
  }
  const jobs = await phone.$$('#jobsList .row');
  ok('crew sees the office jobs', jobs.length > 0, jobs.length);
  const jobsTxt = await phone.textContent('#jobsList');
  ok('job names match the office', jobsTxt.includes(await desk.evaluate(() => projects[0].name)),
     jobsTxt.slice(0, 140));
  ok('addresses are on the phone', /,/.test(jobsTxt), jobsTxt.slice(0, 140));

  section('crew shoots a photo on a phase');
  await phone.click('#jobsList .row:first-child');
  await phone.waitForSelector('#scJob.on');
  const phases = await phone.$$('#phaseList .row');
  ok('phases listed on the phone', phases.length > 0, phases.length);
  const phaseName = (await phone.textContent('#phaseList .row:first-child .row-name')).trim();

  await phone.click('#phaseList .row:first-child');
  await phone.waitForSelector('#scPhase.on');
  await phone.setInputFiles('#filePick', [JPEG]);
  await phone.waitForFunction(() => document.querySelectorAll('#tray .tray-cell').length === 1,
                              null, { timeout: 20000 });
  await phone.click('#btnSend');
  await phone.waitForFunction(
    () => document.getElementById('stripText').textContent.includes('All photos sent'),
    null, { timeout: 20000 });
  ok('phone reports the photo sent', true);
  await phone.screenshot({ path: `${SHOTS}/crew-sent.png` });

  section('the office picks it up on its own');
  // No reload, no button: the office app polls for these already.
  const landed = await desk.waitForFunction((phName) => {
    const p = projects[0];
    const ph = (p.phases || []).find(x => x.name === phName) || p.phases[0];
    return (ph.photos || []).some(ph2 => ph2.uploadedBy === 'Dave Kowalski');
  }, phaseName, { timeout: 45000 }).then(() => true).catch(() => false);
  ok('crew photo appears in the office project', landed);

  if (landed) {
    const info = await desk.evaluate((phName) => {
      const p = projects[0];
      const ph = (p.phases || []).find(x => x.name === phName) || p.phases[0];
      const shot = (ph.photos || []).find(x => x.uploadedBy === 'Dave Kowalski');
      return { name: shot.name, by: shot.uploadedBy, date: shot.date, phase: ph.name, project: p.name };
    }, phaseName);
    ok('credited to the crew member', info.by === 'Dave Kowalski', info);
    ok('landed on the phase the crew chose', info.phase === phaseName, info);
    ok('carries a date', !!info.date, info);
  }

  section('the office now sees the phone');
  await desk.evaluate(() => loadFieldCode());
  await desk.waitForTimeout(1200);
  const devTxt = await desk.textContent('#fieldDevices');
  ok('phone listed by name', /Dave Kowalski/.test(devTxt), devTxt.slice(0, 160));
  ok('photo count shown', /1 photo\b/.test(devTxt), devTxt.slice(0, 160));

  section('changing the code cuts the phone off');
  // Destructive actions confirm in-app now, not through window.confirm, which
  // packaged WebViews swallow. Kick it off without awaiting — it blocks on the
  // dialog — then answer the dialog.
  desk.on('dialog', d => d.accept());          // must never fire; kept as a tripwire
  desk.evaluate(() => { rotateFieldCode(); }).catch(() => {});
  await desk.waitForSelector('#blConfirmModal.open', { timeout: 5000 });
  await desk.click('#blConfirmOk');
  await desk.waitForTimeout(1500);
  const newCode = (await desk.textContent('#fieldCodeVal')).trim();
  ok('a new code is shown', /^[A-Z0-9]{6}$/.test(newCode) && newCode !== code, [code, newCode]);

  await phone.reload();
  await phone.waitForSelector('#scLogin.on', { timeout: 15000 });
  ok('crew phone is back at sign-in', await phone.isVisible('#scLogin'));
  ok('phone is told why', /access code/i.test(await phone.textContent('#loginErr')),
     await phone.textContent('#loginErr'));

  ok('no office script errors', deskErrors.length === 0, deskErrors.join(' | '));
  ok('no phone script errors', phoneErrors.length === 0, phoneErrors.join(' | '));

  await browser.close();
  console.log(`\n${pass}/${pass + fail} passed`);
  console.log('screenshots → ' + SHOTS);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
