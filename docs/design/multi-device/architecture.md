# CodeBurn 全方位多设备架构设计

## 1. 概述与目标

### 1.1 背景与现状诊断

当前 CodeBurn 的多设备能力基于 `src/sharing/` 的局域网 P2P 实时拉取模式构建，仅能满足“同一时刻在线设备之间的总额对比”，不足以支撑全方位多设备遥测：

- **桌面端展示高度受限**：开启 `Combined` 后，仅 Overview 页面的顶部 Hero 卡片显示合并总金额、总 Calls、未去重 Sessions、Token 分解和各设备金额列表；同页其余模块（昨日/7 日均值、热力图、效率评分、MTD 与月末预测、每日柱状图、Workflow、Coach、Signals、Yield、RoutingWhatIf、模型表、最贵会话、活动分布、IdentitySplit）、左侧栏底栏总计、每日预算横幅以及其余 9 个功能页面（Sessions / Pull Requests / Spend / Optimize / Models / Compare / Period Compare / Plans / Settings）均只读取本机数据。
- **macOS / iPhone 小组件仅限本机**：`app/electron/widget-snapshot.ts` 串行拉取本机 CLI 与 `QuotaService` 写入 32KB `snapshot.json`；`mac/Widgets/CodeBurnWidgets.swift` 与 `ios/scriptable/quota-bridge.mjs` 均不感知远端设备，且 iPhone 依赖单台 Mac 维持服务。
- **传输与脱敏边界限制**：`src/sharing/share-server.ts` 仅暴露 `/api/usage` 实时拉取且默认空闲 10 分钟停服；发送与接收端双重调用 `sanitizeForSharing()` 剥离了 `topProjects`、`topSessions`、`byBranch`、`pullRequests`、`identities`、`liveSessions` 及 `history.timeline` 的会话明细；因此 CLI 与桌面端强制禁止 `--scope combined` 与 `--provider`、`--project`、`--exclude`、`--claude-config-source` 共存。
- **账号归因覆盖不全**：目前仅 `src/claude-identity.ts` 具备 Claude 会话级账号归因；Codex、ZCode/BigModel、Antigravity 等其他 Provider 在会话缓存中无账号字段，`QuotaService` 也按 Provider 单例返回当前登录态额度。

### 1.2 设计目标与约束

1. **全功能保留与全设备覆盖**：保留现有全部 10 个页面及其下钻能力、CLI 全报告、macOS 菜单栏、macOS 桌面小组件及 iPhone Scriptable 小组件，全面升级为多设备数据视角。
2. **正交多维筛选**：全站与小组件均支持按 **设备（Device）** 与 **账号（Account）** 筛选，并与时间窗口、Provider、项目过滤正交组合。
3. **自用可信边界**：多设备均为本人自用可信设备，允许设备间同步项目名、分支名、PR 链接、归因结果与会话统计元数据；**仍严格禁止**同步 prompt 正文、代码 diff、bash 敏感参数与明文凭据。
4. **Tailscale 私网与错峰在线**：所有设备接入同一 Tailscale 私网，以 24 小时常在线的 `home` 节点为主聚合点，解决笔记本关机、合盖导致的错峰在线与 iPhone 24 小时可用问题。
5. **账号体系前瞻扩展**：优先覆盖 Claude、Codex、ZCode/BigModel、Antigravity 的账号归因，同时提供规则映射机制以平滑适配后续的 `opencode`、`pi` 等工具；存量无法反推账号的历史会话统一归为 `unattributed`（或按配置绑定设备默认账号）。
6. **小组件聚焦**：macOS 与 iPhone 小组件继续聚焦 Codex、ZCode、Antigravity 三款 Agent 的今日用量、7 天趋势与套餐额度，升级为多设备合并、去重多账号额度以及按设备/账号筛选。

---

## 2. 总体架构与拓扑选型

### 2.1 总体架构与数据流图

![CodeBurn 多设备总体架构与数据流](./assets/architecture-diagram.light.svg)

> 自适应浅/深主题独立视图：[architecture-diagram.html](./assets/architecture-diagram.html) ｜ 可编辑 SVG 制作源：[architecture-diagram.svg](./assets/architecture-diagram.svg) ｜ 独立 HTML 阅读版：[architecture.html](./architecture.html)

### 2.2 拓扑选型：以 `home` 为主聚合点的 Hub-and-Spoke

对比纯 P2P Full Mesh，选择 **24h 在线 `home` Hub + 各端本地持久化镜像**，并在配置层通过 `hubs[]` 数组预留未来主备多 Hub 扩展能力：

| 评估维度 | `home` 主聚合点 + 本地镜像（本方案） | 纯 P2P Full Mesh |
| --- | --- | --- |
| **关机/合盖错峰同步** | A 机合盖前 Push 到 `home`，B 机随时开机 Pull，完整补齐 | 双方不同时在线则永远无法同步 |
| **iPhone 24h 可用性** | `home` 直接托管小组件网关，不受工作笔记本合盖影响 | 手机端轮询多机易超时且需在端上重算聚合 |
| **读路径延迟与离线能力** | 全部页面与 Mac 小组件只读本机镜像，零跨网延迟、断网可用 | 每次查询实时拉取，离线立即缺失数据 |
| **一致性与冲突处理** | 每台设备单写自身 `deviceId` 分区，幂等 upsert，天然无冲突 | 需处理多跳转发、循环同步与版本矢量 |
| **配置与运维复杂度** | 新设备仅配对 `home` 一次；`hubs[]` 预留备节点平滑扩展 | 配对复杂度 $O(N^2)$ |

---

## 3. 核心数据模型与账号归因

### 3.1 会话与日汇总模型扩展

在 `src/types.ts` 的 `SessionSummary` 与 `src/daily-cache.ts` 的日汇总结构中新增一等维度字段：

```ts
device?: {
  id: string    // 稳定设备指纹（SHA-256 前 12 位或现有一致性证书指纹）
  name: string  // 设备展示名（默认 hostname，可配置别名）
}

account?: {
  id: string       // 脱敏账号 key（不可逆 hash 或规则绑定 id）
  provider: string // 所属 provider
  label: string    // 展示别名（默认脱敏标识/组织名，支持自定义覆盖）
  plan?: string    // 套餐等级（如 Pro / Max / Coding Plan）
}
```

- 兼容原 Claude 的 `identity` 字段：读取旧缓存时自动映射至 `account`，逐步统一读写口径。
- **跨设备会话主键与去重**：
  - 全域会话唯一键升级为 `(deviceId, provider, sessionId)`，彻底解决原 `Combined` 模式只能做粗糙累加、无法给出精确去重会话数的问题。
  - 若同一 `(provider, sessionId)` 因同步盘或目录复制出现在多个设备，按 `(firstTimestamp, lastTimestamp, totalInputTokens, totalOutputTokens)` 内容指纹识别为重复副本并只保留最新一条。

### 3.2 可插拔 `AccountResolver`（面向核心与未来 Provider）

将原仅服务 Claude 的 `src/claude-identity.ts` 抽离为统一的 `AccountResolver` 管道，按以下 4 级优先级为会话打标：

1. **会话原生标识**：直接读取 Provider 会话日志自带的账号/组织字段（若存在）。
2. **本地凭据观察日志（`account-log.v1.json`）**：
   - **Claude**：沿用 `identity-log.v1.json`（解析 `.claude.json` 的 `oauthAccount`）。
   - **Codex**：监听 `~/.codex/auth.json` 中的 `account_id` / JWT 账号摘要（仅存 SHA-256 前 12 位，不落盘明文 token）。
   - **ZCode / BigModel**：对本地保存的 BigModel API Key 计算不可逆短指纹，关联用户在 Settings/Plans 中配置的账号别名。
   - **Antigravity**：从 `antigravity-cli` 状态输出提取当前账号脱敏标识。
3. **显式规则映射（`config.json` 中 `accountRules`）**：支持按 `deviceId + provider / configDir / modelPrefix` 映射账号标签，使后续新增 `opencode`、`pi` 等多上游工具时无需改核心模型即可按模型前缀或配置路径归属账号。
4. **兜底归类**：无法反推账号的存量历史会话标为 `unattributed`，并允许用户为特定 `(deviceId, provider)` 配置默认兜底账号。

### 3.3 同步事实包与本地镜像存储

同步层传输规范化的**统计与元数据切片**（严禁包含 prompt、源码、文件全文与明文凭据），共 5 类数据域：

| 数据域 | 存储粒度与核心内容 | 同步策略 |
| --- | --- | --- |
| **Sessions 事实** | 按 `(deviceId, month)` 分片的 `CachedSession` 规范化记录（含 `device`、`account`、turns 分类/模型/工具/分支/PR 元数据） | 按 `sessionId + updatedAt` 增量 Push/Pull |
| **Daily 汇总** | 按 `(deviceId, day)` 归档的 `DailyCache` 切片（支撑 90 天会话老化后的长周期 durable 历史） | 按自然日增量 upsert |
| **Yield 归因** | 由源设备本地完成 Git 提交/回滚关联后的 `(sessionId → commits/reverted/abandoned)` 轻结果 | 随会话增量附带 |
| **Optimize Findings** | 源设备本地扫描产出的优化建议列表（带 `deviceId`、`computedAt`） | 每日或手动刷新后上报 |
| **Quota 快照** | `{ provider, accountId, accountLabel, deviceId, windows[], connection, planLabel, updatedAt }` | 每次 Quota 刷新后上报 |

- **本地持久化镜像路径**：`~/.cache/codeburn/mirrors/<deviceId>/`（目录 `0700`，文件 `0600`），与本机 `session-cache` / `daily-cache` 同级保存。

---

## 4. `home` 聚合服务与同步协议

### 4.1 `codeburn hub` 守护进程

- 新增轻量无头服务 `codeburn hub [--port 37461] [--data-dir ...]`，仅依赖 Node 运行时 24 小时驻留 `home` 节点，配合 `tailscale serve --bg --https=443 http://127.0.0.1:37461` 暴露私网 HTTPS。
- 合并并升级现有 `ios/scriptable/quota-bridge.mjs` 的能力，使 `home` 同时承担**多设备镜像汇聚中心**与**iPhone 小组件网关**。
- 认证机制：沿用 `src/sharing/identity.ts` 的自签证书指纹 + Bearer Token 校验；iPhone 小组件继续使用 64 位十六进制专用访问密钥。

### 4.2 核心 HTTP 接口契约

| 接口 | 用途说明 |
| --- | --- |
| `POST /api/v1/devices/register` | 新设备向 `home` 注册身份与证书指纹，获取同步凭证 |
| `GET /api/v1/devices` | 返回所有设备状态（`id`、`name`、`online`、`lastSyncAt`、已同步窗口）及可用账号列表 |
| `POST /api/v1/sync/push` | Spoke 提交自上次 watermark 之后变更的 Sessions / Daily / Yield / Optimize / Quota 切片，服务端按 `deviceId` 分区幂等落盘 |
| `GET /api/v1/sync/pull?exclude=<selfId>&cursors=<json>` | Spoke 拉取其他设备的增量变更并写入本机 `mirrors/<deviceId>/` |
| `GET /api/v1/quota?device=&account=` | 返回跨设备按 `(provider, accountId)` 去重后的多账号 Quota；同一账号取 `updatedAt` 最新且健康的快照；支持在 `home` 上可选配置独立只读凭据（如 BigModel API Key）直连刷新 |
| `GET /api/v1/devices/:id/session-why?sessionId=` | 按需透明代理向在线源设备请求 `sessions --id <id> --why` 诊断结果；目标设备离线时返回结构化 `device_offline` |
| `GET /codeburn-snapshot` / `/codeburn-usage` / `/codeburn-quota` | 向后兼容现有小组件路径，新增 `?device=all\|<id>&account=all\|<id>` 实时切片筛选参数 |

### 4.3 Spoke 同步时机与离线降级

- **定时增量**：桌面 App 及可选后台后台任务每 **2 分钟**执行一次轻增量 Push + Pull。
- **电源与退出钩子**：Electron 主进程监听 `powerMonitor.on('suspend')` 与 `app.on('will-quit')` 触发带 3 秒超时的快速增量 flush；监听 `powerMonitor.on('resume')` 立即执行 Pull + Push，最大限度减少合盖尾段丢失。
- **离线容错**：`home` 短暂不可达或设备外出断网时，本机桌面端与 Mac 小组件照常读取本机实时数据与磁盘上的历史镜像，待恢复联网后自动按 watermark 追平，不报错阻塞 UI。

---

## 5. 核心汇聚引擎与全页面改造

### 5.1 单一汇聚切入点与正交参数

CodeBurn 全部核心报告最终均调用 `src/parser.ts` 的 `parseAllSessions` 与 `src/usage-aggregator.ts` 的 `buildDurablePeriod`。在读取链路上增加统一的镜像加载与过滤器：

- **镜像合流**：根据 `--device` 参数决定读取本机、`mirrors/<deviceId>/` 或全量合流，并在构建 `ProjectSummary[]` 前完成跨设备重复副本指纹去重与 `account` 字段标准化。
- **CLI 正交筛选**：所有查询子命令（`status`、`sessions`、`models`、`spend`、`compare`、`compare-periods`、`yield`、`optimize`、`audit`、`export`）统一新增 `--device <all|local|id1,id2>` 与 `--account <all|id1,id2>`。
- **解除旧限制**：移除 `src/main.ts` 中“合并模式禁止与 `--provider`、`--project`、`--exclude`、`--claude-config-source` 共存”的校验，全部筛选均在本地汇聚数据集上统一执行。
- **IPC 桥接升级**：`app/electron/bridge-handlers.ts` 将全局选中的 `devices` 与 `accounts` 透传至全部数据通道，并写入渲染层 `overviewMemoKey` / `reportMemoKey` 缓存键。

### 5.2 全页面适配矩阵与固有边界

| 模块 / 页面 | 多设备 & 设备/账号筛选改造 |
| --- | --- |
| **TopBar（全局控制栏）** | 新增全局 **Device 选择器**与 **Account 选择器**（替代藏在 Settings 中的 `local/combined` 开关），与周期、自定义日期、Provider、项目范围完全正交 |
| **Shell（侧栏底栏 & 每日预算横幅）** | 跟随当前全局 Device/Account 筛选口径重算，不再写死本机 `current.cost` 与 `history.daily` |
| **Overview** | 全部卡片（Hero、昨日/7 日均值、热力图、效率评分、MTD 与月末预测、每日柱状图、Workflow、Coach、Signals、Yield、RoutingWhatIf、模型表、最贵会话、活动分布、账号拆分）统一走汇聚数据集；保留分设备占比列表并支持点击切换单设备筛选 |
| **Sessions** | 展示跨设备完整会话列表，行内标注设备角标与账号标签；支持多维筛选、排序与下钻；`Why` 诊断对本机直接读文件，对在线远端经 `home` 代理，对离线远端明确提示离线状态 |
| **Pull Requests** | 跨设备聚合同一 PR URL 的全部关联会话与费用 |
| **Spend**（Flow / By Branch / Punchcard） | 桑基图、分支花费与时间热力矩阵基于合流后的完整会话与时间线渲染 |
| **Models**（含 By Task & Audit） | 跨设备合并模型费用、Token、缓存命中率、任务分类与模型定价审计 |
| **Compare**（含 Cohort） & **Period Compare** | 跨设备模型对比、Cohort 队列分析、时间段对比与下钻至 Sessions 全量可用 |
| **Optimize** | 聚合展示各设备 Waste / Reverts / Abandoned / Fixes 并标注所属设备；**`Act` 一键改配置仅对本机 findings 开放**，远端条目提示需在目标设备执行 |
| **Plans** | 套餐消耗按当前筛选口径聚合；**Quota 面板升级为多账号卡片列表**，同账号跨设备去重取最新，不同账号并列展示并标注来源设备与更新时间 |
| **Settings** | 原 Devices 面板升级为 `home` Hub 连接配置、在线/离线设备及最后同步时间管理；新增账号别名与规则映射管理 |

> **三项固有单机边界处理原则**：(1) `Sessions → Why` 依赖原始对话日志，源机离线时降级提示不强行复制原始日志；(2) `Yield` 依赖源机本地 Git 仓库，由源机算完后随同步包上传；(3) `Optimize → Act` 涉及修改本机配置文件，仅允许操作当前所在机器。

---

## 6. macOS 与 iPhone 小组件 v2 方案

保持现有三大卡片（**今日用量 / 7 天趋势 / 套餐额度**）及黑胶唱盘/卡带视觉风格不变，升级底层快照与参数化筛选能力：

### 6.1 `snapshot.json` v2 Schema

- `app/electron/widget-snapshot.ts` 将快照升级至 `version: 2`，体积上限由 `32KB` 放宽至 `256KB`（继续保持原子写、`0600` 权限与时间戳栅栏校验）。
- 核心结构：
  - `devices`: `Array<{ id, name, online, lastSyncAt }>`
  - `accounts`: `Array<{ id, provider, label }>`
  - `usage.records`: 过去 7 天按 `(day, deviceId, accountId, agent)` 分组的紧凑明细（`[tokens, input, cached]`），小组件端可在任意筛选条件下即时求和并重算加权缓存命中率。
  - `quota.entries`: 跨设备去重后的多账号 Quota 列表 `Array<{ agent, accountId, accountLabel, deviceId, updatedAt, stale?, windows[] }>`。

### 6.2 macOS 桌面小组件

- 在 `mac/Widgets/CodeBurnWidgets.swift` 中利用 macOS 14+ 原生 `AppIntents` 将 `StaticConfiguration` 升级为 `AppIntentConfiguration`：
  - 定义 `CodeBurnWidgetIntent`（`device: DeviceEntity` 默认全部、`account: AccountEntity` 默认全部）；
  - `EntityQuery` 从 `snapshot.json` v2 动态读取可用设备与账号选项；
  - 支持在桌面同时摆放多张小组件分别绑定不同设备或账号；非全选时在卡片副标题显示紧凑筛选角标；套餐额度卡片在中/大号尺寸下按账号分组对齐，小号优先展示剩余比例最低的活跃窗口。

### 6.3 iPhone Scriptable 小组件

- `ios/scriptable/install-mac.mjs` 改为绑定 `home` 的 Tailscale HTTPS 域名（如 `https://home.<tailnet>.ts.net`），不再依赖笔记本运行本地进程。
- `ios/scriptable/quota-widget.js` 扩展 `args.widgetParameter` 解析：
  - 完全向后兼容旧参数：`light`、`dark`、`walnut`；
  - 支持键值参数：`finish=dark;device=all;account=all`（可缺省任意键，单独写 `device=mbp` 或 `account=work`）；
  - 请求 `home` 网关时附带筛选参数（或拉取 v2 完整快照在本地过滤），继续保留离线/断网缓存展示与“上次同步时间”脚注。

---

## 7. 分阶段实施里程碑与验收标准

| 阶段 | 核心交付 | 关键验收标准 |
| --- | --- | --- |
| **M1：同步底座与账号归因** | `AccountResolver`（Claude / Codex / ZCode / Antigravity + 规则映射）；`codeburn hub` 服务与增量 Push/Pull 协议；本地镜像存储与 Electron `suspend`/`resume`/`will-quit` 钩子 | A 机产生消费并合盖，B 机开机 5 秒内同步到完整历史；`home` 断网时 A/B 均正常离线启动无报错；同账号跨设备 Quota 正确去重 |
| **M2：核心汇聚与 CLI 全命令** | `parseAllSessions` 与 `buildDurablePeriod` 透明合并本地与镜像数据；全 CLI 子命令支持 `--device` × `--account` 正交筛选；`session-why` 代理 | `status` / `sessions` / `models` / `spend` / `compare` / `compare-periods` / `yield` / `optimize` 在多维组合筛选下口径一致且单测通过 |
| **M3：桌面端全页面改造** | TopBar 全局 Device/Account 选择器；全 10 页面、侧栏底栏与预算横幅接入；Plans 多账号 Quota 卡片；Settings Hub 与账号规则管理 | 切换任意设备/账号后 10 个页面、下钻跳转、导航历史与离线状态表现一致 |
| **M4：Mac + iPhone 小组件 v2 与菜单栏** | `snapshot.json` v2；macOS `AppIntentConfiguration` 筛选；iPhone 对接 `home` 与参数化筛选；macOS 菜单栏同步升级 | 笔记本合盖后 iPhone 仍可从 `home` 正常刷新多设备数据；Mac/iPhone 小组件均支持独立按设备/账号筛选并保持原有外观与缓存降级体验 |

### 已确认部署环境（`home` 节点）

- **`home` 节点环境**：**Intel macOS（`x86_64`）**，24 小时开机运行。
- **服务托管**：`codeburn hub` 仅依赖纯 Node.js（Node ≥ 22.15.0，CLI 产物与 `node:sqlite` 均架构无关），默认通过 macOS 用户级 `LaunchAgent`（`~/Library/LaunchAgents/local.codeburn.hub.plist`，`RunAtLoad` + `KeepAlive`，与 `ios/scriptable/install-mac.mjs` 同款托管模式）配合 `tailscale serve --bg --https=443 http://127.0.0.1:37461` 暴露私网 HTTPS。
- **Intel macOS 兼容约束**：不得硬编码 Apple Silicon 的 `/opt/homebrew/bin` 路径，Node 路径优先使用 `process.execPath`（支持环境变量覆盖），`tailscale` 等系统命令探测需同时兼容 `/usr/local/bin`、`/opt/homebrew/bin` 与 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`。
