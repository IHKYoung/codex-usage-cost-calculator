#!/usr/bin/env node
'use strict';

const { parseArgs } = require('node:util');
const { createMonitor, summarize } = require('./index');

const help = [
  'Codex Usage & API Cost Calculator',
  'Estimate what your Codex token usage would cost at OpenAI Standard API rates.',
  '',
  'Usage: codex-usage-cost [--today | --month | --since YYYY-MM-DD --until YYYY-MM-DD]',
  '                        [--project DIR] [--home DIR] [--json] [--watch] [--interval SECONDS]',
  '                        [--demo] [--help]',
  'Defaults: all local dates, $CODEX_HOME or ~/.codex, refresh every 10s in watch mode.',
  'Model source: request > same-turn context > thread settings > unknown.',
  'No API key or network access needed to scan. Estimates do not measure subscription charges.',
].join('\n');

function money(usd) {
  if (usd == null) return 'unpriced';
  if (usd > 0 && usd < 0.000001) return '<$0.000001';
  return usd.toLocaleString('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: usd > 0 && usd < 0.01 ? 6 : 2,
  });
}

function estimate(data) {
  if (data.costUSD != null) return money(data.costUSD);
  return data.pricedCostUSD == null ? 'unpriced' : money(data.pricedCostUSD) + ' partial';
}

const number = n => n.toLocaleString('en-US');

function format(report, demo) {
  const t = report.totals;
  const date = report.daily.length ? report.daily[0].date + ' … ' + report.daily.at(-1).date : 'No usage in range';
  const lines = [
    'Codex Usage & API Cost Calculator' + (demo ? ' · Demo' : '') + '  |  ' + date + '  |  ' + report.timezone,
    number(t.totalTokens) + ' tokens  ·  ' + number(t.requests) + ' usage records  ·  API equivalent: ' + estimate(t),
  ];
  if (t.unpricedTokens) lines.push(number(t.unpricedTokens) + ' tokens excluded from the estimate (missing rates).');
  lines.push('Fresh input ' + number(t.inputTokens) + '   Cache read ' + number(t.cacheReadTokens) +
    '   Cache write ' + number(t.cacheCreationTokens) + '   Output ' + number(t.outputTokens),
    'Already counted: ' + number(t.reasoningOutputTokens) + ' reasoning and ' +
    number(t.compactionTokens) + ' compaction tokens.', '');

  const table = [['Model', 'Tokens', 'API USD', 'Request', 'Turn', 'Settings', 'Unknown']];
  for (const [name, data] of Object.entries(report.models)) {
    const s = data.modelSources;
    table.push([name, number(data.totalTokens), estimate(data),
      ...[s.request, s.turn, s.settings, s.unknown].map(number)]);
  }
  const widths = table[0].map((_, i) => Math.max(...table.map(row => row[i].length)));
  for (const row of table) {
    lines.push(row.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join('  '));
  }
  for (const [model, data] of Object.entries(report.models)) {
    if (data.priceReference) lines.push('Reference rate: ' + model + ' → ' + data.priceReference);
    for (const [context, count] of Object.entries(data.contextDifferences || {})) {
      lines.push('Context ' + context + ' → request ' + model + ' · ' + number(count) + ' tokens');
    }
  }
  if (report.diagnostics.missingDates) lines.push('Skipped entries without dates: ' + report.diagnostics.missingDates);
  lines.push('', 'Standard API token rates as of ' + report.pricing.asOf + '. Actual subscription charges may differ.',
    'Source columns show tokens. Local records cannot verify backend routing.');
  return lines.join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    home: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' },
    since: { type: 'string' }, until: { type: 'string' }, today: { type: 'boolean' }, month: { type: 'boolean' },
    demo: { type: 'boolean' }, watch: { type: 'boolean', short: 'w' },
    interval: { type: 'string', default: '10' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return console.log(help);
  const seconds = Number(values.interval);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error('Interval must be 1–86400 seconds.');
  const { today, month, since, until } = values;
  if ([today, month, since || until].filter(Boolean).length > 1) throw new Error('Choose --today, --month or a date range.');
  if (values.demo && (values.project || values.home || today || month || since || until)) {
    throw new Error('Use --demo without date or filesystem filters.');
  }
  const monitor = values.demo ? null : createMonitor(values);
  function show() {
    const now = new Intl.DateTimeFormat('sv-SE').format(new Date());
    const range = today || month ? { since: month ? now.slice(0, 7) + '-01' : now, until: now } : { since, until };
    const report = values.demo ? summarize([require('./example/demo')], range) : monitor.read(range);
    if (values.watch && !values.json && process.stdout.isTTY) console.clear();
    console.log(values.json ? JSON.stringify(report) : format(report, values.demo));
  }
  show();
  if (values.watch) setInterval(() => {
    try { show(); } catch (err) { console.error('Scan failed: ' + err.message); }
  }, seconds * 1000);
}

try { main(); } catch (error) {
  console.error('codex-usage-cost: ' + error.message);
  process.exitCode = 1;
}
