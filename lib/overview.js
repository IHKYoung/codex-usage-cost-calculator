'use strict';

// Shared by the CLI and local dashboards. Supply rows already filtered to the
// same date range. Reports, notices and usage records have different units.
function modelOverview(days = [], runtimeDays = []) {
  const result = { groups: [], background: [], signals: [], recent: [], changes: 0, inferredChanges: 0,
    recentChanges: [], matched: 0, mismatch: 0, rerouted: 0, lastUser: null, backgroundCalls: 0 };
  const grouped = new Map();
  const tasks = new Map();
  const signals = new Map();
  function merge(map, key, row, fields) {
    if (!map.has(key)) { map.set(key, { ...row }); return; }
    const dest = map.get(key);
    for (const name of fields) {
      dest[name] = dest[name] == null || row[name] == null ? null : dest[name] + row[name];
    }
    for (const name of ['lastRequest', 'last']) {
      if (row[name] && (!dest[name] || row[name] > dest[name])) dest[name] = row[name];
    }
  }
  for (const { activity } of days) {
    if (!activity) continue;
    result.changes += activity.changes;
    result.inferredChanges += activity.inferredChanges || 0;
    result.recentChanges.push(...activity.recentChanges);
    for (const group of activity.groups) {
      merge(grouped, group.origin + ' ' + group.model, group,
        ['requests', 'directRequests', 'totalTokens', 'directTokens']);
    }
  }
  for (const day of runtimeDays) {
    for (const name of ['matched', 'mismatch', 'rerouted']) result[name] += day[name];
    result.recent.push(...day.recent);
    for (const row of day.background) {
      result.backgroundCalls += row.calls;
      merge(tasks, row.task + ' ' + row.model, row, ['calls', 'errors', 'totalTokens', 'missingUsage', 'costUSD']);
    }
    for (const row of day.signals) {
      merge(signals, JSON.stringify([row.kind, row.from, row.to]), row, ['count']);
    }
  }
  const newest = rows => rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 20);
  result.recent = newest(result.recent);
  result.recentChanges = newest(result.recentChanges);
  result.groups = [...grouped.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  result.background = [...tasks.values()].sort((a, b) => b.calls - a.calls);
  result.signals = [...signals.values()].sort((a, b) => b.last.localeCompare(a.last));
  for (const row of result.groups) {
    if (row.origin === 'user' && row.lastRequest && (!result.lastUser || row.lastRequest > result.lastUser.timestamp)) {
      result.lastUser = { model: row.model, timestamp: row.lastRequest };
    }
  }
  return result;
}

if (typeof module !== 'undefined') module.exports = { modelOverview };
