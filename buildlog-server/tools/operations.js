/* ===========================================================================
   operations.js — run backup, restore drill and watchdog INSIDE the web
   service, on the same runtime that has the persistent disk mounted.

   Why in-process: on Render a persistent disk is attached to exactly one
   service. A Render cron job or background worker is a separate runtime with
   its own empty filesystem — it cannot read /var/data, so `node tools/backup.js`
   there would back up nothing (or fail). The only place that can take a
   consistent copy of the live SQLite file is the web service itself.

   What this module guarantees:

     · One job at a time. Never two backups, never a restore drill while a
       backup is vacuuming. Enforced in memory AND by a lock file on the data
       disk, so an old and a new instance overlapping during a deploy cannot
       both run.
     · Every job runs as a child process with a hard timeout. On timeout the
       whole process group is killed (restore-check boots its own throwaway
       server; that one must not be orphaned holding a port).
     · Outcomes persist in DATA_DIR/ops-schedule.json: last start, last
       finish, last success, consecutive failures. A restart neither re-runs
       a job that just succeeded nor forgets one that is overdue.
     · A failed job raises an alert. Alerts go into a persisted outbox and are
       only removed when a channel CONFIRMS delivery; a mail server that is
       down today gets the alert retried on the next tick, not lost.

   Pure scheduling decisions (isDue) are separate from I/O so they can be
   tested against a fake clock.
   =========================================================================== */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const HOUR = 3600000;
const MIN = 60000;

const envNum = (name, dflt) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};
const envHour = (name, dflt) => {
  if (process.env[name] === undefined || process.env[name] === '') return dflt;
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v >= 0 && v <= 23 ? v : dflt;
};

// ── job definitions ──────────────────────────────────────────────────────────
// intervalMs   how often it should succeed
// hourUtc      preferred start hour (quiet time); null = any time
// catchUpMs    overdue by this much past the interval → run regardless of hour
// retryMs      after a failure, wait this long before trying again
// timeoutMs    hard kill
// requires     another job that must have succeeded at least once first
function defaultJobs(toolsDir) {
  const tool = f => path.join(toolsDir, f);
  return [
    {
      id: 'backup',
      args: [tool('backup.js'), '--quiet'],
      intervalMs: envNum('OPS_BACKUP_INTERVAL_HOURS', 24) * HOUR,
      hourUtc: envHour('OPS_BACKUP_HOUR_UTC', 9),          // ≈ 3–4am US Central
      catchUpMs: 6 * HOUR,
      retryMs: envNum('OPS_RETRY_MINUTES', 60) * MIN,
      timeoutMs: envNum('OPS_BACKUP_TIMEOUT_MINUTES', 20) * MIN,
      urgent: false,
    },
    {
      id: 'restore-check',
      args: [tool('restore-check.js'), '--quiet'],
      intervalMs: envNum('OPS_RESTORE_INTERVAL_DAYS', 7) * 24 * HOUR,
      hourUtc: envHour('OPS_RESTORE_HOUR_UTC', 10),
      catchUpMs: 24 * HOUR,
      retryMs: envNum('OPS_RETRY_MINUTES', 60) * MIN,
      timeoutMs: envNum('OPS_RESTORE_TIMEOUT_MINUTES', 15) * MIN,
      requires: 'backup',
      urgent: true,
    },
    {
      id: 'watchdog',
      args: [tool('watchdog.js'), '--emit-json', '--quiet'],
      intervalMs: envNum('OPS_WATCHDOG_MINUTES', 15) * MIN,
      hourUtc: null,
      catchUpMs: 0,
      retryMs: envNum('OPS_WATCHDOG_MINUTES', 15) * MIN,
      timeoutMs: envNum('OPS_WATCHDOG_TIMEOUT_MINUTES', 2) * MIN,
      emitsAlerts: true,       // its stdout is a JSON list of alerts to deliver
      exitOneIsReport: true,   // exit 1 = "a health check failed", already in its alerts
      urgent: false,
    },
  ];
}

// ── the scheduling decision (pure) ──────────────────────────────────────────
function isDue(job, js, nowMs, opts = {}) {
  js = js || {};
  const startedAt = opts.startedAt || 0;
  const graceMs = opts.startupGraceMs || 0;
  if (nowMs - startedAt < graceMs) return { due: false, why: 'startup grace' };
  if (job.requires && !(opts.state && opts.state.jobs && opts.state.jobs[job.requires] &&
                        opts.state.jobs[job.requires].lastSuccess)) {
    return { due: false, why: `waiting for a first successful ${job.requires}` };
  }
  const lastOk = js.lastSuccess ? Date.parse(js.lastSuccess) : 0;
  const lastTry = js.lastFinish ? Date.parse(js.lastFinish) : 0;
  const sinceOk = nowMs - lastOk;
  if (sinceOk < job.intervalMs) return { due: false, why: 'recently succeeded' };
  if (js.lastResult && js.lastResult !== 'ok' && nowMs - lastTry < job.retryMs) {
    return { due: false, why: 'waiting to retry after failure' };
  }
  if (job.hourUtc === null || job.hourUtc === undefined) return { due: true, why: 'interval elapsed' };
  if (!lastOk) return { due: true, why: 'never succeeded' };
  if (new Date(nowMs).getUTCHours() === job.hourUtc) return { due: true, why: 'scheduled hour' };
  if (sinceOk >= job.intervalMs + job.catchUpMs) return { due: true, why: 'overdue, catching up' };
  return { due: false, why: `waiting for ${String(job.hourUtc).padStart(2, '0')}:00 UTC` };
}

// ── persisted state ─────────────────────────────────────────────────────────
function stateIO(dataDir) {
  const file = path.join(dataDir, 'ops-schedule.json');
  return {
    file,
    read() {
      try {
        const s = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { jobs: s.jobs || {}, outbox: Array.isArray(s.outbox) ? s.outbox : [], ...s };
      } catch (e) { return { jobs: {}, outbox: [] }; }
    },
    write(s) {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
      fs.renameSync(tmp, file);                     // never leave a half-written file
    },
  };
}

// ── cross-process lock ──────────────────────────────────────────────────────
// A plain O_EXCL file. Stale when its owner process is gone on this host, or
// when it is older than the longest job could possibly run.
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function lockIO(dataDir, maxAgeMs) {
  const file = path.join(dataDir, 'ops-job.lock');
  return {
    file,
    acquire(jobId) {
      fs.mkdirSync(dataDir, { recursive: true });
      const body = JSON.stringify({ pid: process.pid, host: os.hostname(), job: jobId,
                                    at: new Date().toISOString() });
      for (let attempt = 0; attempt < 2; attempt++) {
        try { fs.writeFileSync(file, body, { flag: 'wx' }); return true; }
        catch (e) {
          if (e.code !== 'EEXIST') throw e;
          let cur = null;
          try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (x) {}
          const age = cur && cur.at ? Date.now() - Date.parse(cur.at) : Infinity;
          const sameHost = cur && cur.host === os.hostname();
          const stale = !cur || age > maxAgeMs || (sameHost && !pidAlive(cur.pid));
          if (!stale) return false;
          try { fs.unlinkSync(file); } catch (x) {}
        }
      }
      return false;
    },
    release() {
      try {
        const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (cur.pid === process.pid) fs.unlinkSync(file);
      } catch (e) {}
    },
  };
}

// ── running one job ─────────────────────────────────────────────────────────
const TAIL = 4000;
function runChild(job, env, { onSpawn } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    let out = '', err = '', timedOut = false, settled = false;
    const child = spawn(process.execPath, job.args, {
      env, stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',      // own process group, so a timeout kills grandchildren too
    });
    if (onSpawn) onSpawn(child);
    const killGroup = sig => {
      try { if (process.platform !== 'win32') process.kill(-child.pid, sig); else child.kill(sig); }
      catch (e) { try { child.kill(sig); } catch (x) {} }
    };
    child.stdout.on('data', d => { out = (out + d).slice(-64000); });
    child.stderr.on('data', d => { err = (err + d).slice(-TAIL); });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 5000).unref();
    }, job.timeoutMs);
    const done = (code, signal, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Whatever happened, nothing from this job may outlive it.
      killGroup('SIGKILL');
      resolve({ code, signal, timedOut, spawnErr, out, err: err.slice(-TAIL), ms: Date.now() - started });
    };
    child.on('error', e => done(null, null, e));
    child.on('exit', (code, signal) => done(code, signal, null));
  });
}

// ── the scheduler ───────────────────────────────────────────────────────────
// alert(msg) must return a promise that RESOLVES only once delivery is
// confirmed and REJECTS otherwise. msg = { subject, text, urgent }.
function createOperations(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  const jobs = options.jobs || defaultJobs(options.toolsDir || __dirname);
  const channels = (options.channels || []).filter(c => c && typeof c.send === 'function');
  const now = options.now || (() => Date.now());
  const log = options.log || ((...a) => console.log('[ops]', ...a));
  const siteName = options.siteName || process.env.SITE_NAME || 'BuildLogger';
  const tickMs = options.tickMs || envNum('OPS_TICK_SECONDS', 60) * 1000;
  const startupGraceMs = options.startupGraceMs !== undefined ? options.startupGraceMs
    : envNum('OPS_STARTUP_GRACE_MINUTES', 5) * MIN;
  const outboxMax = options.outboxMax || 50;
  const childEnv = { ...process.env, ...(options.env || {}), DATA_DIR: dataDir, OPS_SCHEDULER: 'off' };

  const io = stateIO(dataDir);
  const maxJob = Math.max(...jobs.map(j => j.timeoutMs));
  const lock = lockIO(dataDir, maxJob + 2 * MIN);
  const startedAt = now();

  let running = null;        // { job, child }
  let ticking = null;        // the in-flight tick promise
  let timer = null;
  let stopped = false;

  function enqueue(state, msg) {
    const item = { id: `${now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date(now()).toISOString(),
                   subject: msg.subject, text: msg.text, urgent: !!msg.urgent, attempts: 0, lastError: null };
    state.outbox.push(item);
    // Bounded: a week of an unreachable mail server must not grow the file
    // forever. Drop the oldest non-urgent first, and say that we did.
    while (state.outbox.length > outboxMax) {
      const i = state.outbox.findIndex(x => !x.urgent);
      state.outbox.splice(i >= 0 ? i : 0, 1);
      state.droppedAlerts = (state.droppedAlerts || 0) + 1;
    }
  }

  async function flushOutbox(state) {
    if (!state.outbox.length) return;
    if (!channels.length) {
      state.alertChannel = 'none';
      return;
    }
    state.alertChannel = channels.map(c => c.name).join('+');
    const remaining = [];
    for (const item of state.outbox) {
      const errors = [];
      let delivered = false;
      for (const ch of channels) {
        try {
          await ch.send({ subject: item.subject, text: item.text, urgent: item.urgent });
          delivered = true;
        } catch (e) { errors.push(`${ch.name}: ${(e && e.message) || e}`); }
      }
      if (delivered) {
        state.lastAlertDelivered = new Date(now()).toISOString();
        if (errors.length) state.lastAlertError = errors.join('; ');
      } else {
        item.attempts++;
        item.lastError = errors.join('; ');
        state.lastAlertError = item.lastError;
        remaining.push(item);
      }
    }
    state.outbox = remaining;
  }

  async function runJob(job, state) {
    const js = state.jobs[job.id] = state.jobs[job.id] || {};
    js.lastStart = new Date(now()).toISOString();
    io.write(state);
    log(`running ${job.id}`);
    const r = await runChild(job, childEnv, { onSpawn: child => { running = { job, child }; } });
    running = null;
    js.lastFinish = new Date(now()).toISOString();
    js.lastDurationMs = r.ms;

    let alerts = [];
    if (job.emitsAlerts && r.out) {
      try {
        const parsed = JSON.parse(r.out.trim().split('\n').filter(Boolean).pop());
        if (Array.isArray(parsed.alerts)) alerts = parsed.alerts;
      } catch (e) { /* not JSON — treated as a failure below if the exit code says so */ }
    }

    const okExit = r.code === 0 || (job.exitOneIsReport && r.code === 1 && !r.timedOut);
    if (okExit && !r.spawnErr && !r.timedOut) {
      js.lastResult = 'ok';
      js.lastSuccess = js.lastFinish;
      js.lastError = null;
      const wasFailing = js.consecutiveFailures > 0;
      js.consecutiveFailures = 0;
      if (wasFailing && !job.emitsAlerts) {
        enqueue(state, { subject: `${siteName}: ${job.id} recovered`,
                         text: `The scheduled ${job.id} succeeded again at ${js.lastFinish}.` });
      }
      log(`${job.id} ok in ${(r.ms / 1000).toFixed(1)}s`);
    } else {
      const why = r.timedOut ? `timed out after ${Math.round(job.timeoutMs / 1000)}s and was killed`
        : r.spawnErr ? `could not start: ${r.spawnErr.message}`
        : r.signal ? `killed by ${r.signal}` : `exited with code ${r.code}`;
      js.lastResult = r.timedOut ? 'timeout' : 'failed';
      js.lastError = why;
      js.consecutiveFailures = (js.consecutiveFailures || 0) + 1;
      log(`${job.id} FAILED: ${why}`);
      const lastOk = js.lastSuccess ? `Last success: ${js.lastSuccess}.` : 'It has never succeeded.';
      enqueue(state, {
        subject: `${siteName}: scheduled ${job.id} FAILED`,
        urgent: job.urgent || js.consecutiveFailures >= 3,
        text: `The scheduled ${job.id} ${why} (failure ${js.consecutiveFailures} in a row). ${lastOk}\n\n` +
              `Last output:\n${(r.err || r.out || '(none)').trim().slice(-1500)}\n\n` +
              (REMEDY[job.id] || ''),
      });
    }
    for (const a of alerts) {
      if (a && a.title) enqueue(state, { subject: a.title, text: a.body || '', urgent: !!a.urgent });
    }
    io.write(state);
  }

  async function tick() {
    if (stopped) return { ran: [] };
    if (ticking) return { ran: [], skipped: 'tick already in progress' };
    ticking = (async () => {
      const ran = [];
      const state = io.read();
      for (const job of jobs) {
        if (stopped) break;
        const d = isDue(job, state.jobs[job.id], now(), { state, startedAt, startupGraceMs });
        if (!d.due) continue;
        if (!lock.acquire(job.id)) { log(`${job.id} due but another process holds the job lock`); break; }
        try { await runJob(job, state); ran.push(job.id); }
        finally { lock.release(); }
      }
      await flushOutbox(state);
      state.lastTick = new Date(now()).toISOString();
      io.write(state);
      return { ran };
    })();
    try { return await ticking; }
    catch (e) { log('tick failed: ' + ((e && e.stack) || e)); return { ran: [], error: e }; }
    finally { ticking = null; }
  }

  function start() {
    if (timer || stopped) return api;
    timer = setInterval(() => { tick(); }, tickMs);
    if (timer.unref) timer.unref();
    setTimeout(() => { if (!stopped) tick(); }, Math.min(tickMs, 5000)).unref();
    log(`scheduler on: ${jobs.map(j => j.id).join(', ')}; alerts via ${channels.map(c => c.name).join('+') || 'NOTHING (no channel configured)'}`);
    return api;
  }

  async function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (running && running.child) {
      try { process.kill(-running.child.pid, 'SIGTERM'); } catch (e) { try { running.child.kill('SIGTERM'); } catch (x) {} }
    }
    if (ticking) { try { await ticking; } catch (e) {} }
    lock.release();
  }

  // For /api/health: a warning the external keyword monitor and the watchdog
  // both see. Never 'fail' — an ops problem is not a customer outage.
  function healthCheck() {
    const s = io.read();
    const problems = [];
    for (const job of jobs) {
      const js = s.jobs[job.id] || {};
      if (js.lastResult && js.lastResult !== 'ok') problems.push(`${job.id} ${js.lastError}`);
      else if (js.lastSuccess && now() - Date.parse(js.lastSuccess) > job.intervalMs + job.catchUpMs + 2 * job.retryMs) {
        problems.push(`${job.id} overdue since ${js.lastSuccess}`);
      }
    }
    if (s.outbox.length) {
      problems.push(`${s.outbox.length} alert(s) not delivered` +
                    (channels.length ? ` (${s.lastAlertError || 'delivery failing'})` : ' — no alert channel configured'));
    }
    if (!channels.length) problems.push('no alert channel configured (set NTFY_TOPIC, or wire email alerts)');
    return problems.length
      ? { name: 'scheduler', level: 'warn', urgent: s.outbox.some(x => x.urgent), detail: problems.join('; ') }
      : { name: 'scheduler', level: 'ok', detail: `last tick ${s.lastTick || 'pending'}` };
  }

  const api = { start, stop, tick, healthCheck, state: () => io.read(), jobs, dataDir };
  return api;
}

const REMEDY = {
  'backup': 'Read the output above. Usual causes: R2 credentials missing or rotated, or the disk is full. ' +
            'Render Shell: node tools/backup.js',
  'restore-check': 'The newest backup may not be restorable. Treat as urgent. Render Shell: ' +
                   'node tools/backup.js && node tools/restore-check.js',
  'watchdog': 'The watchdog could not finish. Render Shell: node tools/watchdog.js',
};

// ntfy channel: resolves only on a 2xx from the server.
function ntfyChannel({ topic = process.env.NTFY_TOPIC, base = process.env.NTFY_URL || 'https://ntfy.sh',
                       clickUrl = process.env.PUBLIC_URL, fetchImpl = globalThis.fetch } = {}) {
  if (!topic) return null;
  base = String(base).replace(/\/+$/, '');
  return {
    name: 'ntfy',
    async send({ subject, text, urgent }) {
      const res = await fetchImpl(`${base}/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: { Title: String(subject).replace(/[^\x20-\x7e]/g, '-'),
                   Priority: urgent ? 'urgent' : 'high', Tags: urgent ? 'rotating_light' : 'warning',
                   ...(clickUrl ? { Click: String(clickUrl).replace(/\/+$/, '') } : {}) },
        body: text,
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error('ntfy HTTP ' + res.status);
    },
  };
}

module.exports = { createOperations, defaultJobs, isDue, runChild, lockIO, stateIO, ntfyChannel, REMEDY };
