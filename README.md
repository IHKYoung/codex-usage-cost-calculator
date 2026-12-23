# Codex Usage & API Cost Calculator

**How much would my Codex usage cost on the OpenAI API?** See your token count, the models that used those tokens and the equivalent cost in USD. Filter by day, month or project. The CLI works offline with your local Codex logs. No API key required.

[中文说明](README.zh-CN.md) · Codex 用了多少 Token？分别用了哪些模型？按 API 价格折合多少钱？

## Check this month’s Codex usage

With **Node.js 22+** and Git installed, run this in a terminal. The first run downloads the tool from GitHub.

```sh
npx --yes github:IHKYoung/codex-usage-cost-calculator --month
```

| What do you want to know? | Option |
| --- | --- |
| How much have I used today? | `--today` |
| How many tokens has this project used? | `--project .` |
| Which models are consuming tokens as I work? | `--today --watch` |
| How do I get a daily breakdown for a date range? | `--since 2026-12-01 --until 2026-12-07 --json` |
| Can I try it without my own Codex logs? | `--demo` |

Replace `--month` with any option above. Omit filters to scan all available sessions.

## How much does 1 million Codex tokens cost?

It depends on the model, cache hits and output. Try this **synthetic example** with four requests.

```sh
npx --yes github:IHKYoung/codex-usage-cost-calculator --demo
```

```text
1,000,000 tokens  ·  4 usage records  ·  API equivalent: $2.00
Fresh input 160,000   Cache read 800,000   Cache write 0   Output 40,000

Model           Tokens  API USD  Request     Turn  Settings  Unknown
gpt-6.3-astra  500,000    $1.60  250,000  250,000         0        0
gpt-6.2-sol    500,000    $0.40  500,000        0         0        0
```

Each model handles 80,000 fresh input tokens, 400,000 cache reads and 20,000 output tokens across two requests. Here is where the fourfold difference comes from.

| Model | Fresh input | Cache reads | Output | API equivalent |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.3 Astra | $0.64 | $0.16 | $0.80 | **$1.60** |
| GPT-6.2 Sol | $0.16 | $0.04 | $0.20 | **$0.40** |

Changing the mix of input, cache hits and output changes the answer even at the same total token count.

## How API cost is estimated

For each request, multiply fresh input, cache reads, cache writes and output by their respective [OpenAI API rates](https://developers.openai.com/api/docs/pricing/), divide by one million, then sum the requests. Reasoning is included in output. Compaction is counted once.

- Rates are [bundled locally](lib/pricing.js) as of **2026-12-23**. The CLI uses Standard text-token rates, 30-minute cache writes and, where applicable, long-context rates for the entire request above 272,000 input tokens including cached input. The same snapshot applies to historical usage.
- This is an **API-equivalent estimate**. ChatGPT subscription charges, Codex credits, Fast mode, external tool fees and discounts have separate billing rules.
- `codex-auto-review` stays under its original name. For records dated July 30, 2026 UTC or later, the estimate uses GPT-5.6 Luna as a reference based on [OpenAI's Auto-review announcement](https://community.openai.com/t/announcing-a-major-price-drop-for-5-6-terra-and-luna-and-fast-mode-for-5-6-sol/1388484). The CLI marks that assumption.

### Why is my estimate partial?

The CLI keeps all the tokens and displays a subtotal when a model or a used category lacks a rate. For example, if one of the two Astra requests above has an unknown model, you’ll see `$1.20 partial` and 250,000 unpriced tokens.

| JSON field | What it means |
| --- | --- |
| `costUSD` | Full estimate, or `null` if any usage lacks a price |
| `pricedCostUSD` | Known subtotal, or `null` if none of the usage can be priced |
| `unpricedTokens` / `unpricedRequests` | Usage excluded from that subtotal |

Run with `--json` and check `models` to see which entries need rates. To [report a missing price](https://github.com/IHKYoung/codex-usage-cost-calculator/issues/new), include only the public model ID, the affected token category and a link to the official rate if available. Keep session logs private.

## Which Codex model used the tokens?

The last four columns partition each model's tokens by the evidence available.

| Column | Where the model ID came from |
| --- | --- |
| Request | The individual usage event, usually `token_usage_record.model` |
| Turn | The matching `turn_context` when no request model was logged |
| Settings | The thread settings when the matching context also lacks a model |
| Unknown | No usable model ID |

If the request and turn disagree, the request wins. The report keeps that difference in `contextDifferences`. In the demo, the turn says Astra but one 250,000-token request says Sol. Its $0.20 goes to Sol.

The [Codex protocol](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/protocol/src/protocol.rs#L2685-L2696) records the model selected for sampling. [Routing events](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/rollout/src/policy.rs#L193-L216) are generally omitted from saved logs. Local records cannot verify the final backend model.

## Run from source

```sh
git clone https://github.com/IHKYoung/codex-usage-cost-calculator.git
cd codex-usage-cost-calculator
node cli.js --month
node cli.js --project . --today --watch --interval 10
node cli.js --home /path/to/codex --json
node cli.js --help
npm test
```

The scanner reads `sessions/` and `archived_sessions/` under `$CODEX_HOME` or `~/.codex`. Watch mode polls every 10 seconds by default. Each snapshot covers the selected range. Stop with Ctrl+C. `--watch --json` emits one JSON object per poll.

`--project` matches the turn's working directory and subdirectories, falling back to the session directory. Records without a directory are excluded from project reports. This filter cannot identify which files were changed. Date limits use local calendar days and include both endpoints.

## Node.js library

```sh
npm install github:IHKYoung/codex-usage-cost-calculator
```

```js
const { readUsage, createMonitor } = require('codex-usage-cost-calculator');

const report = readUsage({ project: process.cwd(), timeZone: 'Asia/Shanghai' });
console.log(report.totals.totalTokens, report.totals.costUSD);
for (const [model, usage] of Object.entries(report.models)) {
  console.log(model, usage.costUSD, usage.unpricedTokens, usage.modelSources);
}

const monitor = createMonitor();
console.log(monitor.read().daily);
console.log(monitor.read().scan);
```

- `readUsage(options)` accepts `home` (one Codex directory or an array), `project`, `since`, `until`, `timeZone` and an optional `price({model, usage, serviceTier, source, timestamp})` callback. Return USD per record or `null` for an unknown price. Set `price: null` to disable pricing.
- `createMonitor(options).read({since, until})` reuses an in-memory index. It detects replacement, shrinkage and same-size modifications and waits for a newline before counting a partial record. Restart after an in-place rewrite that also grows a file.
- `readUsageLog(file, {offset, end, includeCwd})` returns compact events, the last complete byte offset and pending byte count. `summarize(iterableOfEventArrays, options)` accepts one array per log. **Event arrays can contain identifiers and paths.** Share only reviewed aggregate reports.

## Privacy and accuracy

The CLI has zero runtime dependencies. It reads local logs without changing them. It never reads login credentials, probes models or uploads reports. Reports include dates, usage and model IDs. Downloading the software requires network access. Scanning works offline.

The scanner pairs requests with legacy `token_count` snapshots, deduplicates response IDs and repeated cumulative counts, and skips inherited fork prefixes when the log declares an ordinal boundary. Missing sessions or incomplete identifiers can affect totals.

Independent community project. Related tools include [ccusage](https://github.com/ccusage/ccusage) and [codex-model-watch](https://github.com/ysh1112/codex-model-watch).

[MIT License](LICENSE)
