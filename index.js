'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  return {
    read(filters = {}) {
      const next = new Map();
      let bytesRead = 0;
      for (const file of new Set(roots.flatMap(findLogs))) {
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
      const result = summarize([...next.values()].map(entry => entry.events), {
        ...options, since: filters.since ?? options.since, until: filters.until ?? options.until,
      });
      result.scan = { files: next.size, bytesRead };
      if (options.monitor) {
        result.routing = runtime ? runtime.read(filters) : { sources: {}, daily: [], excluded: 'project' };
      }
      return result;
    },
  };
}

function readUsage(options) {
  return createMonitor(options).read();
}

module.exports = { readUsage, createMonitor, readUsageLog, summarize, createRoutingMonitor, modelOverview,
  ...require('./lib/pricing') };
