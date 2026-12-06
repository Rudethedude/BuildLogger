// shots.js — capture the surfaces Rudy will actually look at, in both themes.
const { chromium } = require('playwright');
const fs = require('fs');
const OUT = '/home/claude/shots';
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  for (const mode of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await page.goto('file:///home/claude/build/main.html');
    await page.waitForTimeout(1200);
    await page.evaluate(m => { appTheme = m; applyTheme(); }, mode);
    await page.waitForTimeout(300);

    await page.screenshot({ path: `${OUT}/${mode}-1-landing.png` });

    await page.evaluate(() => { fillDemo('sarah@ownerco.com', 'sarah'); doLogin(); });
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/${mode}-2-projects.png` });

    await page.evaluate(() => openProject(projects[0].id));
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/${mode}-3-photos.png` });

    await page.evaluate(() => { try { switchWorkspace('docs'); } catch (e) {} });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${mode}-4-documents.png` });

    await page.evaluate(() => openBillingModal());
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${mode}-5-billing.png` });
    await page.evaluate(() => closeBillingModal());

    await page.evaluate(() => { try { openPhaseAccessModal(projects[0].phases[0].id); } catch (e) {} });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${mode}-6-access.png` });

    await page.close();
  }
  // Phone width, light mode — where the header cut-off complaints came from
  const m = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await m.goto('file:///home/claude/build/main.html');
  await m.waitForTimeout(1200);
  await m.evaluate(() => { appTheme = 'light'; applyTheme(); });
  await m.evaluate(() => { fillDemo('sarah@ownerco.com', 'sarah'); doLogin(); });
  await m.waitForTimeout(900);
  await m.screenshot({ path: `${OUT}/light-7-mobile.png` });
  await m.close();

  await browser.close();
  console.log(fs.readdirSync(OUT).join('\n'));
})().catch(e => { console.error(e); process.exit(1); });
