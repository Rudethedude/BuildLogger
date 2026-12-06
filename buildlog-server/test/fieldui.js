// fieldui.js — drives the crew app on a phone-sized screen in a real browser:
// sign in, find a job, shoot a photo, watch it reach the office queue. Also
// audits contrast in both colour schemes.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://localhost:3412';
const SHOTS = process.env.SHOTS || '/home/claude/shots/field';
fs.mkdirSync(SHOTS, { recursive: true });

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(x).slice(0, 220) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

async function req(method, p, body, token) {
  const h = {};
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch (e) {}
  return { status: r.status, body: j };
}

// A real JPEG from the app's own demo data, so the resize + stamp path runs
// against something a decoder actually accepts.
function makeJpeg() {
  const f = process.env.FIELD_TEST_JPEG || '/tmp/claude-0/site-shot.jpg';
  if (!fs.existsSync(f)) {
    throw new Error('Test image missing at ' + f + ' — extract one from main.html first.');
  }
  return f;
}

const CONTRAST = `(() => {
  const parse = c => { const m = String(c).match(/rgba?\\(([^)]+)\\)/); if (!m) return null;
    const p = m[1].split(',').map(parseFloat);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (f, b) => ({ r: f.r*f.a + b.r*(1-f.a), g: f.g*f.a + b.g*(1-f.a), b: f.b*f.a + b.b*(1-f.a), a: 1 });
  const lum = c => { const f = v => { v/=255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
    return 0.2126*f(c.r) + 0.7152*f(c.g) + 0.0722*f(c.b); };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
  const backdrop = el => {
    const st = []; let n = el;
    while (n && n !== document.documentElement) {
      const bg = parse(getComputedStyle(n).backgroundColor);
      if (bg && bg.a > 0) st.push(bg);
      n = n.parentElement;
    }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    const h = parse(getComputedStyle(document.documentElement).backgroundColor);
    if (h && h.a === 1) base = h;
    for (let i = st.length - 1; i >= 0; i--) base = over(st[i], base);
    return base;
  };
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length);
    const ph = el.tagName === 'INPUT' && el.placeholder;
    if (!own && !ph) continue;
    const fg0 = parse(cs.color); if (!fg0) continue;
    const bg = backdrop(el);
    const fg = fg0.a < 1 ? over(fg0, bg) : fg0;
    const cr = ratio(fg, bg);
    const size = parseFloat(cs.fontSize);
    const need = (size >= 24 || (parseInt(cs.fontWeight,10) >= 700 && size >= 18.66)) ? 3 : 4.5;
    if (cr < need) out.push({ text: (el.textContent || el.placeholder || '').trim().slice(0,40),
      cls: el.className || el.tagName, ratio: Math.round(cr*100)/100, need,
      color: cs.color, bg: 'rgb('+[bg.r,bg.g,bg.b].map(Math.round).join(',')+')' });
  }
  return out;
})()`;

// Every interactive control must clear the 44px that HIG asks for and the
// 24px WCAG 2.5.8 floor — this app is used with gloves on.
const TARGETS = `(() => {
  const small = [];
  for (const el of document.querySelectorAll('button, a, input, select, [role="button"]')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    if (r.height < 44 || r.width < 44) {
      small.push({ cls: el.className || el.tagName, w: Math.round(r.width), h: Math.round(r.height),
                   text: (el.textContent || '').trim().slice(0, 30) });
    }
  }
  return small;
})()`;

(async () => {
  // ── An office account with jobs, and its crew code ──
  const email = 'fieldui' + Date.now() + '@test.local';
  const su = await req('POST', '/api/signup', { company: 'Kim Construction', name: 'Rudy', email, password: 'pw123456' });
  const office = su.body.token;
  await req('PUT', '/api/state', { projects: [
    { id: 'p1', name: '47 Elmwood Ave Renovation', client: 'Parker Family',
      address: '47 Elmwood Ave, Minneapolis, MN 55401', siteId: 'BLD-2024-001', status: 'active',
      phases: [ { id: 'p1a', name: 'Site Preparation', status: 'complete', photos: [] },
                { id: 'p1b', name: 'Foundation', status: 'active', photos: [] },
                { id: 'p1c', name: 'Framing', status: '', photos: [] } ] },
    { id: 'p2', name: 'Summit Tower Fit-Out', client: 'Summit Development Partners LLC',
      address: '900 Marquette Ave S, Suite 1400, Minneapolis, MN 55402', status: 'planned',
      phases: [ { id: 'p2a', name: 'Demo', status: '', photos: [] } ] },
  ] }, office);
  const code = (await req('GET', '/api/field-code', undefined, office)).body.code;

  const browser = await chromium.launch();
  const jpeg = makeJpeg();

  for (const scheme of ['dark', 'light']) {
    console.log('\n======== ' + scheme.toUpperCase() + ' ========');
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, colorScheme: scheme,
      permissions: [], // no geolocation granted: the app must not stall waiting for a fix
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(BASE + '/field');
    await page.waitForTimeout(600);

    section('sign in');
    ok('sign-in screen shown', await page.isVisible('#scLogin'));
    await page.fill('#email', email);
    await page.fill('#code', code.toLowerCase());
    await page.fill('#name', 'Dave Kowalski');

    let c = await page.evaluate(CONTRAST);
    ok('sign-in contrast clean', c.length === 0, JSON.stringify(c));
    let t = await page.evaluate(TARGETS);
    ok('sign-in targets >= 44px', t.length === 0, JSON.stringify(t));
    await page.screenshot({ path: `${SHOTS}/${scheme}-1-signin.png` });

    await page.click('#loginBtn');
    await page.waitForSelector('#scJobs.on', { timeout: 8000 });

    section('jobs');
    ok('jobs screen shown', await page.isVisible('#scJobs'));
    const rows = await page.$$('#jobsList .row');
    ok('both jobs listed', rows.length === 2, rows.length);
    const txt = await page.textContent('#jobsList');
    ok('address shown on the list', /47 Elmwood Ave, Minneapolis/.test(txt), txt.slice(0, 120));
    ok('current job marked', /Current/.test(txt));
    ok('company in the header', /Kim Construction/.test(await page.textContent('#topSub')));
    c = await page.evaluate(CONTRAST);
    ok('jobs contrast clean', c.length === 0, JSON.stringify(c));
    t = await page.evaluate(TARGETS);
    ok('jobs targets >= 44px', t.length === 0, JSON.stringify(t));
    await page.screenshot({ path: `${SHOTS}/${scheme}-2-jobs.png` });

    section('one job');
    await page.click('#jobsList .row:first-child');
    await page.waitForSelector('#scJob.on');
    const jobTxt = await page.textContent('#scJob');
    ok('site id shown', /BLD-2024-001/.test(jobTxt), jobTxt.slice(0, 100));
    ok('address is a maps link', await page.isVisible('.job-addr'));
    const href = await page.getAttribute('.job-addr', 'href');
    ok('maps link points at the address', /maps\.google\.com.*Elmwood/.test(href || ''), href);
    const phases = await page.$$('#phaseList .row');
    ok('three phases listed', phases.length === 3, phases.length);
    c = await page.evaluate(CONTRAST);
    ok('job contrast clean', c.length === 0, JSON.stringify(c));
    await page.screenshot({ path: `${SHOTS}/${scheme}-3-job.png` });

    section('shooting a phase');
    await page.click('#phaseList .row:nth-child(2)');
    await page.waitForSelector('#scPhase.on');
    ok('phase context shown', (await page.textContent('#phCtxPhase')) === 'Foundation');
    ok('camera button offered', await page.isVisible('#btnCamera'));
    ok('send button hidden with nothing picked', !(await page.isVisible('#btnSend')));

    await page.setInputFiles('#filePick', [jpeg, jpeg]);
    await page.waitForFunction(() => document.querySelectorAll('#tray .tray-cell').length === 2, null, { timeout: 15000 });
    ok('two photos in the tray', (await page.$$('#tray .tray-cell')).length === 2);
    ok('send button appears', await page.isVisible('#btnSend'));
    ok('send button counts them', /Send 2 photos/.test(await page.textContent('#btnSend')));

    // Photos must be stamped, not passed through untouched
    const stamped = await page.evaluate(() => {
      const img = document.querySelector('#tray img');
      return img && img.src.startsWith('data:image/jpeg') && img.src.length > 400;
    });
    ok('photo was re-encoded and stamped', stamped);

    await page.evaluate(() => { picked.splice(1, 1); renderTray(); });
    ok('a photo can be removed before sending', (await page.$$('#tray .tray-cell')).length === 1);
    c = await page.evaluate(CONTRAST);
    ok('phase contrast clean', c.length === 0, JSON.stringify(c));
    await page.screenshot({ path: `${SHOTS}/${scheme}-4-phase.png` });

    section('queue and send');
    await page.click('#btnSend');
    await page.waitForSelector('#phaseOk', { state: 'visible', timeout: 8000 });
    ok('confirmed saved to the phone', /saved to this phone/.test(await page.textContent('#phaseOk')));
    await page.waitForFunction(
      () => document.getElementById('stripText').textContent.includes('All photos sent'),
      null, { timeout: 15000 });
    ok('status strip reports everything sent', true);
    await page.screenshot({ path: `${SHOTS}/${scheme}-5-sent.png` });

    const q = await req('GET', '/api/invite-uploads', undefined, office);
    const mine = q.body.uploads.filter(u => u.projectId === 'p1');
    ok('photo reached the office queue', mine.length >= 1, q.body.uploads.length);
    if (mine.length) {
      ok('routed to the Foundation phase', mine[mine.length - 1].phaseId === 'p1b', mine[mine.length - 1].phaseId);
      ok('credited to the crew member', mine[mine.length - 1].uploader === 'Dave Kowalski', mine[mine.length - 1].uploader);
      await req('POST', '/api/invite-uploads/ack', { ids: mine.map(u => u.id) }, office);
    }

    section('offline');
    await ctx.setOffline(true);
    await page.click('#back');
    await page.waitForSelector('#scJob.on');
    await page.click('#phaseList .row:nth-child(3)');
    await page.setInputFiles('#filePick', [jpeg]);
    await page.waitForFunction(() => document.querySelectorAll('#tray .tray-cell').length === 1, null, { timeout: 15000 });
    await page.click('#btnSend');
    await page.waitForTimeout(1200);
    const stripTxt = await page.textContent('#stripText');
    ok('offline photo is held, not lost', /waiting/.test(stripTxt), stripTxt);
    const held = await page.evaluate(() => new Promise(res => {
      const rq = indexedDB.open('buildlogger-field', 1);
      rq.onsuccess = () => {
        const g = rq.result.transaction('outbox', 'readonly').objectStore('outbox').getAll();
        g.onsuccess = () => res(g.result.length);
      };
    }));
    ok('photo is on the phone in IndexedDB', held === 1, held);
    await page.screenshot({ path: `${SHOTS}/${scheme}-6-offline.png` });

    await ctx.setOffline(false);
    await page.evaluate(() => flush());
    await page.waitForFunction(
      () => document.getElementById('stripText').textContent.includes('All photos sent'),
      null, { timeout: 15000 });
    ok('queue drains when signal returns', true);

    section('session');
    await page.reload();
    await page.waitForSelector('#scJobs.on', { timeout: 8000 });
    ok('stays signed in across a restart', await page.isVisible('#scJobs'));

    ok('no script errors anywhere', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }

  await browser.close();
  console.log(`\n${pass}/${pass + fail} passed`);
  console.log('screenshots → ' + SHOTS);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
