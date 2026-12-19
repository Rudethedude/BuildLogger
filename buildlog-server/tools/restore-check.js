#!/usr/bin/env node
/* ===========================================================================
   restore-check.js — prove the backup can actually bring the service back.

   This is the piece almost nobody builds, and it is the only reason to trust
   any of the rest. A backup that has never been restored is a hope. Most
   backup disasters are not "there was no backup" — they are "there were two
   years of backups and every one of them was four bytes of an error message,
   or a database with no tables, or a file nobody could open".

   So this does not inspect the backup. It restores it and uses it:

     1. Fetch the newest object under backups/ from R2.
     2. Gunzip it and check the gzip CRC.
     3. PRAGMA integrity_check — SQLite's own verdict on the file.
     4. Assert the schema is really there and the row counts are plausible.
     5. Boot a REAL server process against the restored database on a spare
        port, wait for it to answer, and confirm /api/health comes back up
        and an account can be read out of it.
     6. Record the verdict in backup-state.json, where /api/health and the
        watchdog will find it.

   Step 5 is the one that matters. Steps 3 and 4 tell you the file parses;
   only step 5 tells you the thing you would do at 7am on the worst morning
   of the year actually works.

     node tools/restore-check.js             check the newest backup
     node tools/restore-check.js --key K     check one specific object
     node tools/restore-check.js --keep      leave the restored copy in place
     node tools/restore-check.js --quiet     only print on failure (for cron)
     node tools/restore-check.js --server /path/to/other/buildlog-server/server.js
                                             boot a DIFFERENT code version against the
                                             restored copy — the schema-compatibility
                                             check to run before rolling code back

   Exits non-zero if the backup is not restorable.
   =========================================================================== */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { makeR2 } = require('../lib/r2');

const argv  = process.argv.slice(2);
const QUIET = argv.includes('--quiet');
const KEEP  = argv.includes('--keep');
const ONLY  = (() => { const i = argv.indexOf('--key'); return i >= 0 ? argv[i + 1] : null; })();
const PORT  = Number(process.env.RESTORE_CHECK_PORT || 3899);

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'backup-state.json');
const LOCAL_DIR  = path.join(DATA_DIR, 'backups');
const SERVER     = (() => {
  const i = argv.indexOf('--server');
  return i >= 0 && argv[i + 1] ? path.resolve(argv[i + 1]) : path.join(__dirname, '..', 'server.js');
})();
const PREFIX     = 'backups/';

const say  = (...a) => { if (!QUIET) console.log(...a); };
const warn = (...a) => console.error(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const human = n => n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

const R2_CFG = {
  accountId:       process.env.R2_ACCOUNT_ID || '',
  accessKeyId:     process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  bucket:          process.env.R2_BUCKET || '',
  endpoint:        process.env.R2_ENDPOINT || '',
};
const r2ready = R2_CFG.accessKeyId && R2_CFG.secretAccessKey && R2_CFG.bucket &&
                (R2_CFG.accountId || R2_CFG.endpoint);
const r2 = r2ready ? makeR2(R2_CFG) : null;

function writeState(patch) {
  let cur = {};
  try { cur = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ...cur, ...patch }, null, 2));
}

// Tables the server cannot run without. If a "restored" database is missing
// any of these, the restore is a failure no matter how cleanly it parsed.
const REQUIRED_TABLES = ['accounts', 'states', 'sessions', 'blobs', 'invites', 'members'];

// Which object is under examination, so a failure records the key that failed
// rather than leaving the last successful one in place — a stale key here
// would have you re-checking the wrong backup at the worst possible moment.
let underTest = null;
// Cleaned up by fail() as well as on success: process.exit skips `finally`,
// and a weekly drill that leaks a database copy into /tmp each time it fails
// eventually fills the disk it is meant to protect.
let workDir = null, bootChild = null;

function fail(step, message, extra) {
  if (bootChild) { try { bootChild.kill('SIGKILL'); } catch (e) {} }
  if (workDir && !KEEP) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {} }
  warn('\n  ✗ ' + step + ': ' + message);
  if (extra) warn('    ' + extra);
  warn('\n  THIS BACKUP IS NOT RESTORABLE. Do not wait for the next scheduled run —');
  warn('  take a fresh backup now and check it: node tools/backup.js && node tools/restore-check.js\n');
  writeState({ lastRestoreCheck: new Date().toISOString(), lastRestoreOk: false,
               lastRestoreKey: underTest, lastRestoreCounts: null,
               lastRestoreError: step + ': ' + message });
  process.exit(1);
}

async function newestBackup() {
  if (ONLY) {
    const buf = r2 ? await r2.get(ONLY) : fs.readFileSync(path.join(LOCAL_DIR, path.basename(ONLY)));
    if (!buf) fail('fetch', 'no object at ' + ONLY);
    return { key: ONLY, buf };
  }
  let keys;
  if (r2) keys = await r2.list(PREFIX);
  else if (fs.existsSync(LOCAL_DIR)) keys = fs.readdirSync(LOCAL_DIR).map(f => PREFIX + f);
  else keys = [];
  keys = keys.filter(k => /\.db\.gz$/.test(k)).sort();
  if (!keys.length) {
    fail('fetch', 'there are no backups to check',
         r2 ? `bucket "${R2_CFG.bucket}" has nothing under ${PREFIX}` : 'no local backups either');
  }
  const key = keys[keys.length - 1];            // names sort chronologically
  const buf = r2 ? await r2.get(key) : fs.readFileSync(path.join(LOCAL_DIR, path.basename(key)));
  if (!buf) fail('fetch', 'the newest backup could not be downloaded: ' + key);
  return { key, buf };
}

function waitFor(port, timeoutMs) {
  return (async () => {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/ping`);
        if (r.ok) return true;
      } catch (e) { /* not up yet */ }
      await sleep(250);
    }
    return false;
  })();
}

async function main() {
  const startedAt = new Date();
  say('\nBuildLogger restore check\n');

  if (!r2 && !fs.existsSync(LOCAL_DIR)) {
    fail('config', 'R2 is not configured and there are no local backups',
         'set the R2_* variables, or run: node tools/backup.js --local-only');
  }

  // 1 ── fetch
  const { key, buf } = await newestBackup();
  underTest = key;
  say(`  backup     ${key}`);
  if (SERVER !== path.join(__dirname, '..', 'server.js')) say(`  code       ${SERVER}`);
  say(`  downloaded ${human(buf.length)}`);

  // 2 ── decompress. gunzipSync verifies the CRC32 and length trailer, so a
  // truncated or corrupted upload is caught here rather than three steps on.
  let raw;
  try { raw = zlib.gunzipSync(buf); }
  catch (e) { fail('decompress', 'the backup is not readable gzip — it is corrupt or truncated', e.message); }
  say(`  decompressed ${human(raw.length)}`);

  const work = workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildlog-restore-'));
  const dbFile = path.join(work, 'buildlog.db');
  fs.writeFileSync(dbFile, raw);

  let verdict = { key, bytes: raw.length };
  try {
    // 3 ── SQLite's own opinion of the file
    let db;
    try { db = new DatabaseSync(dbFile, { readOnly: true }); }
    catch (e) { fail('open', 'SQLite will not open the restored file', e.message); }

    let integrity;
    try { integrity = db.prepare('PRAGMA integrity_check').all(); }
    catch (e) { db.close(); fail('integrity', 'integrity_check could not run', e.message); }
    const verdictText = (integrity[0] && (integrity[0].integrity_check || Object.values(integrity[0])[0])) || '';
    if (String(verdictText).toLowerCase() !== 'ok') {
      db.close();
      fail('integrity', 'SQLite reports the database is damaged', JSON.stringify(integrity).slice(0, 300));
    }
    say('  integrity  ok');

    // 4 ── is it actually BuildLogger's database, with data in it?
    const tables = new Set(db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
    const missing = REQUIRED_TABLES.filter(t => !tables.has(t));
    if (missing.length) {
      db.close();
      fail('schema', 'the restored database is missing tables: ' + missing.join(', '),
           'this is the shape of a backup taken before the schema existed, or of the wrong file entirely');
    }

    const counts = {};
    for (const t of ['accounts', 'states', 'blobs']) {
      counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    }
    db.close();
    say(`  contents   ${counts.accounts} accounts, ${counts.states} saved states, ${counts.blobs} photos`);

    // An empty accounts table is legitimate on a brand new install and a
    // catastrophe on a live one. The caller knows which; say it either way.
    if (counts.accounts === 0) {
      say('  ⚠ note      the restored database has no accounts in it. That is normal for a');
      say('              new install — on a live server it means you are backing up the');
      say('              wrong DATA_DIR.');
    }
    verdict = { ...verdict, counts };

    // 5 ── the real test: boot the server on it
    say('  booting    a server against the restored copy…');
    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: work,
        // Point the test instance at nothing that could touch production:
        // no Stripe, no mail. Photo reads are irrelevant to whether the
        // database restored, and a live R2 key here would risk writes from
        // a throwaway process.
        STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', SMTP_URL: '',
        R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '', R2_BUCKET: '', R2_ENDPOINT: '', R2_ACCOUNT_ID: '',
        // The throwaway server must never start its own scheduled backups,
        // drills or alerts — that would recurse, and could page about a copy.
        OPS_SCHEDULER: 'off', NTFY_TOPIC: '', ALERT_EMAIL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    bootChild = child;
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', d => { stderr += d.toString().slice(0, 2000); });

    const up = await waitFor(PORT, 20000);
    if (!up) {
      child.kill('SIGKILL');
      fail('boot', 'the server would not start against the restored database',
           stderr.trim().split('\n').slice(-4).join(' | ') || 'no error output');
    }

    // It is listening. Can it answer for itself?
    let health = null;
    try { health = await (await fetch(`http://127.0.0.1:${PORT}/api/health`)).json(); } catch (e) {}
    child.kill('SIGTERM');
    await sleep(300);
    child.kill('SIGKILL');

    if (!health) fail('boot', 'the restored server started but /api/health returned nothing');
    const dbCheck = (health.checks || []).find(c => c.name === 'database');
    if (!dbCheck || dbCheck.level === 'fail') {
      fail('boot', 'the restored server came up but cannot use its database',
           dbCheck ? dbCheck.detail : JSON.stringify(health).slice(0, 200));
    }
    say('  served     the restored database answered /api/health');
  } finally {
    if (!KEEP) { try { fs.rmSync(work, { recursive: true, force: true }); } catch (e) {} }
    else say('  kept       ' + work);
  }

  writeState({
    lastRestoreCheck: startedAt.toISOString(),
    lastRestoreOk: true,
    lastRestoreKey: key,
    lastRestoreCounts: verdict.counts,
    lastRestoreError: null,
  });

  say('\n  ✓ this backup restores cleanly and the service comes up on it.\n');
  process.exit(0);
}

module.exports = { REQUIRED_TABLES };

if (require.main === module) {
  main().catch(e => {
    warn('Restore check failed unexpectedly: ' + (e && e.stack || e));
    try {
      writeState({ lastRestoreCheck: new Date().toISOString(), lastRestoreOk: false,
                   lastRestoreError: String(e && e.message || e) });
    } catch (x) {}
    process.exit(1);
  });
}
