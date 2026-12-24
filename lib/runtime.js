'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLines } = require('./log');
const { traceMessage, parseRuntimeLine, summarizeRouting } = require('./routing');

function logFiles(dir, jsonl, files = []) {
  if (!fs.existsSync(dir)) return files;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) logFiles(file, jsonl, files);
    if (item.isFile() && (item.name.endsWith('.log') || (jsonl && item.name.endsWith('.jsonl')))) files.push(file);
  }
  return files;
}

// Use the bundled read-only SQLite interface when available. Avoid loading
// prompts or entire trace rows. The versioned feedback database is optional.
function readDatabase(file, cursor, add) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    const end = db.prepare('SELECT max(id) AS last FROM logs').get().last || 0;
    const first = db.prepare('SELECT ts FROM logs ORDER BY ts, ts_nanos, id LIMIT 1').get()?.ts;
    const last = db.prepare('SELECT ts FROM logs ORDER BY ts DESC, ts_nanos DESC, id DESC LIMIT 1').get()?.ts;
    const start = cursor > end ? 0 : cursor;
    if (end > start) {
      const sql = "SELECT ts, ts_nanos, target, substr(feedback_log_body, -512) AS tail FROM logs " +
        "WHERE id > ? AND id <= ? AND (" +
        "(target IN ('codex_core::session','codex_core::session::turn') AND level IN ('INFO','WARN') " +
        "AND instr(feedback_log_body,'server reported model ') > 0) OR " +
        "(target = 'codex_app_server::outgoing_message' AND instr(feedback_log_body,'app-server event: model/rerouted') > 0))";
      for (const row of db.prepare(sql).iterate(start, end)) {
        const event = traceMessage(row.target, row.tail);
        if (event) add({ ...event, timestamp: new Date(row.ts * 1000 + Math.floor(row.ts_nanos / 1e6)).toISOString() });
      }
    }
    return { cursor: end, first, last };
  } finally { db.close(); }
}

function createRoutingMonitor(options = {}) {
  const home = options.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const homes = Array.isArray(home) ? home : [home];
  const roots = homes.map(h => ({ dir: path.join(h, 'log'), type: 'cli' }));
  if (options.runtimeDir) roots.push({ dir: options.runtimeDir, type: 'custom' });
  else if (process.platform === 'darwin' && homes.includes(path.join(os.homedir(), '.codex'))) {
    roots.push({ dir: path.join(os.homedir(), 'Library/Logs/com.openai.codex'), type: 'desktop' });
  }
  const files = new Map();
  const databases = new Map();
  // Duplicate files and a retained archive can contain the same observation.
  // Keep only normalized, allow-listed fields. Never expose paths, raw trace
  // text, conversation IDs or the rest of a notification.
  const entries = new Map();
  function add(event) {
    if (event) entries.set(JSON.stringify(event), event);
  }
  for (const event of options.history || []) add(event);
  return {
    snapshot: () => [...entries.values()],
    read({ since = options.since, until = options.until, trace = options.trace ?? !!options.monitor, notices = [] } = {}) {
      for (const notice of notices) {
        if (notice.kind !== 'rerouted') continue;
        add(parseRuntimeLine(JSON.stringify({ timestamp: notice.timestamp, method: 'model/rerouted',
          params: { fromModel: notice.from, toModel: notice.to, reason: notice.reason } })));
      }
      const sources = {};
      let bytesRead = 0;
      for (const { dir, type } of roots) {
        try {
          const logs = logFiles(dir, type === 'custom');
          if (logs.length) sources[type] ??= 'ok';
          for (const file of logs) {
            const stat = fs.statSync(file);
            const identity = stat.dev + ':' + stat.ino;
            const prev = files.get(file);
            const same = prev && prev.identity === identity;
            if (same && prev.size === stat.size && prev.mtime === stat.mtimeMs) continue;
            const offset = same && stat.size > prev.size ? prev.offset : 0;
            const { offset: cursor } = readLines(file, { offset, end: stat.size, maxBytes: 65536 }, raw => {
              if (raw.includes('ephemeral_generation_token_usage') || raw.includes('server reported model ')
                  || raw.includes('model/rerouted') || raw.includes('model_reroute')) {
                add(parseRuntimeLine(raw.toString('utf8').trim()));
              }
            });
            bytesRead += stat.size - offset;
            files.set(file, { identity, offset: cursor, size: stat.size, mtime: stat.mtimeMs });
          }
        } catch { sources[type] = 'unavailable'; }
      }
      let oldest, newest;
      for (const dir of homes) {
        try {
          if (!fs.existsSync(dir)) continue;
          const dbName = fs.readdirSync(dir, { withFileTypes: true })
            .filter(f => f.isFile() && /^logs_\d+\.sqlite$/.test(f.name))
            .map(f => f.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
          if (!dbName) continue;
          const file = path.join(dir, dbName);
          const stat = fs.statSync(file);
          const key = stat.dev + ':' + stat.ino;
          const result = readDatabase(file, databases.get(key) || 0, add);
          databases.set(key, result.cursor);
          sources.database ??= 'ok';
          if (result.first) oldest = Math.min(oldest ?? Infinity, result.first);
          if (result.last) newest = Math.max(newest ?? 0, result.last);
        } catch { sources.database = 'unavailable'; }
      }
      const timeline = [];
      if (trace) {
        const dates = new Intl.DateTimeFormat('sv-SE', { timeZone: options.timeZone,
          year: 'numeric', month: '2-digit', day: '2-digit' });
        for (const row of entries.values()) {
          const date = dates.format(Date.parse(row.timestamp));
          if ((!since || date >= since) && (!until || date <= until)) timeline.push({ ...row, date });
        }
      }
      return {
        ...(trace ? { trace: timeline } : {}),
        sources, bytesRead, observations: entries.size,
        databaseRange: oldest ? { start: new Date(oldest * 1000).toISOString(), end: new Date(newest * 1000).toISOString() } : null,
        daily: summarizeRouting(entries.values(), { since, until, timeZone: options.timeZone }),
      };
    },
  };
}

module.exports = { createRoutingMonitor };
