# AhaUsage Core

See which Codex model each request was recorded against. A local CLI and Node.js library with no runtime dependencies, no sign-in, and no telemetry.

用它看 Codex 消耗了多少 Token、记在哪个模型上，以及多少用量只能从上下文推断。可以按工作目录筛选，也可以让自己的看板直接调用同一个统计核心。

## Try it · 快速试用

Node.js 22+。克隆后即可运行，示例全是合成数据。

```sh
git clone https://github.com/IHKYoung/ahausage-core.git
cd ahausage-core
node cli.js --demo
node cli.js --today
node cli.js --watch --interval 10
```

也可以通过 GitHub 直接试用命令行工具。

```sh
npx --yes github:IHKYoung/ahausage-core --demo
```

```text
Model                Tokens      Request         Turn     Settings      Unknown
model-b                 200          200            0            0            0
model-a                 190          110           80            0            0
Request / context differences: 1
  Context model-a → request model-b · 200 tokens
```

同一轮对话里，上下文指定了 `model-a`。第一笔 110 个 Token 记录的是 A，第二笔 200 个记录的是 B，最后一笔 80 个来自上下文压缩，只有该轮上下文能提供模型名。总数是 390 个，压缩用量已经包含在内。

## CLI

| Command | Result |
| --- | --- |
| `node cli.js` | All available local sessions, grouped by model |
| `node cli.js --project /path/to/repo --today` | Today's usage in a directory and its descendants |
| `node cli.js --since 2026-01-01 --until 2026-01-31 --json` | Inclusive local dates, daily totals and model details |
| `node cli.js --home /path/to/codex --watch --json` | One JSON snapshot per poll, including unchanged snapshots |
| `node cli.js --help` | All options |

Watch mode polls every 10 seconds by default. Change it with `--interval N` and stop with Ctrl+C. Each snapshot covers the selected range. Do not add snapshots together.

`--project` 先看本轮的工作目录，再看会话启动目录。它按路径边界匹配子目录，不能判断某次调用修改了哪个文件。缺少目录信息的记录不会计入指定项目。统计周期按本地自然日划分。

## Library · 接入看板

```sh
npm install github:IHKYoung/ahausage-core
```

```js
const { readUsage, createMonitor } = require('ahausage-core');

const report = readUsage({ project: process.cwd(), timeZone: 'Asia/Shanghai' });
console.log(report.totals.totalTokens);
for (const [model, usage] of Object.entries(report.models)) {
  console.log(model, usage.totalTokens, usage.modelSources);
}

const monitor = createMonitor();
console.log(monitor.read().daily);
console.log(monitor.read().scan); // reuse offsets for subsequent reads
```

- `readUsage(options)` accepts `home` (one Codex directory or an array), `project`, `since`, `until`, `timeZone` and an optional `price({model, usage, serviceTier, source})` callback. Return a USD estimate per record or `null` for incomplete pricing. Without a callback, no costs are reported.
- `createMonitor(options).read({since, until})` reuses an in-memory index. The monitor expects append-only JSONL, detects replacement, shrinkage and same-size modifications, and waits for a newline before counting a partial record. Restart it after an in-place rewrite that also grows a file.
- `readUsageLog(file, {offset, end, includeCwd})` returns compact events, the last complete byte offset and pending byte count. `summarize(iterableOfEventArrays, options)` accepts one event array per log. **Raw event arrays may contain identifiers** and optional paths. Only share reviewed aggregate reports.

## What the model columns mean · 模型归属

The four source columns partition each model's **tokens**, not request counts.

| Source | Evidence |
| --- | --- |
| Request | Model recorded on the individual usage event, usually `token_usage_record.model` |
| Turn | Model from the matching `turn_context` when request metadata is absent |
| Settings | Model from the thread settings when no matching context supplies it |
| Unknown | No usable model field |

遇到冲突，优先按请求中的模型分配 Token，在 `contextDifferences` 里保留冲突的上下文模型及对应 Token。缺少依据时不会根据时间或默认模型补全。Codex 的[协议定义](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/protocol/src/protocol.rs#L2685-L2696)说明该字段记录采样时选用的模型。[服务端改派事件](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/rollout/src/policy.rs#L193-L216)通常不会持久化。Local records cannot prove which backend weights served a request.

The scanner matches request records with their corresponding legacy `token_count` snapshots, deduplicates response IDs and repeated cumulative counts, and skips inherited fork prefixes when the log declares an ordinal boundary. It counts compactions once and exposes their token subtotal. Input excludes cache reads and writes; reasoning is already inside output. Older logs without stable IDs, fork markers or matching snapshots can remain ambiguous. Totals describe available logs and do not measure subscription charges or remaining quota.

## Privacy and verification · 隐私与验证

默认读取 `$CODEX_HOME` 或 `~/.codex` 下的 `sessions/` 与 `archived_sessions/`。工具不修改源日志，不读取登录凭据，不发起模型探测，不上传数据。命令行只在进程内保留用量元数据，退出后不保存账本。输出包含用量、日期和模型标识，请自行判断是否适合分享。安装和克隆需要网络，运行统计无需联网。

Run `npm test` to exercise synthetic fixtures, including mixed models, duplicate records, compaction, fork boundaries, cache accounting, date filters and partial writes. The demo and tests never need your own Codex logs.

Part of AhaUsage. Independent of OpenAI. Related projects include [ccusage](https://github.com/ccusage/ccusage) and [codex-model-watch](https://github.com/ysh1112/codex-model-watch).

[MIT License](LICENSE)
