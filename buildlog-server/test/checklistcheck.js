// Checklist tab: picking phases and adding items never drops you back to Photos
// (Dec 2026). Needs jsdom + fake-indexeddb, like smoke.js:  node test/checklistcheck.js
const fs = require('fs'); require('fake-indexeddb/auto');
const { JSDOM, VirtualConsole } = require('jsdom');
const errs = []; const vc = new VirtualConsole(); vc.on('jsdomError', e => { if (!/Not implemented/.test(e.message)) errs.push(e.message); });
const dom = new JSDOM(fs.readFileSync(require('path').join(__dirname, '..', 'public', 'index.html'), 'utf8'), {
  runScripts: 'dangerously', url: 'http://localhost/', virtualConsole: vc, pretendToBeVisual: true,
  beforeParse(w) { w.indexedDB = globalThis.indexedDB; w.scrollTo = () => {}; w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
    w.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) }); w.HTMLElement.prototype.scrollIntoView = () => {}; },
});
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + x : '')); } };
setTimeout(async () => {
  const w = dom.window, d = w.document, G = e => w.eval(e);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  G(`currentUser = USERS[0]; document.getElementById('pageLanding').style.display='none'; document.getElementById('pageLogin').style.display='none';`);
  const pid = G('projects[0].id');
  const [ph1, ph2] = [G('projects[0].phases[0].id'), G('projects[0].phases[1].id')];
  G(`openProject('${pid}')`); await wait(100);
  const view = () => {
    const sel = d.querySelector('#detailWsTabs [aria-selected="true"]');
    return { tab: sel ? sel.textContent.trim() : '(none)', checklist: !!d.querySelector('#mainContent .ck-list, #mainContent .lib-empty') && /Add item|Pick a phase/.test(d.getElementById('mainContent').textContent), ws: G('detailWorkspace') };
  };
  G(`activePhaseId = '__all__'; switchWorkspace('list')`); await wait(50);
  ok('with no phase picked, the checklist offers the phases', !!d.querySelector(`#mainContent .fs-pill[data-pill-key="${ph1}"]`));
  const pick0 = d.querySelector('#mainContent .fs-pick select');
  ok('...and the phone picker says Choose…', pick0 && pick0.options[0].textContent === 'Choose…' && pick0.selectedIndex === 0,
     pick0 && pick0.options[0].textContent);
  console.log('after Checklist tab:', JSON.stringify(view()));
  // pick the first phase the way the checklist screen offers it
  const pill = d.querySelector(`#mainContent .fs-pill[data-pill-key="${ph1}"]`);
  if (pill) pill.click(); else G(`switchPhase('${ph1}')`);
  await wait(80);
  let v = view(); console.log('after picking phase 1:', JSON.stringify(v));
  ok('picking a phase keeps the checklist', v.checklist && v.ws === 'list', JSON.stringify(v));
  const add = [...d.querySelectorAll('#mainContent button')].find(b => /\+ Add item/.test(b.textContent));
  ok('the + Add item button is there', !!add);
  if (add) add.click(); await wait(120);
  const ta = d.querySelector('#mainContent .ck-text');
  if (ta) { ta.value = 'Clear the lot'; ta.dispatchEvent(new w.Event('change')); ta.dispatchEvent(new w.Event('blur')); }
  await wait(80);
  v = view(); console.log('after adding an item:', JSON.stringify(v));
  ok('adding an item keeps the checklist', v.checklist && v.ws === 'list', JSON.stringify(v));
  const pill2 = d.querySelector(`#mainContent .fs-pill[data-pill-key="${ph2}"]`);
  if (pill2) pill2.click(); await wait(80);
  v = view(); console.log('after picking phase 2:', JSON.stringify(v));
  ok('switching to another phase keeps the checklist', v.checklist && v.ws === 'list', JSON.stringify(v));
  const add2 = [...d.querySelectorAll('#mainContent button')].find(b => /\+ Add item/.test(b.textContent));
  if (add2) add2.click(); await wait(120);
  v = view();
  ok('adding on the second phase keeps the checklist', v.checklist && v.ws === 'list', JSON.stringify(v));
  ok('phase 1 kept its item', G(`projects[0].phases[0].items.some(i => i.text === 'Clear the lot')`));
  ok('phase 2 got an item', G(`projects[0].phases[1].items.length`) >= 1);
  // phone picker
  const sel = d.querySelector('#mainContent .fs-pick select');
  if (sel) { sel.value = ph1; sel.dispatchEvent(new w.Event('change')); await wait(80);
    v = view(); ok('the phone phase picker keeps the checklist', v.checklist && v.ws === 'list', JSON.stringify(v)); }
  ok('no script errors', errs.length === 0, errs.join(' | '));
  console.log(`${pass}/${pass + fail} passed`); process.exit(fail ? 1 : 0);
}, 900);
