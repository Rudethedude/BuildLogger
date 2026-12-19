// contrast.js — walks every visible text element in light mode, composites the
// real background behind it (through transparent ancestors), and reports every
// pair below WCAG 2.2 AA. Runs in a real Chromium, so var() and alpha blending
// are resolved the way a customer's browser resolves them.
const { chromium } = require('playwright');   // resolved from node_modules / NODE_PATH, never a machine path
const FILE = require('url').pathToFileURL(require('path').join(__dirname, '..', 'public', 'index.html')).href;
const MODE = process.argv[2] || 'light';

const AUDIT = `(() => {
  const parse = c => {
    const m = String(c).match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map(s => parseFloat(s));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const over = (fg, bg) => ({            // src-over compositing
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const lum = c => {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

  // The real backdrop: composite every ancestor fill down to the page.
  const backdrop = el => {
    const stack = [];
    let n = el;
    while (n && n !== document.documentElement) {
      const bg = parse(getComputedStyle(n).backgroundColor);
      if (bg && bg.a > 0) stack.push(bg);
      n = n.parentElement;
    }
    const html = parse(getComputedStyle(document.documentElement).backgroundColor);
    let base = (html && html.a === 1) ? html : { r: 255, g: 255, b: 255, a: 1 };
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  };

  const path = el => {
    const bits = [];
    let n = el, d = 0;
    while (n && d < 4) {
      let s = n.tagName.toLowerCase();
      if (n.id) s += '#' + n.id;
      if (n.className && typeof n.className === 'string') {
        const c = n.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3);
        if (c.length) s += '.' + c.join('.');
      }
      bits.unshift(s); n = n.parentElement; d++;
    }
    return bits.join(' > ');
  };

  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    // Only elements that actually paint their own text
    const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length);
    const ph = el.tagName === 'INPUT' && el.placeholder;
    if (!own && !ph) continue;

    const fg0 = parse(cs.color);
    if (!fg0) continue;
    const bg = backdrop(el);
    const fg = fg0.a < 1 ? over(fg0, bg) : fg0;
    const cr = ratio(fg, bg);

    const size = parseFloat(cs.fontSize);
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const need = large ? 3 : 4.5;
    if (cr >= need) continue;

    const key = cs.color + '|' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + '|' + (el.className || el.tagName);
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      sel: path(el),
      text: (el.textContent || el.placeholder || '').trim().slice(0, 40),
      color: cs.color,
      bg: 'rgb(' + [bg.r, bg.g, bg.b].map(Math.round).join(', ') + ')',
      ratio: Math.round(cr * 100) / 100,
      need,
      size: Math.round(size * 10) / 10,
    });
  }
  return out.sort((a, b) => a.ratio - b.ratio);
})()`;

async function surface(page, name, setup) {
  await setup();
  await page.waitForTimeout(400);
  const rows = await page.evaluate(AUDIT);
  return { name, rows };
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => console.error('PAGE ERROR:', e.message));
  await page.goto(FILE);
  await page.waitForTimeout(1200);

  await page.evaluate(m => { appTheme = m; applyTheme(); }, MODE);
  await page.waitForTimeout(300);

  const results = [];
  results.push(await surface(page, 'landing / login', async () => {}));

  results.push(await surface(page, 'projects library', async () => {
    await page.evaluate(() => { fillDemo('sarah@ownerco.com', 'sarah'); doLogin(); });
    await page.waitForTimeout(700);
  }));

  results.push(await surface(page, 'project detail — photos', async () => {
    await page.evaluate(() => openProject(projects[0].id));
    await page.waitForTimeout(700);
  }));

  results.push(await surface(page, 'projects — folder tree', async () => {
    await page.evaluate(() => {
      const a = createFolder(null, '2026 Job Folders');
      const b = createFolder(a.id, 'Crown Castle');
      createFolder(null, 'Bids & Proposals');
      projects.forEach((p, i) => { p.folderId = i % 2 ? b.id : a.id; });
      folderOpen[a.id] = true; folderOpen[b.id] = true;
      saveState(); goToProjects();
    });
    await page.waitForTimeout(800);
  }));

  results.push(await surface(page, 'projects — inside a folder', async () => {
    await page.evaluate(() => {
      const b = projectFolders.find(f => f.name === 'Crown Castle');
      openFolder(b.id);
    });
    await page.waitForTimeout(700);
  }));

  results.push(await surface(page, 'projects — folder menu', async () => {
    await page.evaluate(() => {
      const b = projectFolders.find(f => f.name === 'Crown Castle');
      const btn = document.querySelector(`.tree-folder[data-folder="${b.id}"] .tree-menu-btn`)
               || document.querySelector('.tree-menu-btn');
      openFolderMenu(b.id, btn || document.body);
    });
    await page.waitForTimeout(500);
  }));
  await page.evaluate(() => { closeTplMenu(); openFolder(null); });
  await page.waitForTimeout(400);

  results.push(await surface(page, 'templates tab', async () => {
    await page.evaluate(() => { switchReportsTab('custom'); sidebarNav('reports'); });
    await page.waitForTimeout(800);
  }));

  results.push(await surface(page, 'style editor', async () => {
    await page.evaluate(() => openReportTemplate());
    await page.waitForTimeout(900);
    await page.evaluate(() => {
      const el = _tplDraft.header.items.find(e => e.kind === 'company');
      selectEl(el.id);
    });
    await page.waitForTimeout(400);
  }));

  results.push(await surface(page, 'style editor — look and feel panel', async () => {
    await page.evaluate(() => {
      const el = _tplDraft.header.items.find(e => e.kind === 'company');
      const btn = document.querySelector(`[data-el="${el.id}"] .tpl-el-tools .tpl-mini`);
      openCanvasStyle(el.id, btn);
    });
    await page.waitForTimeout(500);
  }));
  await page.evaluate(() => closeTplMenu());

  results.push(await surface(page, 'style editor — a filled box', async () => {
    await page.evaluate(() => {
      const el = _tplDraft.header.items.find(e => e.kind === 'company');
      setCanvasStyle(el.id, 'fill', 'accent');
      closeTplMenu();
    });
    await page.waitForTimeout(500);
  }));

  // The catalogue of premade templates, which is a page of its own now.
  results.push(await surface(page, 'the templates catalogue', async () => {
    await page.evaluate(() => { _tplDirty = false; closeTemplateEditor(); });
    await page.waitForTimeout(300);
    await page.evaluate(() => switchReportsTab('templates'));
    await page.waitForTimeout(700);
  }));
  await page.evaluate(() => { switchReportsTab('custom'); });
  await page.waitForTimeout(400);
  await page.evaluate(() => openReportTemplate());
  await page.waitForTimeout(700);

  results.push(await surface(page, 'the style picker', async () => {
    await page.evaluate(() => { _tplDirty = false; closeTemplateEditor(); });
    await page.waitForTimeout(300);
    await page.evaluate(() => openStyleMenu(document.querySelector('#pageReports .fs-act.primary')));
    await page.waitForTimeout(500);
  }));
  await page.evaluate(() => closeTplMenu());
  await page.evaluate(() => openReportTemplate());
  await page.waitForTimeout(700);

  results.push(await surface(page, 'style editor — a photo box', async () => {
    await page.evaluate(() => { tplAddBlock('photobox'); });
    await page.waitForTimeout(600);
  }));

  results.push(await surface(page, 'style editor — section menu', async () => {
    await page.evaluate(() => openTplMenu('block', document.getElementById('tplBlockBtn')));
    await page.waitForTimeout(450);
  }));
  await page.evaluate(() => closeTplMenu());

  // The same menu switched to the clause list: the tab that is off has to read
  // as a control you can press, not as disabled text.
  results.push(await surface(page, 'style editor — terms in the add menu', async () => {
    await page.evaluate(() => {
      openTplMenu('block', document.querySelector('.tpl-add-inline'));
      switchTplMenu('clause');
    });
    await page.waitForTimeout(450);
  }));
  await page.evaluate(() => closeTplMenu());

  // A built report with cutouts in it: one filled, the rest still empty.
  results.push(await surface(page, 'a report with photo boxes', async () => {
    await page.evaluate(() => {
      _tplDirty = false; closeTemplateEditor();
      const pr = projects.find(x => x.phases.some(ph => (ph.photos || []).length));
      openProject(pr.id);
      ensureTemplates();
      const mk = REPORT_STYLE_PRESETS.find(x => x.key === 'closeout');
      const t = normalizeTemplate({ ...mk.make(), id: 'tpl-cx-contrast' });
      reportTemplates.push(t);
      const r = { id: newReportId(), title: 'Closeout Report', phaseIds: [], items: 'all',
                  templateId: t.id, pics: {} };
      const first = t.blocks.find(b => b.kind === 'photobox');
      const shot = projectPhotos(pr)[0];
      if (first && shot) r.pics[first.id] = { photoId: shot.img.id, note: 'Rough-in signed off on the 14th.' };
      pr.reports.push(r);
      saveState();
      openReportFor(pr.id, r.id);
    });
    await page.waitForTimeout(1200);
  }));
  await page.evaluate(() => closePhaseReport());
  await page.waitForTimeout(300);

  results.push(await surface(page, 'terms and clauses', async () => {
    await page.evaluate(() => { _tplDirty = false; closeTemplateEditor(); });
    await page.waitForTimeout(400);
    await page.evaluate(() => openClauseLibrary());
    await page.waitForTimeout(700);
  }));
  await page.evaluate(() => closeClauseLibrary());
  await page.waitForTimeout(300);

  results.push(await surface(page, 'documents sub-tab', async () => {
    await page.evaluate(() => { try { switchProjTab('docs'); } catch (e) { try { renderDocsLibrary(); } catch (e2) {} } });
    await page.waitForTimeout(500);
  }));

  // The dialog the office uses to send a report out.
  results.push(await surface(page, 'send for approval', async () => {
    await page.evaluate(() => {
      const p = projects.find(x => x.phases.some(ph => (ph.photos || []).length));
      openProject(p.id); ensureWorkspaceFields(p); ensureTemplates();
      if (!p.reports.length) {
        p.reports.push({ id: newReportId(), title: 'Closeout Report', phaseIds: [],
                         items: 'all', templateId: reportTemplates[0].id });
      }
      const r = p.reports[0];
      r.approval = { url: 'https://example.com/r/abcdefghijklmnop', token: 'abcdefghijklmnop',
                     views: 2, approvedAt: new Date().toISOString(),
                     approvedName: 'Dana Parker', approvedNote: 'Looks good, release the retainage.',
                     expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() };
      _shareRef = { pid: p.id, rid: r.id };
      renderApprovalShare(r.approval);
      blOpenModal('shareApprovalModal');
    });
    await page.waitForTimeout(600);
  }));
  await page.evaluate(() => closeApprovalShare());
  await page.waitForTimeout(300);

  results.push(await surface(page, 'billing modal', async () => {
    await page.evaluate(() => openBillingModal());
    await page.waitForTimeout(500);
  }));

  // The row that ends the subscription, and the row that offers it back. Both
  // lean on the accent colour, which is exactly where contrast goes wrong.
  results.push(await surface(page, 'billing — seats', async () => {
    await page.evaluate(() => {
      billing.seats = { used: 8, office: 3, field: 5, owned: 10, included: 10, extra: 0, left: 2,
                        over: 0, unlimited: false, seatPrice: 9, fieldWindowDays: 30, subAccounts: false };
      renderBillingModal();
      document.getElementById('billingSeats').scrollIntoView();
    });
    await page.waitForTimeout(400);
  }));
  // Over the limit paints a red warning and red pips — both new surfaces.
  results.push(await surface(page, 'billing — over the seats', async () => {
    await page.evaluate(() => {
      billing.seats = { used: 12, office: 3, field: 9, owned: 10, included: 10, extra: 0, left: 0,
                        over: 2, unlimited: false, seatPrice: 9, fieldWindowDays: 30, subAccounts: false };
      renderBillingModal();
      document.getElementById('billingSeats').scrollIntoView();
    });
    await page.waitForTimeout(400);
  }));
  // The dashboard, with a live fortnight behind it so the chart has real bars.
  results.push(await surface(page, 'dashboard', async () => {
    await page.evaluate(() => {
      const now = Date.now(); let i = 0;
      const backs = [0, 0, 1, 1, 2, 3, 3, 4, 5, 6, 6, 8, 9, 10, 11, 12, 13];
      projects.forEach(p => p.phases.forEach(ph => (ph.photos || []).forEach(img => {
        img.takenAt = new Date(now - backs[i % backs.length] * 86400000).toISOString(); i++;
      })));
      sidebarNav('dash');
    });
    await page.waitForTimeout(700);
  }));
  await page.evaluate(() => goToProjects());
  await page.waitForTimeout(400);

  results.push(await surface(page, 'your team — the roster', async () => {
    await page.evaluate(() => {
      closeBillingModal();
      teamData = { owner: { name: 'Sarah Mitchell', email: 'sarah@ownerco.com' },
        members: [], unlisted: [
          { k: 'jo blake', name: 'Jo Blake', seen: new Date().toISOString(), devices: 1, photos: 38 },
        ], seats: billing.seats };
      teamDevices = [{ id: 12, name: 'Jo Blake', name_key: 'jo blake' }];
      teamRoster = [
        { id: 'c1', name: 'Dana Parker', title: 'Project Manager', email: 'dana@ownerco.com',
          phone: '(612) 555-0133', group: 'owner', access: 'upload' },
        { id: 'c2', name: 'Mike Torres', title: 'Foreman', email: '', phone: '(612) 555-0144',
          group: 'consultant', access: 'upload' },
        { id: 'c3', name: 'Acme Electric', title: 'Electrical sub', email: 'sparks@acme.com',
          phone: '', group: 'gc', access: 'view' },
      ];
      renderTeamModal();
      blOpenModal('teamModal');
    });
    await page.waitForTimeout(500);
  }));
  // The window at its cap, and the dialog that spends money from it.
  results.push(await surface(page, 'your team — at the seat cap', async () => {
    await page.evaluate(() => {
      billing.seats = { ...billing.seats, used: 10, office: 10, field: 0 };
      renderTeamModal();
    });
    await page.waitForTimeout(350);
  }));
  // Somebody new has joined and the next invoice has moved — the notice that
  // replaced the old "we bought you a seat" box.
  results.push(await surface(page, 'people joined — the next invoice', async () => {
    await page.evaluate(() => {
      billing.card = { brand: 'Visa', last4: '4242' };
      billing.seatClock = { billedPeople: 6, since: new Date(Date.now() - 2 * 86400000).toISOString() };
      closeTeamModal(); openBillingModal();
    });
    await page.waitForTimeout(500);
  }));

  await page.evaluate(() => { closeTeamModal(); openBillingModal(); });
  await page.waitForTimeout(400);

  results.push(await surface(page, 'billing — cancel and restart', async () => {
    await page.evaluate(() => {
      billing.card = { brand: 'Visa', last4: '4242', expMonth: 4, expYear: 2029 };
      billing.subscription = { ...(billing.subscription || {}), cancelAtPeriodEnd: false };
      renderBillingModal();
      document.getElementById('billingCancelRow').scrollIntoView();
    });
    await page.waitForTimeout(400);
  }));
  results.push(await surface(page, 'billing — ending on a date', async () => {
    await page.evaluate(() => {
      billing.subscription = { ...(billing.subscription || {}), cancelAtPeriodEnd: true,
                               periodEnd: new Date(Date.now() + 16 * 86400000).toISOString() };
      renderBillingModal();
    });
    await page.waitForTimeout(400);
  }));
  await page.evaluate(() => { billing.subscription.cancelAtPeriodEnd = false; });

  results.push(await surface(page, 'cancel subscription', async () => {
    await page.evaluate(() => openCancelSub());
    await page.waitForTimeout(500);
  }));
  await page.evaluate(() => closeCancelSub());
  await page.evaluate(() => closeBillingModal());

  results.push(await surface(page, 'help & support', async () => {
    await page.evaluate(() => { serverMode = true; openHelpModal(); });
    await page.waitForTimeout(500);
  }));
  await page.evaluate(() => { closeHelpModal(); serverMode = false; });

  results.push(await surface(page, 'share / access modal', async () => {
    await page.evaluate(() => { try { openShareModal(projects[0].id); } catch (e) {} });
    await page.waitForTimeout(500);
  }));

  let total = 0;
  for (const r of results) {
    console.log('\n=== ' + r.name + ' — ' + r.rows.length + ' below AA ===');
    total += r.rows.length;
    for (const f of r.rows.slice(0, 22)) {
      console.log(`  ${String(f.ratio).padStart(5)}:1 (need ${f.need})  ${f.color} on ${f.bg}  ${f.size}px`);
      console.log(`         ${f.sel}`);
      if (f.text) console.log(`         "${f.text}"`);
    }
    if (r.rows.length > 22) console.log('  … and ' + (r.rows.length - 22) + ' more');
  }
  console.log('\nTOTAL below AA in ' + MODE + ' mode: ' + total);
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
