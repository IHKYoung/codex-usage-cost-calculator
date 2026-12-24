'use strict';

const fs = require('node:fs');
const path = require('node:path');

const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'];

function pick(object, keys) {
  const result = {};
  for (const key of keys) {
    const value = object?.[key];
    if (typeof value === 'string' || Number.isSafeInteger(value)) result[key] = value;
  }
  return result;
}

// A quota observation is circumstantial evidence only. Do not copy account data.
function quotaSnapshot(raw) {
  if (!raw || (raw.limit_id != null && raw.limit_id !== 'codex')) return null;
  const result = {};
  for (const name of ['primary', 'secondary']) {
    const window = raw[name];
    const used = window?.used_percent;
    if (!Number.isFinite(used) || used < 0 || used > 100) continue;
    result[name] = { used_percent: used };
    for (const key of ['window_minutes', 'resets_at']) {
      if (Number.isSafeInteger(window[key]) && window[key] > 0) result[name][key] = window[key];
    }
  }
  if (raw.reached === true || (typeof raw.rate_limit_reached_type === 'string' && raw.rate_limit_reached_type)) {
    result.reached = true;
  }
  return Object.keys(result).length ? result : null;
}

function effort(value) {
  return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value) ? value : null;
}

// Only retain metadata needed for accounting. Never persist raw lines or tool content.
function compact(record, includeCwd = false) {
  const p = record?.payload;
  if (!p || typeof p !== 'object') return null;
  const event = pick(record, ['type', 'timestamp', 'ordinal']);
  const cwd = includeCwd ? ['cwd'] : [];
  switch (record.type) {
    case 'session_meta':
      event.payload = pick(p, ['id', 'session_id', 'forked_from_id', 'forked_from_ordinal_exclusive',
        'subagent_history_start_ordinal', 'thread_source', ...cwd]);
      break;
    case 'turn_context':
      event.payload = pick(p, ['turn_id', 'model', 'service_tier', ...cwd]);
      if (effort(p.effort)) event.payload.effort = p.effort;
      break;
    case 'token_usage_record':
      event.payload = { ...pick(p, ['response_id', 'thread_id', 'turn_id', 'model', 'service_tier']),
        usage: pick(p.usage, fields) };
      break;
    case 'compacted':
      if (!p.compaction_response_id) return null;
      event.payload = pick(p, ['compaction_response_id']);
      break;
    case 'event_msg':
      if (p.type === 'token_count') {
        const info = {};
        for (const key of ['total_token_usage', 'last_token_usage']) {
          if (p.info?.[key]) info[key] = pick(p.info[key], fields);
        }
        event.payload = { ...pick(p, ['type', 'turn_id', 'model', 'response_id']), info };
        const quota = quotaSnapshot(p.rate_limits);
        if (quota) event.payload.rate_limits = quota;
      } else if (p.type === 'error' && ['usage_limit_exceeded', 'usageLimitExceeded'].includes(p.codex_error_info)) {
        event.payload = { type: 'error', codex_error_info: 'usage_limit_exceeded' };
      } else if (p.type === 'model_reroute') {
        event.payload = pick(p, ['type', 'from_model', 'to_model']);
        if (['high_risk_cyber_activity', 'highRiskCyberActivity'].includes(p.reason)) {
          event.payload.reason = 'high_risk_cyber_activity';
        }
      } else if (p.type === 'thread_settings_applied') {
        event.payload = { type: p.type, thread_settings: pick(p.thread_settings, ['model', 'service_tier']) };
        const level = effort(p.thread_settings?.reasoning_effort);
        if (level) event.payload.thread_settings.reasoning_effort = level;
      } else if (p.type === 'task_started') {
        event.payload = pick(p, ['type', 'turn_id']);
      } else return null;
      break;
    default: return null;
  }
  return event;
}

// Read only complete lines. In particular a partial UTF-8 character never moves the cursor.
// Skip long response items by their envelope before decoding embedded images or text.
function readUsageLog(file, { offset = 0, end = fs.statSync(file).size, includeCwd = false } = {}) {
  const events = [];
  const progress = readLines(file, { offset, end, skipResponses: true }, (raw, cursor) => {
    const text = raw.toString('utf8').trim();
    if (!text) return;
    let parsed;
    try { parsed = JSON.parse(text); }
    catch { throw new Error('Invalid JSONL at byte ' + cursor + '.'); }
    const event = compact(parsed, includeCwd);
    if (event) events.push(event);
  });
  return { events, ...progress };
}

function readLines(file, { offset, end, skipResponses = false, maxBytes = Infinity }, visit) {
  const fd = fs.openSync(file, 'r');
  const chunk = Buffer.allocUnsafe(512 * 1024);
  let cursor = offset;
  let position = offset;
  let pieces = [];
  let skip = false;
  try {
    while (position < end) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
      if (!n) throw new Error('Log changed while reading. Retry the scan.');
      const data = chunk.subarray(0, n);
      let start = 0;
      while (start < n) {
        const newline = data.indexOf(10, start);
        const line = data.subarray(start, newline < 0 ? n : newline);
        if (position + start + line.length - cursor > maxBytes) { skip = true; pieces = []; }
        if (skipResponses && !skip && !pieces.length) {
          const prefix = line.toString('utf8', 0, Math.min(line.length, 256));
          skip = /^\s*\{\s*(?:"(?:timestamp|ordinal)"\s*:\s*(?:"[^"]*"|\d+)\s*,\s*)*"type"\s*:\s*"response_item"/.test(prefix);
        }
        if (newline < 0) {
          if (!skip) pieces.push(Buffer.from(line));
          break;
        }
        if (!skip) {
          const raw = pieces.length ? Buffer.concat([...pieces, line]) : line;
          visit(raw, cursor);
        }
        pieces = [];
        skip = false;
        start = newline + 1;
        cursor = position + start;
      }
      position += n;
    }
  } finally { fs.closeSync(fd); }
  return { offset: cursor, pendingBytes: end - cursor };
}

function findLogs(home, extension = '.jsonl') {
  const files = [];
  function visit(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith(extension)) files.push(file);
    }
  }
  for (const name of ['sessions', 'archived_sessions']) visit(path.join(home, name));
  return files.sort();
}

module.exports = { readUsageLog, findLogs, fields, readLines, compact, quotaSnapshot, effort };
