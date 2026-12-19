#!/usr/bin/env node
/* ===========================================================================
   restore-apply.js — put a verified backup in place of the live database,
   keeping every byte of what was there.

   This is the only tool here that changes live data, so it is fenced in:

     · Refuses unless tools/maintenance-server.js is running on this host
       (DATA_DIR/MAINTENANCE, live pid) — i.e. nothing is writing.
     · Refuses a candidate that fails PRAGMA integrity_check or lacks the
       tables the server needs.
     · Without --confirm it only prints what it would do.
     · Never deletes. The live buildlog.db and its -wal/-shm sidecars are
       MOVED into DATA_DIR/pre-restore-<time>/ (same disk, so this is a
       rename, not a copy that could run out of space half way). The WAL must
       not stay beside the restored file: SQLite would replay it into a
       database it does not belong to.

   Usage (Render Shell, with the service in maintenance):

     node tools/restore-check.js --key backups/buildlog-…Z.db.gz --keep
         → prints "kept /tmp/buildlog-restore-XXXX"
     node tools/restore-apply.js --from /tmp/buildlog-restore-XXXX/buildlog.db
         → dry run: shows the plan
     node tools/restore-apply.js --from /tmp/buildlog-restore-XXXX/buildlog.db --confirm

   Undo: move the files from pre-restore-<time>/ back, still in maintenance.
   =========================================================================== */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const REQUIRED_TABLES = ['accounts', 'states', 'sessions', 'blobs', 'invites', 'members'];

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function checkCandidate(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, why: 'no candidate file at ' + file };
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); }
  catch (e) { return { ok: false, why: 'SQLite will not open it: ' + e.message }; }
  try {
    const r = db.prepare('PRAGMA integrity_check').all();
    const v = r[0] && (r[0].integrity_check || Object.values(r[0])[0]);
    if (String(v).toLowerCase() !== 'ok') return { ok: false, why: 'integrity_check: ' + JSON.stringify(r).slice(0, 200) };
    const tables = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(x => x.name));
    const missing = REQUIRED_TABLES.filter(t => !tables.has(t));
    if (missing.length) return { ok: false, why: 'missing tables: ' + missing.join(', ') };
    const accounts = db.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    return { ok: true, accounts };
  } catch (e) {
    return { ok: false, why: e.message };
  } finally { try { db.close(); } catch (e) {} }
}

function maintenanceHeld(dataDir) {
  const lock = path.join(dataDir, 'MAINTENANCE');
  let cur;
  try { cur = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch (e) { return { ok: false, why: 'no maintenance lock at ' + lock }; }
  if (cur.host !== os.hostname()) return { ok: false, why: `maintenance lock belongs to host ${cur.host}, not this one` };
  if (!pidAlive(cur.pid)) return { ok: false, why: `maintenance lock is stale (pid ${cur.pid} is not running)` };
  return { ok: true, since: cur.since };
}

const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-');

function applyRestore({ dataDir, from, confirm, log = console.log }) {
  dataDir = path.resolve(dataDir);
  const live = path.join(dataDir, 'buildlog.db');
  const m = maintenanceHeld(dataDir);
  if (!m.ok) return { ok: false, step: 'writers', why: m.why +
    '. Switch the Start Command to `node tools/maintenance-server.js` and deploy first.' };
  const c = checkCandidate(from);
  if (!c.ok) return { ok: false, step: 'candidate', why: c.why };
  if (path.resolve(from) === live) return { ok: false, step: 'candidate', why: 'candidate is the live database' };

  const keepDir = path.join(dataDir, 'pre-restore-' + stampNow());
  const moves = ['', '-wal', '-shm', '-journal']
    .map(sfx => live + sfx).filter(f => fs.existsSync(f))
    .map(f => ({ from: f, to: path.join(keepDir, path.basename(f)) }));
  const plan = { keepDir, moves, place: { from: path.resolve(from), to: live }, accounts: c.accounts };

  log(`candidate  ${plan.place.from}  (integrity ok, ${c.accounts} accounts)`);
  for (const mv of moves) log(`preserve   ${mv.from} → ${mv.to}`);
  log(`place      → ${live}`);
  if (!confirm) { log('\ndry run — nothing changed. Add --confirm to apply.'); return { ok: true, dryRun: true, plan }; }

  // Stage the candidate on the same disk first, so the final step is a rename.
  const incoming = path.join(dataDir, '.restore-incoming.db');
  fs.copyFileSync(plan.place.from, incoming);
  const fd = fs.openSync(incoming, 'r'); fs.fsyncSync(fd); fs.closeSync(fd);
  const staged = checkCandidate(incoming);
  if (!staged.ok) { fs.unlinkSync(incoming); return { ok: false, step: 'stage', why: staged.why }; }

  fs.mkdirSync(keepDir, { recursive: true });
  for (const mv of moves) fs.renameSync(mv.from, mv.to);
  fs.renameSync(incoming, live);

  const after = checkCandidate(live);
  const entry = { at: new Date().toISOString(), from: plan.place.from, preserved: keepDir,
                  accounts: c.accounts, verified: after.ok };
  try {
    const f = path.join(dataDir, 'restore-log.json');
    let arr = []; try { arr = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    arr.push(entry); fs.writeFileSync(f, JSON.stringify(arr, null, 2));
  } catch (e) {}
  if (!after.ok) return { ok: false, step: 'verify', why: after.why, plan };
  log(`\ndone. Previous files kept in ${keepDir}. Set the Start Command back to \`node server.js\` and deploy.`);
  return { ok: true, plan };
}

module.exports = { applyRestore, checkCandidate, maintenanceHeld, REQUIRED_TABLES };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--from');
  const from = i >= 0 ? argv[i + 1] : null;
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  if (!from) { console.error('usage: node tools/restore-apply.js --from <restored buildlog.db> [--confirm]'); process.exit(2); }
  const r = applyRestore({ dataDir, from, confirm: argv.includes('--confirm') });
  if (!r.ok) {
    console.error(r.step === 'verify'
      ? `\nFAILED after placing the file (${r.why}). The previous files are in ${r.plan.keepDir} — move them back.`
      : `\nREFUSED (${r.step}): ${r.why}\nNothing was changed.`);
    process.exit(1);
  }
  process.exit(0);
}
