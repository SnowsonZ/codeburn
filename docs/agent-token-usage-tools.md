# Codex、ZCode、Antigravity 的 Token 用量与缓存命中率

**本机首选 CodeBurn 0.9.28。** 它直接汇总了三款客户端的本地历史。Tokscale 4.23.0 适合交叉核对，但本次在只读沙盒里需要把 Antigravity 的会话 SQLite 放进临时目录，才能读出记录。 [CodeBurn](https://github.com/getagentseal/codeburn) · [Tokscale 4.23.0](https://github.com/junhoyeo/tokscale/tree/v4.23.0)

## 本机实测

台北时间 2026-11-13 至 11-19，采样到 11-19 约 23:53。Codex 包含本机可读的桌面与 CLI 会话及归档，ZCode 取本机 SQLite，Antigravity 合计桌面与 `agy` CLI。远程主机及未在本机落盘的用量在统计范围之外。

| Agent | 用量记录 | 输入 Token | 缓存读取 Token | 输出 Token | 总 Token | 缓存命中率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Codex | 6,275 | 1,761,460,073 | 1,712,979,712 | 4,288,123 | 1,765,748,196 | 97.25% |
| ZCode | 1,627 | 483,982,155 | 462,164,544 | 1,441,882 | 485,424,037 | 95.49% |
| Antigravity | 81 | 5,984,918 | 3,586,118 | 96,252 | 6,081,170 | 59.92% |

命中率为 `Σ 缓存读取 Token ÷ Σ 完整输入 Token`。完整输入已经包含缓存读写，总量是完整输入加输出。输出包含已记录的推理 Token。 [OpenAI Prompt Caching](https://developers.openai.com/api/docs/guides/prompt-caching) · [ZCode 用量字段](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/docs/design/v2/usage-observability.md#token-fields) · [CodeBurn Antigravity 适配器](https://github.com/getagentseal/codeburn/blob/desktop-v0.9.28/docs/providers/antigravity.md)

- **Codex** 两次顺序试跑的总量相差约 0.11%，两次的命中率均为 97.2%（保留一位小数）。本次取稍后的 CodeBurn 快照，差额未细分到逐条记录。Tokscale 还提示其扫描的全历史中有部分会话文件没有可识别的用量记录。 [Tokscale Codex 解析器](https://github.com/junhoyeo/tokscale/blob/v4.23.0/crates/tokscale-core/src/sessions/codex.rs)
- **ZCode** 两款工具与原始 `model_usage` 中 1,627 条已完成记录的输入、输出、缓存读取和总量逐项相符。这批记录的推理字段均为 0。CodeBurn 0.9.28 会把独立推理字段加到原始输出上，若后续使用把推理量同时纳入输出和独立字段的模型，用数据库的 `computed_total_tokens` 复核。 [CodeBurn ZCode 适配器](https://github.com/getagentseal/codeburn/blob/desktop-v0.9.28/src/providers/zcode.ts#L238-L288)
- **Antigravity** 两款工具和本地 transcript 在 81 条记录的输入、输出和缓存读取上完全相符。更早的 `.pb` 会话可能依赖本地语言服务器或既有同步结果。 [CodeBurn Antigravity 数据源](https://github.com/getagentseal/codeburn/blob/main/docs/providers/antigravity.md) · [Tokscale Antigravity SQLite 解析器](https://github.com/junhoyeo/tokscale/blob/v4.23.0/crates/tokscale-core/src/sessions/antigravity_cli.rs)

## 开源工具对比

| 工具 | 适用场景 | 选择依据 |
| --- | --- | --- |
| **CodeBurn** | 三款统一统计、终端或 macOS 界面 | 实测一套工具就能读取三款。它会为需要 SQLite 辅助文件的 Antigravity 数据库创建缓存副本，因此能在本次只读环境里直接统计。 [项目与 CLI](https://github.com/getagentseal/codeburn/blob/desktop-v0.9.28/docs/cli.md) |
| **Tokscale** | 离线导出、按模型和工作目录核对 | 实测核对通过。原目录不可写时，本次使用临时副本读出 Antigravity 数据再合并。 [数据源与用法](https://github.com/junhoyeo/tokscale/blob/v4.23.0/README.md) |
| **Token Watcher** | 本地实时网页仪表盘 | 项目文档列出三款。Antigravity 读取 transcript，部分旧记录会估算，精度可通过 `usage_quality` 区分。本次按文档评估。 [数据源与精度](https://github.com/luwill/token-watcher#supported-tools-16-sources) |
| **TokenTracker** | macOS 菜单栏 | 项目文档列出三款。ZCode 只计 Z.ai／BigModel 的 GLM 请求，内嵌的其他 Agent 有独立口径。本次按文档评估。 [采集方式](https://github.com/xiufengsun/TokenTracker#-supported-ai-tools) |

## 会话与项目

- **会话**可用 `codeburn sessions --provider codex --format json` 导出，另两个 Agent 将 `--provider` 换成 `zcode` 或 `antigravity`。在同一日期窗口复跑，三款都导出了会话 ID、项目显示名、输入、输出、缓存读取与命中率。逐会话相加与各 Agent 总报表的用量一致。 [CodeBurn 会话报表](https://github.com/getagentseal/codeburn/blob/main/docs/drill-through.md)
- **项目**可用 `codeburn report --provider codex --project <项目路径> --format json` 查看该范围的 Token 和命中率。CodeBurn 0.9.28 对 Codex 和带绝对路径的 Antigravity 项目筛选实测通过，Antigravity 的项目列表有 2 项缺少绝对路径。ZCode 导出了 15 个项目，可以按项目名筛选，实测一个项目按名称筛选与 SQLite 请求数一致，按绝对路径未匹配。跨 Agent 合并同一项目时，优先按实际工作目录对齐。ZCode 可用 `model_usage.session_id` 关联 `session.directory` 取得原始目录。 [CodeBurn 项目筛选](https://github.com/getagentseal/codeburn/blob/main/docs/cli.md#filtering) · [Tokscale 工作目录分组](https://github.com/junhoyeo/tokscale/blob/v4.23.0/README.md#per-workspace-cost)

## 复跑同一份统计

用 CodeBurn 的 JSON 结果汇总。调整日期即可复用，起止日期均包含在内。 [CodeBurn 命令参考](https://github.com/getagentseal/codeburn/blob/desktop-v0.9.28/docs/cli.md)

```sh
for agent in codex zcode antigravity; do
  TZ=Asia/Taipei npx --yes codeburn@0.9.28 report \
    --from 2026-11-13 --to 2026-11-19 --provider "$agent" \
    --format json --refresh 0 |
    jq --arg agent "$agent" '
      .overview as $report
      | $report.tokens as $tokens
      | ($tokens.input + $tokens.cacheRead + $tokens.cacheWrite) as $input
      | {
          agent: $agent,
          records: $report.calls,
          input: $input,
          cached: $tokens.cacheRead,
          output: $tokens.output,
          total: ($input + $tokens.output),
          cache_hit_pct: (if $input > 0 then 100 * $tokens.cacheRead / $input else null end)
        }'
done
```
