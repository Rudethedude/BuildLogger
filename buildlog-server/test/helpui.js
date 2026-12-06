// helpui.js — the help centre, checked the way a customer meets it.
//
// The help page is the one thing in the product that gets read by someone who
// is already stuck, often on a phone, outdoors, and sometimes in a browser
// they did not choose. So it is worth more scrutiny than its size suggests:
// every answer has to be reachable, searchable and legible in both themes, and
// none of it may depend on the API being up.
//
//   node test/helpui.js            both themes, phone and desktop
//   node test/helpui.js --shots    also write screenshots to ../../shots/help
'use strict';
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { AUDIT } = require('./audit_frag.js');   // lives beside the suites now

// HELP_FILE lets the suite be pointed at a deliberately broken copy, to prove
// the assertions can actually fail. Defaults to the real page.
const FILE = process.env.HELP_FILE ||
  'file://' + path.resolve(__dirname, '..', 'public', 'help.html');
const SHOTS = process.argv.includes('--shots');
const SHOT_DIR = path.resolve(__dirname, '..', '..', '..', 'shots', 'help');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + String(JSON.stringify(x)).slice(0, 300) : '')); } };
const section = t => console.log('\n--- ' + t + ' ---');

(async () => {
  console.log('\n=== Help centre ===');
  const browser = await chromium.launch();
  const errors = [];

  // ── structure and behaviour, at desktop width ─────────────────────────────
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', e => errors.push(e.message));
  // Script errors only. A blocked webfont in a sandbox is a network fact, not
  // a bug in the page — and the page is built to fall back to a system font
  // precisely so a font that fails to load costs nothing.
  page.on('console', m => {
    if (m.type() !== 'error') return;
    if (/Failed to load resource|ERR_/.test(m.text())) return;
    errors.push('console: ' + m.text());
  });
  await page.goto(FILE);
  await page.waitForTimeout(500);

  section('it stands on its own');
  const reqs = [];
  page.on('request', r => { if (!r.url().startsWith('file://')) reqs.push(r.url()); });
  await page.reload();
  await page.waitForTimeout(700);
  const nonFont = reqs.filter(u => !/fonts\.(googleapis|gstatic)\.com/.test(u));
  ok('nothing is fetched except the webfont', nonFont.length === 0, nonFont);
  ok('no script errors', errors.length === 0, errors);

  section('every answer is present and collapsed to start');
  const items = await page.$$eval('.qa', els => els.map(e => ({
    id: e.id,
    q: e.querySelector('.qa-btn').textContent.trim().slice(0, 48),
    expanded: e.querySelector('.qa-btn').getAttribute('aria-expanded'),
    bodyHidden: e.querySelector('.qa-body').hasAttribute('hidden'),
    controls: e.querySelector('.qa-btn').getAttribute('aria-controls'),
    bodyId: e.querySelector('.qa-body').id,
    words: e.querySelector('.qa-body').textContent.trim().split(/\s+/).length,
  })));
  ok('there are answers to find', items.length >= 14, items.length);
  ok('every one has an id to link to', items.every(i => i.id), items.filter(i => !i.id));
  ok('all start collapsed', items.every(i => i.expanded === 'false' && i.bodyHidden),
     items.filter(i => i.expanded !== 'false'));
  ok('aria-controls points at the real body element',
     items.every(i => i.controls && i.controls === i.bodyId),
     items.filter(i => i.controls !== i.bodyId));
  // An "answer" of one line is a signpost, not an answer.
  const thin = items.filter(i => i.words < 25);
  ok('no answer is a stub', thin.length === 0, thin.map(i => i.id + ':' + i.words));

  section('opening one');
  await page.click('#send-photos .qa-btn');
  await page.waitForTimeout(250);
  ok('it expands', await page.$eval('#send-photos .qa-btn', e => e.getAttribute('aria-expanded')) === 'true');
  ok('the body is revealed', await page.$eval('#send-photos .qa-body', e => !e.hasAttribute('hidden')));
  ok('the url now points at it', (await page.evaluate(() => location.hash)) === '#send-photos',
     await page.evaluate(() => location.hash));
  await page.click('#send-photos .qa-btn');
  await page.waitForTimeout(200);
  ok('and closes again', await page.$eval('#send-photos .qa-body', e => e.hasAttribute('hidden')));

  section('a deep link opens the answer — what support will paste into a reply');
  await page.goto(FILE + '#storage');
  await page.waitForTimeout(600);
  ok('the linked answer is open',
     await page.$eval('#storage .qa-body', e => !e.hasAttribute('hidden')));
  ok('and it is the one that has focus',
     await page.evaluate(() => document.activeElement.closest('.qa') &&
                               document.activeElement.closest('.qa').id === 'storage'));

  section('search');
  await page.goto(FILE);
  await page.waitForTimeout(400);
  const search = async term => {
    await page.fill('#q', term);
    await page.waitForTimeout(250);
    return page.$$eval('.qa:not([hidden])', els => els.map(e => e.id));
  };
  let hits = await search('access code');
  ok('"access code" finds the crew and office answers', hits.length >= 2, hits);

  hits = await search('lien');
  ok('a word that only appears in an answer body still matches', hits.includes('export'), hits);

  hits = await search('Safari');
  ok('"Safari" finds the install instructions', hits.includes('install'), hits);

  ok('results are opened, not left to be clicked',
     await page.$$eval('.qa:not([hidden]) .qa-body', els => els.every(e => !e.hasAttribute('hidden'))));

  hits = await search('support@buildlog.app');
  ok('the address someone searches for leads to the support answer',
     hits.includes('support'), hits);

  hits = await search('cancel');
  ok('"cancel" finds how to stop the subscription', hits.includes('billing'), hits);
  const billingText = await page.$eval('#billing', e => e.textContent);
  ok('...and that answer promises the paid-for period',
     /end of the period you have already paid for/i.test(billingText), billingText.slice(0, 200));
  ok('...and that nothing is deleted', /Nothing is deleted/i.test(billingText), billingText.slice(0, 400));

  hits = await search('qqqzzz');
  ok('a miss shows nothing rather than everything', hits.length === 0, hits);
  ok('and says so', await page.$eval('#empty', e => !e.hasAttribute('hidden')));

  await page.fill('#q', '');
  await page.waitForTimeout(250);
  ok('clearing the box brings everything back',
     (await page.$$eval('.qa:not([hidden])', e => e.length)) === items.length);

  section('audience tabs');
  await page.click('#tab-field');
  await page.waitForTimeout(250);
  let shown = await page.$$eval('.qa:not([hidden])', els => els.map(e => e.id));
  ok('the job-site tab hides billing', !shown.includes('billing'), shown);
  ok('and keeps the crew answers', shown.includes('no-signal'), shown);
  const groupsVisible = await page.$$eval('.group:not([hidden]) > h2', els => els.map(e => e.textContent.trim()));
  ok('empty sections are hidden with their contents', groupsVisible.length === 1, groupsVisible);

  await page.click('#tab-office');
  await page.waitForTimeout(250);
  shown = await page.$$eval('.qa:not([hidden])', els => els.map(e => e.id));
  ok('the office tab hides the crew answers', !shown.includes('no-signal'), shown);
  ok('and keeps billing', shown.includes('billing'), shown);

  // Arrow keys are what a tablist owes a keyboard user.
  await page.focus('#tab-office');
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(200);
  ok('arrow keys move between tabs',
     await page.$eval('#tab-all', e => e.getAttribute('aria-selected')) === 'true');

  section('touch targets (Apple HIG 44px / Material 48dp)');
  await page.click('#tab-all');
  await page.evaluate(() => { document.querySelectorAll('.qa-btn').forEach(b => b.click()); });
  await page.waitForTimeout(300);
  const small = await page.$$eval(
    'button, a, input, [role="tab"]',
    els => els.filter(e => {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;                 // hidden
      if (e.classList.contains('skip')) return false;                // offscreen by design
      if (e.closest('.qa-body')) return false;                       // inline prose links
      return r.height < 44;
    }).map(e => ({ tag: e.tagName, cls: e.className, h: Math.round(e.getBoundingClientRect().height) })));
  ok('every control is at least 44px tall', small.length === 0, small);

  section('keyboard reach');
  const focusOrder = await page.evaluate(() => {
    const f = [...document.querySelectorAll('a[href], button, input, [tabindex]:not([tabindex="-1"])')]
      .filter(e => e.getBoundingClientRect().height > 0);
    return f.map(e => e.tagName + (e.id ? '#' + e.id : '.' + (e.className || '').split(' ')[0]));
  });
  ok('the skip link comes first', /skip/i.test(focusOrder[0] || ''), focusOrder.slice(0, 3));
  ok('every answer button is reachable',
     focusOrder.filter(f => /qa-btn/.test(f)).length === items.length,
     focusOrder.filter(f => /qa-btn/.test(f)).length);

  // ── contrast, both themes, everything open ────────────────────────────────
  for (const theme of ['dark', 'light']) {
    section('contrast — ' + theme + ' mode (WCAG 2.2 AA)');
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
    await page.evaluate(() => {
      document.querySelectorAll('.qa-btn[aria-expanded="false"]').forEach(b => b.click());
    });
    await page.waitForTimeout(400);
    const rows = await page.evaluate(AUDIT);
    ok(`no text below AA in ${theme} mode`, rows.length === 0,
       rows.slice(0, 6).map(r => `${r.sel} "${r.text}" ${r.ratio}:1 (needs ${r.need})`));
    if (SHOTS) {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      await page.screenshot({ path: path.join(SHOT_DIR, `help-${theme}-desktop.png`), fullPage: true });
    }
  }

  // ── the phone, which is where the crew reads it ───────────────────────────
  section('phone width (390px)');
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  });
  const perrs = [];
  phone.on('pageerror', e => perrs.push(e.message));
  await phone.goto(FILE);
  await phone.waitForTimeout(600);
  await phone.evaluate(() => { document.querySelectorAll('.qa-btn').forEach(b => b.click()); });
  await phone.waitForTimeout(400);

  // innerWidth is the WRONG reference under mobile emulation. When a page
  // overflows, Chromium widens the visual viewport to the content, so
  // innerWidth grows to match scrollWidth and "scrollW <= vw" passes no matter
  // how far the content spills. That is exactly how a header needing 426px sat
  // clipped at 390 through a green suite. clientWidth stays at the layout
  // viewport, so it is the one that can fail.
  const metrics = await phone.evaluate(() => ({
    vw: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    scrollW: document.documentElement.scrollWidth,
    fontPx: parseFloat(getComputedStyle(document.body).fontSize),
  }));
  ok('no horizontal scroll at phone width', metrics.scrollW <= metrics.vw + 1, metrics);
  ok('body text is at least 16px (iOS zooms inputs below this)', metrics.fontPx >= 16, metrics.fontPx);
  ok('no script errors on the phone', perrs.length === 0, perrs);

  const overflow = await phone.evaluate(() => {
    const edge = document.documentElement.clientWidth;
    return [...document.querySelectorAll('body *')]
      .filter(e => e.getBoundingClientRect().right > edge + 1)
      .map(e => e.tagName + '.' + (e.className || '').toString().split(' ')[0]).slice(0, 5);
  });
  ok('nothing spills past the right edge', overflow.length === 0, overflow);

  // The header specifically: its last control must be tappable, not merely
  // present. A 44px target at x=400 on a 390px screen is not a target.
  const headerFits = await phone.evaluate(() => {
    const edge = document.documentElement.clientWidth;
    const back = document.querySelector('.bar-actions a.icon-btn').getBoundingClientRect();
    return { edge, right: Math.round(back.right), width: Math.round(back.width) };
  });
  ok('the back control is fully on screen', headerFits.right <= headerFits.edge + 1, headerFits);
  ok('...and still a 44px target', headerFits.width >= 44, headerFits);

  for (const theme of ['dark', 'light']) {
    await phone.emulateMedia({ colorScheme: theme });
    await phone.evaluate(t => document.documentElement.setAttribute('data-theme', t), theme);
    await phone.waitForTimeout(300);
    const rows = await phone.evaluate(AUDIT);
    ok(`phone contrast passes AA in ${theme} mode`, rows.length === 0,
       rows.slice(0, 5).map(r => `${r.sel} ${r.ratio}:1`));
    if (SHOTS) {
      fs.mkdirSync(SHOT_DIR, { recursive: true });
      await phone.screenshot({ path: path.join(SHOT_DIR, `help-${theme}-phone.png`), fullPage: true });
    }
  }
  if (SHOTS) console.log('\n  screenshots → ' + SHOT_DIR);

  await browser.close();
  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
