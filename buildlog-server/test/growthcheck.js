// Growth model break-even past the charted 36 months (Codex review, Dec 17
// 2026, item G). Shrinking signups used to be reported as "never" profitable;
// per-customer revenue keeps rising with tenure, so the model has to be run
// further rather than assumed. Needs jsdom (as smoke.js):
//   node test/growthcheck.js
const fs = require('fs'), path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + JSON.stringify(x).slice(0, 300) : '')); } };
const FILE = path.join(__dirname, '..', '..', 'growth-model', 'buildlogger-growth-model.html');

const errors = [];
const vc = new VirtualConsole();
vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
const dom = new JSDOM(fs.readFileSync(FILE, 'utf8'), { runScripts: 'dangerously', url: 'http://localhost/', virtualConsole: vc, pretendToBeVisual: true,
  beforeParse(w) { w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })); } });
const w = dom.window;
setTimeout(() => {
  ok('the model page runs without script errors', errors.length === 0, errors);
  const G = e => w.eval(e);

  // Codex's case: 1 new customer a month, 0.5% churn, signups shrinking 0.5% a
  // month, everything else default, $4,947 a month of overhead (the second
  // setup: just you plus a part-time offshore developer).
  const overhead = G(`overheadTotal(OVERHEAD[1])`);
  ok('the second setup costs $4,947 a month', overhead === 4947, overhead);
  const b = JSON.parse(G(`(() => {
    const { rows, assumptions } = run({ newPerMonth: 1, churnPct: 0.5, signupGrowthPct: -0.5 });
    return JSON.stringify(breakEven(rows, ${overhead}, assumptions));
  })()`));
  ok('shrinking signups are no longer reported as never', b.month !== null && b.reachable !== false, b);
  ok('break-even lands in month 41', b.month === 41, b);
  ok('...and is marked as past the 36-month chart', b.beyondChart === true, b);

  // Whatever is reached inside the chart is still reported as before.
  const inside = JSON.parse(G(`(() => { const { rows, assumptions } = run({}); return JSON.stringify(breakEven(rows, overheadTotal(OVERHEAD[0]), assumptions)); })()`));
  ok('a break-even inside the chart is unchanged', inside.month && inside.month <= 36 && !inside.beyondChart, inside);

  // A case that is never reached says so with the horizon, not a guess.
  const never = JSON.parse(G(`(() => { const { rows, assumptions } = run({ newPerMonth: 1, churnPct: 5, signupGrowthPct: -3 }); return JSON.stringify(breakEven(rows, 1e7, assumptions)); })()`));
  ok('an unreachable target says "not within" the horizon', never.month === null && never.reachable === false && never.horizon === 240, never);

  // The table reads the same way on screen.
  G(`Object.assign(STATE, { newPerMonth: 1, churnPct: 0.5, signupGrowthPct: -0.5 }); try { render(); } catch (e) {}`);
  const table = (w.document.querySelector('#beTable') || {}).textContent || '';
  ok('the break-even table shows month 41 for that setup', /month 41/.test(table), table.slice(0, 300));
  ok('...and no longer says "signups are shrinking"', !/signups are shrinking/.test(table));

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
}, 500);
