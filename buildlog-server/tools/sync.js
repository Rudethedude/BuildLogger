#!/usr/bin/env node
/* ===========================================================================
   sync.js — keep the BuildLogger deliverables consistent.

   BuildLogger ships as one app in three places, from one source page:

     buildlog-server/public/index.html   THE SOURCE — also the website
     buildlog-app/www/index.html         copy for the iOS and Android apps
                                         (then `npx cap sync` puts it in both)

   The office and the field crew use this same app; the separate crew app was
   retired in Dec 2026. Editing one copy and forgetting the other is the
   failure this script exists to prevent.

     node tools/sync.js            copy the source into every destination
     node tools/sync.js --check    report drift and exit non-zero, for CI
     node tools/sync.js --release  before a store build: also refuses unless
                                   the page points at an https server

   Layout assumed (siblings):
     <root>/buildlog-server/
     <root>/buildlog-app/
   Override the source with OWNER_SRC=/path/to/main.html.
   =========================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHECK = process.argv.includes('--check');
const RELEASE = process.argv.includes('--release');
const SERVER = path.resolve(__dirname, '..');
const ROOT = path.resolve(SERVER, '..');
const APP = path.join(ROOT, 'buildlog-app');

// The app source. In this repo it lives in the server's public dir; a working
// copy elsewhere can point at it with OWNER_SRC.
const OWNER_SRC = process.env.OWNER_SRC || path.join(SERVER, 'public', 'index.html');

const digest = s => crypto.createHash('md5').update(s).digest('hex').slice(0, 12);
const read = p => fs.readFileSync(p, 'utf8');

let problems = 0;
let changed = 0;
const ok   = m => console.log('  ✓ ' + m);
const bad  = m => { problems++; console.log('  ✗ ' + m); };
const wrote= m => { changed++; console.log('  → ' + m); };
const skip = m => console.log('  · ' + m);

function place(label, destPath, content, optional) {
  if (!fs.existsSync(path.dirname(destPath))) {
    if (optional) { skip(label + ' — not in this checkout'); return; }
    bad(label + ' — destination directory missing: ' + destPath);
    return;
  }
  const current = fs.existsSync(destPath) ? read(destPath) : null;
  if (current === content) { ok(label + '  [' + digest(content) + ']'); return; }
  if (CHECK) {
    bad(label + ' is out of date  (has ' + (current === null ? 'nothing' : digest(current)) +
        ', expected ' + digest(content) + ')');
    return;
  }
  fs.writeFileSync(destPath, content);
  wrote(label + '  [' + digest(content) + ']');
}

console.log(CHECK ? '\nChecking the app copies\n' : '\nSyncing the app copies\n');

if (!fs.existsSync(OWNER_SRC)) {
  console.error('App source not found: ' + OWNER_SRC);
  process.exit(2);
}

const owner = read(OWNER_SRC);

console.log('Build Logger  (source: ' + path.relative(ROOT, OWNER_SRC) + ')');
place('buildlog-server/public/index.html', path.join(SERVER, 'public', 'index.html'), owner);
place('buildlog-app/www/index.html',       path.join(APP, 'www', 'index.html'), owner, true);

// A store build that talks to no server runs as a local-only demo on every
// customer's phone. --release refuses to go on until the page has an address.
if (RELEASE) {
  console.log('\nRelease check');
  const ownerUrl = (owner.match(/const BUILDLOG_SERVER_URL = '([^']*)'/) || [])[1] || '';
  if (/^https:\/\/[^\s']+$/.test(ownerUrl)) ok('app server: ' + ownerUrl);
  else bad("the app has no https server — set const BUILDLOG_SERVER_URL in buildlog-server/public/index.html");
}

console.log('');
if (CHECK) {
  if (problems) {
    console.log(problems + ' problem' + (problems === 1 ? '' : 's') +
                '. Run `node tools/sync.js` and rebuild the apps.\n');
    process.exit(1);
  }
  console.log('Website, iOS and Android copies are in step.\n');
} else {
  console.log(changed
    ? changed + ' file' + (changed === 1 ? '' : 's') + ' updated. Run `npx cap sync` in buildlog-app.\n'
    : 'Everything was already in step.\n');
  if (problems) process.exit(1);
}
