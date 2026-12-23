#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { createMonitor, summarize } = require('./index');

const help = [
  'AhaUsage Core · Local Codex usage',
  'Usage: ahausage [--today | --since YYYY-MM-DD --until YYYY-MM-DD]',
  '                [--project DIR] [--home DIR] [--json] [--watch] [--interval SECONDS]',
  '                [--demo] [--help]',
  'Defaults: all dates, local timezone, $CODEX_HOME or ~/.codex, refresh every 10s in watch mode.',
  'Model source: request > same-turn context > thread settings > unknown.',
  'A recorded model is not proof of server routing. No prompts or IDs in reports.',
].join('\n');

function format(report) {
  const t = report.totals;
  const lines = ['AhaUsage · Codex  |  ' + report.timezone + '  |  ' +
    (report.daily.length ? report.daily[0].date + ' … ' + report.daily.at(-1).date : 'No usage in range'),
    t.totalTokens.toLocaleString('en-US') + ' tokens  ·  ' + t.requests + ' requests  ·  ' +
    t.compactionTokens.toLocaleString('en-US') + ' compaction tokens',
    'Input ' + t.inputTokens + '   Cache read ' + t.cacheReadTokens + '   Cache write ' +
    t.cacheCreationTokens + '   Output ' + t.outputTokens + ' (reasoning ' + t.reasoningOutputTokens + ')', ''];
  const width = Math.max(14, ...Object.keys(report.models).map(name => name.length));
  const print = (name, ...cells) => name.padEnd(width) + cells.map(value => String(value).padStart(13)).join('');
  lines.push(print('Model', 'Tokens', 'Request', 'Turn', 'Settings', 'Unknown'));
  for (const [name, data] of Object.entries(report.models)) {
    const s = data.modelSources;
    lines.push(print(name, data.totalTokens, s.request, s.turn, s.settings, s.unknown));
  }
  if (t.conflicts) {
    lines.push('Request / context differences: ' + t.conflicts);
    for (const [model, data] of Object.entries(report.models)) {
      for (const [context, count] of Object.entries(data.contextDifferences || {})) {
        lines.push('  Context ' + context + ' → request ' + model + ' · ' + count + ' tokens');
      }
    }
  }
  if (report.diagnostics.missingDates) lines.push('Skipped entries without dates: ' + report.diagnostics.missingDates);
  lines.push('Source columns show tokens. Model IDs come from local records; server routing is unverified.');
  return lines.join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    home: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' },
    since: { type: 'string' }, until: { type: 'string' }, today: { type: 'boolean' },
    demo: { type: 'boolean' }, watch: { type: 'boolean', short: 'w' },
    interval: { type: 'string', default: '10' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return console.log(help);
  const seconds = Number(values.interval);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error('Interval must be 1–86400 seconds.');
  if (values.today && (values.since || values.until)) throw new Error('Choose --today or a date range.');
  if (values.demo && (values.project || values.home)) throw new Error('Use --demo without filesystem options.');
  const monitor = values.demo ? null : createMonitor(values);
  function show() {
    const today = new Intl.DateTimeFormat('sv-SE').format(new Date());
    const range = values.today ? { since: today, until: today } : { since: values.since, until: values.until };
    const report = values.demo ? summarize([require('./example/demo')], range) : monitor.read(range);
    if (values.watch && !values.json && process.stdout.isTTY) console.clear();
    console.log(values.json ? JSON.stringify(report) : format(report));
  }
  show();
  if (values.watch) setInterval(() => {
    try { show(); } catch (err) { console.error('Scan failed: ' + err.message); }
  }, seconds * 1000);
}

try { main(); } catch (error) {
  console.error('ahausage: ' + error.message);
  process.exitCode = 1;
}
