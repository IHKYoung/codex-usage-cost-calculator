'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readUsageArchive } = require('./lib/archive');
const { findLogs, readUsageLog } = require('./lib/log');
const { summarize } = require('./lib/usage');
const { createRoutingMonitor } = require('./lib/runtime');
const { modelOverview } = require('./lib/overview');

// A watch process keeps only selected metadata and offsets in memory.
function createMonitor(options = {}) {
  const home = options.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const roots = Array.isArray(home) ? home : [home];
  const runtime = options.monitor && !options.project ? createRoutingMonitor(options) : null;
  let previous = new Map();
  let archives = new Map();
  async function readWithArchives(filters = {}) {
    let bytesRead = 0;
    const next = new Map();
    for (const file of new Set(roots.flatMap(root => findLogs(root, '.jsonl.zst')))) {
      if (fs.existsSync(file.slice(0, -4))) continue;
      const stat = fs.statSync(file);
      const last = archives.get(file);
      const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(':');
      if (key === last?.key) next.set(file, last);
      else {
        const { events } = await readUsageArchive(file, { includeCwd: !!options.project });
        next.set(file, { key, events });
        bytesRead += stat.size;
      }
    }
    archives = next;
    return collect(filters, next, bytesRead);
  }
  function collect(filters, archived, bytesRead) {
    const next = new Map();
    for (const file of new Set(roots.flatMap(root => findLogs(root)))) {
      let stat;
      try { stat = fs.statSync(file); }
      catch (err) { if (err.code === 'ENOENT') continue; throw err; }
      const last = previous.get(file);
      if (last && last.dev === stat.dev && last.ino === stat.ino
          && last.size === stat.size && last.mtimeMs === stat.mtimeMs) {
        next.set(file, last);
        continue;
      }
      const append = last && last.dev === stat.dev && last.ino === stat.ino && last.size < stat.size;
      const offset = append ? last.offset : 0;
      const { events, offset: cursor } = readUsageLog(file, { offset, end: stat.size, includeCwd: !!options.project });
      bytesRead += stat.size - offset;
      next.set(file, { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, offset: cursor,
        events: append ? last.events.concat(events) : events });
    }
    previous = next;
    const result = summarize([...next.values(), ...archived.values()].map(entry => entry.events), {
      ...options, trace: options.trace ?? !!options.monitor, since: filters.since ?? options.since, until: filters.until ?? options.until,
    });
    result.scan = { files: next.size + archived.size, bytesRead };
    if (options.monitor) {
      result.routing = runtime ? runtime.read({ ...filters, notices: result.notices }) : { sources: {}, daily: [], excluded: 'project' };
    }
    return result;
  }
  return { read: (filters = {}) => collect(filters, new Map(), 0), readWithArchives };
}

function readUsage(options) {
  return createMonitor(options).read();
}

module.exports = { readUsageArchive, readUsage, createMonitor, readUsageLog, summarize, createRoutingMonitor, modelOverview,
  ...require('./lib/pricing') };
