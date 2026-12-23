# Codex 用量统计与 API 费用估算

[English](README.md) · [Codex Usage & API Cost Calculator](https://github.com/IHKYoung/codex-usage-cost-calculator)

**我这个月用了多少 Codex？如果按 OpenAI API 的价格算，要花多少钱？** 运行一条命令，就能看到总 Token 数、各个模型分了多少、多少输入命中了缓存，以及折合多少美元。还可以单独查一个项目。

## 查本月用量

装好 Node.js 22 或更高版本和 Git，在终端运行下面的命令。首次运行会从 GitHub 下载工具。扫描只读本机日志，无需 API Key。

```sh
npx --yes github:IHKYoung/codex-usage-cost-calculator --month
```

把最后的 `--month` 换成下表的参数，就能换个角度看用量。去掉它会统计本机能找到的全部会话。

| 想查什么 | 使用的参数 |
| --- | --- |
| 今天用了多少 | `--today` |
| 当前项目本月折合多少钱 | `--month --project .` |
| 写代码时持续查看用量，每 10 秒刷新 | `--today --watch` |
| 监控模型切换、服务端改派和后台调用 | `--today --monitor --watch` |
| 按日期导出每日用量和费用 | `--since 2026-12-01 --until 2026-12-07 --json` |
| 从另一个 Codex 目录读取 | `--home /path/to/codex` |

## 100 万个 Codex Token 等于多少钱？

用下面的命令试算。样例包含四次模拟请求，不读取你的会话。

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

两个模型各用了 50 万个 Token，都是 8 万未缓存输入、40 万缓存读取、2 万输出。逐项乘以各自的单价后，结果相差四倍。

| 模型 | 未缓存输入 | 缓存读取 | 输出 | API 等价费用 |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.3 Astra | $0.64 | $0.16 | $0.80 | **$1.60** |
| GPT-6.2 Sol | $0.16 | $0.04 | $0.20 | **$0.40** |
| 合计 | $0.80 | $0.20 | $1.00 | **$2.00** |

以 Astra 为例，输入、缓存读取和输出的单价分别是每百万 Token 8、0.40 和 40 美元。计算式为 `(80,000 × 8 + 400,000 × 0.40 + 20,000 × 40) ÷ 1,000,000 = 1.60` 美元。同一款模型的缓存命中率或输出占比变了，费用也会变。

## 怎么知道用的是哪个模型？

表格最后四列是按判断依据拆开的 Token 数，相加等于这个模型的总用量。

| 列名 | 模型名称的依据 |
| --- | --- |
| Request | 单次请求的用量记录，通常是 `token_usage_record.model` |
| Turn | 请求没写模型，采用对应轮次的 `turn_context` |
| Settings | 轮次也没写模型，采用会话设置 |
| Unknown | 找不到可用的模型名称 |

样例里有一轮选择了 Astra，其中一条请求记录的模型却是 Sol。这 25 万个 Token 和对应的 0.20 美元计入 Sol，差异保留在 `contextDifferences`。[Codex 协议](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/protocol/src/protocol.rs#L2685-L2696)记录采样时选择的模型。[服务端改派事件](https://github.com/openai/codex/blob/11be221f5a8623e7a9e32b446a26106eec7ccca4/codex-rs/rollout/src/policy.rs#L193-L216)通常不会写入本地日志，因此无法据此确认最终的服务端路由。

## Codex 会在后台换模型吗？

```sh
npx --yes github:IHKYoung/codex-usage-cost-calculator --today --monitor --watch
```

每 10 秒查看一次本地记录。用 `--month --monitor --json` 可以导出本月的观测结果。

| 看到什么 | 能判断什么 |
| --- | --- |
| 同一会话的请求模型切换 | 相邻两条直接记录的模型名发生了变化。看时间和轮次，可以区分同轮变化与之后继续会话时切换。切换原因仍需另查。 |
| 请求模型与服务端报告 | [Codex 自己会比较两个标识](https://github.com/openai/codex/blob/49f90c0444d93352a54c69bc9c0537495ca58a3c/codex-rs/core/src/session/mod.rs#L5574-L5602)。有记录时显示一致或不同，缺少回报时显示无法核实。 |
| [`model/rerouted` 通知](https://learn.chatgpt.com/docs/app-server) | 服务端明确报告了改派。有些日志只保留事件名。一次改派也可能同时产生标识差异提示，两项不能相加。 |
| 后台调用 | 生成标题、摘要、描述可以单独调用模型。按任务列出成功次数、Token 和标准价估算，单独统计失败次数。为防重复，后台用量不计入会话合计。 |

主会话、子代理和自动审核按线程来源分组。主会话也可能包含自动步骤。模型切换按后一次请求的当地日期归档，最多列出每天最近 20 次变化和 20 条异常或改派信号。工具不会仅凭时间接近，把一条后台记录或改派通知的 Token 分配到某个对话。

开启监控后，只读 Codex 主目录的 `log/*.log` 和最新的 `logs_N.sqlite`（需 Node 支持 `node:sqlite`）。macOS 默认主目录还会配合 `~/Library/Logs/com.openai.codex`。用 `--runtime-dir DIR` 可指定其他运行日志目录，支持包含顶层 `timestamp`、`method`、`params` 的改派通知 JSONL。指定项目时跳过无法可靠归属的全局日志。

日志可能被抽样、清理或省略。两个标识一致也无法独立验证后台实际运行的模型。命令行只在进程内保存监控状态，不改动 Codex 设置，不代理网络流量。

## 费用和账单有什么区别？

工具按每条请求的未缓存输入、缓存读取、缓存写入和输出分别估价，再把费用相加。推理 Token 包含在输出里，上下文压缩只统计一次。

- [内置价表](lib/pricing.js)采用 2026 年 12 月 23 日的 [OpenAI API 标准文本价格](https://developers.openai.com/api/docs/pricing/)，历史用量也按这份价表折算。缓存写入采用 30 分钟档。设有长上下文价格的模型，单次请求输入含缓存超过 272,000 个 Token 时，整条请求按长上下文价计算。
- `codex-auto-review` 保留自己的名称。根据 [OpenAI 自动审核公告](https://community.openai.com/t/announcing-a-major-price-drop-for-5-6-terra-and-luna-and-fast-mode-for-5-6-sol/1388484)，自 2026 年 7 月 30 日起（UTC）参考 GPT-5.6 Luna 单价，报告会注明参考模型。
- 费用表示同样用量按标准 API 价折合多少美元。订阅费、Codex 额度、Fast 模式、外部工具费用和折扣另有规则，实际支出以账单为准。

### 看到 partial 或 unpriced 怎么办？

缺少模型价格或者某一类 Token 没有公开单价时，工具保留全部用量，单独列出暂时无法估价的部分。比如上面的样例中有一条 Astra 请求无法估价，报告会显示 `$1.20 partial`，另有 25 万个 Token 未计价。全部缺价时显示 `unpriced`。

用 `--month --json` 查看 `models` 下的明细。完整估价 `costUSD` 在缺价时为 `null`，已知费用小计为 `pricedCostUSD`，没有任何已知费用时小计也为 `null`。`unpricedTokens` 和 `unpricedRequests` 分别表示未计价的 Token 数和请求数。

发现漏价时，可以[提交缺价反馈](https://github.com/IHKYoung/codex-usage-cost-calculator/issues/new)，只提供公开模型名、缺少的计价项和能找到的官方价格链接。请勿上传会话文件。

## 为什么用量和别处看到的不一样？

默认读取 `$CODEX_HOME` 或 `~/.codex` 下的 `sessions/` 和 `archived_sessions/`。只统计能找到的日志。起止日期包含当天，按本地时区划分。项目按本轮工作目录匹配指定目录及子目录，必要时回退到会话启动目录。没有目录信息的记录不会计入特定项目。

扫描器会匹配旧版 `token_count` 快照，去掉重复的响应和累计计数，并在有明确分叉边界时跳过继承的历史。缺失日志或标识会影响结果。工具不上传报告，不改写原始日志。持续监控时按 Ctrl+C 退出。

开发者可查看[源码运行方式](README.md#run-from-source)和 [Node.js 接口](README.md#nodejs-library)，也可以注入自己的价表。

独立开源项目，采用 [MIT 许可](LICENSE)。
