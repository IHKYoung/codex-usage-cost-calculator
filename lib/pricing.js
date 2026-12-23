'use strict';

// USD per million text tokens. https://developers.openai.com/api/docs/pricing.md
// The list is bundled so scans never need to contact a pricing service.
const PRICES_AS_OF = '2026-12-23';
const LONG_INPUT_THRESHOLD = 272_000;

function rate(model, name, input, cached, output, cacheWrite, longContext, fastMultiplier) {
  return Object.freeze({
    aliases: Object.freeze([model]), name, input, cached, output, cacheWrite, longContext, fastMultiplier,
  });
}

const rates = [
  rate('gpt-6.3-astra', 'GPT-6.3 Astra', 8, 0.40, 40, 10, true, 2),
  rate('gpt-6.2-astra', 'GPT-6.2 Astra', 8, 0.40, 40, 10, true, 2),
  rate('gpt-6.2-sol', 'GPT-6.2 Sol', 2, 0.10, 10, 2.50, true, 2),
  rate('gpt-6.1-terra', 'GPT-6.1 Terra', 1, 0.05, 5, 1.25, true, 2),
  rate('gpt-6.1-sol', 'GPT-6.1 Sol', 2, 0.10, 10, 2.50, true, 2),
  rate('gpt-6-astra', 'GPT-6 Astra', 10, 1, 50, 12.50, true, 2),
  rate('gpt-6-sol', 'GPT-6 Sol', 2, 0.20, 10, 2.50, true, 2),
  rate('gpt-6-luna', 'GPT-6 Luna', 0.10, 0.01, 0.50, 0.125, true, 2),
  rate('gpt-5.6-sol', 'GPT-5.6 Sol', 5, 0.50, 30, 6.25, true, 2),
  rate('gpt-5.6-terra', 'GPT-5.6 Terra', 2, 0.20, 12, 2.50, true, 2),
  rate('gpt-5.6-luna', 'GPT-5.6 Luna', 0.20, 0.02, 1.20, 0.25, true, 2),
  rate('gpt-5.5', 'GPT-5.5', 5, 0.50, 30, null, true, 2.5),
  rate('gpt-5.5-pro', 'GPT-5.5 Pro', 30, null, 180, null, true, null),
  rate('gpt-5.4', 'GPT-5.4', 2.50, 0.25, 15, null, true, 2),
  rate('gpt-5.4-pro', 'GPT-5.4 Pro', 30, null, 180, null, true, null),
  rate('gpt-5.4-mini', 'GPT-5.4 mini', 0.75, 0.075, 4.50, null, false, 2),
  rate('gpt-5.4-nano', 'GPT-5.4 nano', 0.20, 0.02, 1.25, null, false, null),
  rate('gpt-5.3-codex', 'GPT-5.3 Codex', 1.75, 0.175, 14, null, false, 2),
  rate('gpt-5.2', 'GPT-5.2', 1.75, 0.175, 14, null, false, 2),
  rate('gpt-5.2-pro', 'GPT-5.2 Pro', 21, null, 168, null, false, null),
  rate('gpt-5.1', 'GPT-5.1', 1.25, 0.125, 10, null, false, 2),
];

// The alias stays in usage reports. This is an estimate, not a routing assertion.
// https://community.openai.com/t/announcing-a-major-price-drop-for-5-6-terra-and-luna-and-fast-mode-for-5-6-sol/1388484
const reviewReference = rates.find(r => r.aliases.includes('gpt-5.6-luna'));
const apiPrices = Object.freeze([...rates, Object.freeze({
  ...reviewReference, aliases: Object.freeze(['codex-auto-review']), name: 'Codex Auto Review',
  referenceModel: 'gpt-5.6-luna', referenceSince: '2026-07-30',
})]);

const byModel = new Map(apiPrices.map(r => [r.aliases[0], r]));
function priceForModel(model) {
  const id = String(model || '').trim().toLowerCase()
    .replace(/^openai\//, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return byModel.get(id) || null;
}

function usesLongContext(usage, price) {
  return !!price?.longContext && (usage.inputTokens || 0) + (usage.cacheReadTokens || 0)
    + (usage.cacheCreationTokens || 0) > LONG_INPUT_THRESHOLD;
}

function costAtRates(usage, price, timestamp) {
  if (!price || !usage) return null;
  if (price.referenceSince && !(Date.parse(timestamp) >= Date.parse(price.referenceSince))) return null;
  const long = usesLongContext(usage, price);
  let accounted = 0;
  let cost = 0;
  for (const [field, key] of [['inputTokens', 'input'], ['cacheReadTokens', 'cached'],
    ['cacheCreationTokens', 'cacheWrite'], ['outputTokens', 'output']]) {
    const count = usage[field] ?? 0;
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (!count) continue;
    if (!Number.isFinite(price[key]) || price[key] < 0) return null;
    accounted += count;
    cost += count * price[key] * (long ? (key === 'output' ? 1.5 : 2) : 1);
  }
  if (usage.totalTokens != null && usage.totalTokens !== accounted) return null;
  return cost / 1_000_000;
}

function estimateApiCost({ model, usage, timestamp }) {
  return costAtRates(usage, priceForModel(model), timestamp);
}

module.exports = { PRICES_AS_OF, apiPrices, priceForModel, costAtRates, estimateApiCost, usesLongContext };
