# CodeBurn 全方位多设备支持 — 可执行实施计划

> **For agentic workers:** 本文档可直接用于按任务拆解执行（单 Agent 顺序推进，或按第 0.3 节并行泳道分派子 Agent）。每个子步骤使用 checkbox（`- [ ]`）追踪，开始改动前请先阅读关联架构设计文档。

- **架构设计源**：[architecture.md](./architecture.md)
- **总体架构与数据流图**：[architecture-diagram.html](./assets/architecture-diagram.html)（静态图：[architecture-diagram.light.svg](./assets/architecture-diagram.light.svg)）
- **`home` 节点环境**：Intel macOS（`x86_64`），24h 常在线，默认通过 macOS 用户级 `LaunchAgent` 托管 `codeburn hub`。
- **目标范围**：在保留现有全部 10 个桌面页面、CLI 报告、macOS 菜单栏与 Mac/iPhone 小组件能力的前提下，以 24 小时在线 `home` 节点为主聚合点，完成全维度多设备汇聚与按设备/账号正交筛选。

---

## 0. Agent 执行总则与约束

### 0.1 构建与测试命令速查

| 域 | 用途 | 命令 |
| --- | --- | --- |
| Core CLI | TypeScript 类型检查 | `npx tsc --noEmit` |
| Core CLI | 构建 CLI 与 parse-worker | `npm run build:cli` |
| Core CLI | 主测试集（排除锁并发套件） | `npm test` |
| Core CLI | 缓存锁专项测试 | `npm run test:locks` |
| Desktop (Electron + React) | 类型检查 | `npm --prefix app run typecheck` |
| Desktop (Electron + React) | 构建 main + renderer | `npm --prefix app run build` |
| Desktop (Electron + React) | 前端与 Electron 单测 | `npm --prefix app test` |
| Widgets | Mac snapshot + iPhone Scriptable 单测 | `npm run test:widgets` |
| Widgets (macOS) | 打包验证嵌入式 Widget Extension | `npm --prefix app run package:widgets` |
| macOS 菜单栏 | Swift 单测 | `cd mac && swift test` |

### 0.2 全局红线与不变量

1. **隐私与凭据红线**：同步事实包（`Sessions` / `Daily` / `Yield` / `Optimize` / `Quota`）与日志严禁包含 prompt 正文、代码 diff、bash 敏感参数以及明文 API Key / OAuth Token；账号标识仅存储不可逆短 hash（SHA-256 前 12 位）或用户别名。
2. **读路径本地化**：所有展示端与 CLI 查询保持零跨网延迟，仅读取本机实时数据 + `~/.cache/codeburn/mirrors/<deviceId>/`；唯一按需联网接口为远端在线会话的 `sessions --id <id> --why` 代理。
3. **绝对向后兼容**：
   - 未传 `--device` / `--account` 时，所有现有 CLI/IPC 参数形状、输出结构与既有单测断言必须 100% 保持通过；
   - 必须兼容旧 Claude `identity` 字段、`snapshot.json` v1 结构，以及 iPhone Scriptable 旧参数（`light` / `dark` / `walnut`）。
4. **权限与原子落盘**：所有镜像目录强制 `0700`，镜像文件、状态游标与凭据文件强制 `0600`；写入必须使用“同目录随机临时文件 + `rename`”原子替换。
5. **Intel macOS（`x86_64`）兼容性**：
   - `codeburn hub` 仅依赖纯 Node.js 产物（`dist/cli.js` / `dist/main.js` / `dist/parse-worker.js`），不引入架构绑定原生 addon、不依赖 Electron GUI；
   - `LaunchAgent` 与安装脚本严禁硬编码 `/opt/homebrew/bin/*`，Node 路径一律取 `process.execPath`（允许 `CODEBURN_HUB_NODE` 覆盖），系统工具探测须兼容 `/usr/local/bin`（Intel Homebrew）、`/opt/homebrew/bin` 与 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`。

### 0.3 任务依赖与并行泳道

```text
M1: T1.1 ──► T1.2 ──┬──► T1.4 ──► T1.5 ──┐
         └── T1.3 ──┘                    │
                                         ▼
M2:                 T2.1 ──► T2.2 ──► T2.3 ──► T2.4
                                         │
                    ┌────────────────────┴────────────────────┐
                    ▼                                         ▼
M3:               T3.1 ──► T3.2 ──┬──► T3.3           M4:   T4.1 ──► T4.2
                                  └──► T3.4                      └──► T4.3
```

- **可并行组**：`T1.2` 与 `T1.3` 无写文件冲突可并行；`T3.3` 与 `T3.4` 无写文件冲突可并行；`M3` 全部完成后（或在 `T3.1` 确定 Schema 后）`T4.2` 与 `T4.3` 可并行，且 `T4.1` 可与 `T3.2`–`T3.4` 并行推进。

---

## M1：同步底座与账号归因

### Task T1.1: 扩展核心数据模型与配置 Schema

- **前置依赖**：无
- **涉及文件**：
  - Modify: `src/types.ts`
  - Modify: `src/config.ts`
  - Modify: `src/daily-cache.ts`
  - Create: `tests/multi-device-config.test.ts`

- [x] **Step 1: 扩展 `SessionSummary` 与多设备/账号类型**
  - 在 `src/types.ts` 中定义并导出 `DeviceRef`（`{ id: string; name: string }`）、`AccountRef`（`{ id: string; provider: string; label: string; plan?: string }`）及 `AccountRule`（`{ id: string; label: string; provider: string; deviceId?: string; configDir?: string; modelPrefix?: string; plan?: string }`）。
  - 在 `SessionSummary` 中新增可选字段 `device?: DeviceRef` 与 `account?: AccountRef`（保留原有 `identity` 字段注释与类型兼容）。
- [x] **Step 2: 扩展 `CodeburnConfig` 与读写校验**
  - 在 `src/config.ts` 的 `CodeburnConfig` 中新增：
    - `hubs?: Array<{ id: string; name: string; url: string; fingerprint?: string }>`
    - `deviceName?: string`
    - `accountRules?: AccountRule[]`
    - `accountAliases?: Record<string, string>`（`accountId -> label`）
    - `deviceDefaultAccounts?: Record<string, Record<string, string>>`（`deviceId -> provider -> accountId`）
  - 确保旧版无上述字段的 `config.json` 读取与写回保持原字段无损。
- [x] **Step 3: 扩展 `DailyCache` 可选切片维度**
  - 在 `src/daily-cache.ts` 中为日汇总记录补充可选 `byAccount?: Record<string, DayStatsSlice>`（兼容老缓存文件无此字段时的反序列化，不破坏现有 cache version 迁移测试）。
- [x] **Step 4: 编写并运行单元测试**
  - 创建 `tests/multi-device-config.test.ts`，覆盖新配置字段读写、未知字段保留与旧 `config.json` 兼容。
  - Run: `npx vitest run tests/multi-device-config.test.ts && npx tsc --noEmit`

---

### Task T1.2: 实现可插拔 `AccountResolver` 管道

- **前置依赖**：`T1.1`
- **涉及文件**：
  - Create: `src/account-resolver.ts`
  - Modify: `src/claude-identity.ts`
  - Create: `tests/account-resolver.test.ts`

- [x] **Step 1: 定义 `AccountResolver` 4 级解析接口与观察日志**
  - 在 `src/account-resolver.ts` 中实现 `account-log.v1.json` 读写（`~/.config/codeburn/account-log.v1.json`，`0600` 权限，原子写）与核心函数 `applyAccounts(projects: ProjectSummary[], opts: { deviceId: string; config?: CodeburnConfig }): Promise<ProjectSummary[]>`。
  - 解析优先级严格按以下顺序：
    1. **会话原生标识**：若会话本身已携带 `account`（或兼容映射的 Claude `identity`），直接规范化保留；
    2. **本地凭据观察日志**：
       - `claude`：复用 `src/claude-identity.ts` 的 `observeClaudeIdentities()` 与 `identityAt()`；
       - `codex`：读取 `~/.codex/auth.json` 中的 `tokens.account_id` / JWT `email` 摘要并取 `sha256(...).slice(0, 12)`，绝不落盘明文 token；
       - `zcode`：对本地 BigModel Key（支持外部注入或 macOS Keychain 摘要器）计算不可逆 12 位指纹；
       - `antigravity`：提取 `antigravity-cli` 当前账号脱敏摘要；
    3. **显式规则映射（`accountRules`）**：按 `deviceId`、`provider`、`session.source?.path`（`configDir`）、主模型名/前缀（`modelPrefix`）匹配规则——直接支撑后续 `opencode` / `pi` 等多上游工具；
    4. **兜底归属**：命中 `deviceDefaultAccounts[deviceId][provider]` 则归入该默认账号，否则归入 `unattributed`。
  - 最后按 `accountAliases` 覆盖展示 `label`。
- [x] **Step 2: 保持 `claude-identity.ts` 向后兼容**
  - 保留 `src/claude-identity.ts` 现有导出函数签名，内部可向 `account-resolver.ts` 暴露可复用的 `resolveClaudeAccountForSession(...)`。
- [x] **Step 3: 编写并运行单元测试**
  - 创建 `tests/account-resolver.test.ts`，验证 4 级优先级覆盖、Codex/ZCode 短 hash 脱敏、`opencode`/`pi` 模拟规则匹配及 `unattributed` 兜底。
  - Run: `npx vitest run tests/account-resolver.test.ts && npx tsc --noEmit`

---

### Task T1.3: 实现分区镜像存储、指纹去重与 Quota 去重器

- **前置依赖**：`T1.1`
- **涉及文件**：
  - Create: `src/hub/types.ts`
  - Create: `src/hub/mirror-store.ts`
  - Create: `src/hub/quota-dedup.ts`
  - Create: `tests/hub-mirror-store.test.ts`
  - Create: `tests/hub-quota-dedup.test.ts`

- [x] **Step 1: 定义同步协议与镜像包 Schema（`src/hub/types.ts`）**
  - 定义 `DeviceRegistration`、`SyncPushRequest`、`SyncPullResponse`、`RemoteMirrorBundle`（含 `sessionsByMonth`、`dailyEntries`、`yieldRecords`、`optimizeFindings`、`quotaSnapshots`、`cursor`）与 `WidgetQuotaSnapshot`。
  - 在类型及校验器 `sanitizeOutboundSession()` 中显式剔除任何 `prompt`、`diff`、`bashCommands` 敏感内容与凭据字段。
- [x] **Step 2: 实现分区持久化存储（`src/hub/mirror-store.ts`）**
  - 实现 `MirrorStore(rootDir = path.join(getCodeburnCacheDir(), 'mirrors'))`：
    - 目录按 `<deviceId>/` 隔离，目录权限 `0700`，文件权限 `0600`，所有写入走临时文件 + `rename`；
    - 支持按 `(deviceId, month)` 幂等 upsert 会话摘要（保留 `updatedAt` 较新者）与按 `(deviceId, day)` upsert `DailyCache` 切片；
    - 支持读写 `yield.json`、`optimize.json`、`quota.json` 及 `devices-meta.json`（含 `lastSyncAt`、`cursors`）。
  - 实现跨设备重复副本去重 `dedupeCrossDeviceSessions(sessions)`：
    - 主键 `(deviceId, provider, sessionId)`；
    - 对同 `(provider, sessionId)` 跨设备出现且 `(firstTimestamp, lastTimestamp, totalInputTokens, totalOutputTokens)` 完全一致的副本，保留 `deviceId` 较优先或 `updatedAt` 最新的一份并记录去重标记。
- [x] **Step 3: 实现 Quota 跨设备去重聚合（`src/hub/quota-dedup.ts`）**
  - 实现 `dedupeQuotaSnapshots(snapshots)`：按 `(provider, accountId)` 分组，优先取 `connection === 'connected'` 且 `updatedAt` 最新的快照；若全部为临时失败（`transientFailure`/`stale`）且存在历史健康快照，则返回最后健康快照并置 `stale: true`。
- [x] **Step 4: 编写并运行单元测试**
  - 创建 `tests/hub-mirror-store.test.ts` 与 `tests/hub-quota-dedup.test.ts`，覆盖并发幂等 upsert、跨设备同 session 指纹去重、权限校验、敏感字段拦截与 Quota 去重边界。
  - Run: `npx vitest run tests/hub-mirror-store.test.ts tests/hub-quota-dedup.test.ts`

---

### Task T1.4: 实现 `codeburn hub` 聚合服务与部署模板

- **前置依赖**：`T1.2`, `T1.3`
- **涉及文件**：
  - Create: `src/hub/server.ts`
  - Create: `src/hub/deploy-templates.ts`
  - Modify: `src/main.ts`
  - Create: `tests/hub-server.test.ts`

- [x] **Step 1: 实现无头聚合服务 `HubServer`（`src/hub/server.ts`）**
  - 实现纯 Node HTTP(S) 服务（默认监听 `127.0.0.1:37461` 供 `tailscale serve` 反代，或直接支持 TLS/mTLS 绑定）：
    - 复用 `src/sharing/identity.ts` 指纹与 Bearer Token 鉴权设备管理接口；小组件接口支持 `64-hex` access key（与 `ios/scriptable/quota-bridge.mjs` 对齐）。
    - 注册路由：
      - `POST /api/v1/devices/register`：注册/更新设备信息并签发设备同步 Token；
      - `GET /api/v1/devices`：列出全量设备在线状态、`lastSyncAt`、已同步区间与观测账号表；
      - `POST /api/v1/sync/push`：校验并按 `deviceId` 分区幂等写入 `MirrorStore`，更新 watermark；
      - `GET /api/v1/sync/pull?exclude=<id>&cursors=<json>`：返回其他设备增量变更包及最新 `cursors`；
      - `GET /api/v1/quota?device=&account=`：调用 `dedupeQuotaSnapshots()` 返回合并后多账号 Quota（可选合并 `home` 本机配置的可直连凭据刷新结果）；
      - `GET /api/v1/devices/:id/session-why?sessionId=`：若目标设备已登记可达反向回调/在线状态则透明代理诊断请求，否则返回 HTTP 503 `{ error: 'device_offline', deviceId }`；
      - `GET /codeburn-snapshot` / `/codeburn-usage` / `/codeburn-quota`（支持 `?device=all|<id>&account=all|<id>`）与 `/codeburn-vinyl/:finish-:frame.png`（静态资源直接提供，兼容旧客户端）。
- [x] **Step 2: 生成 macOS LaunchAgent 托管与接入 CLI（`src/hub/deploy-templates.ts`, `src/main.ts`）**
  - 在 `deploy-templates.ts` 中聚焦实现 macOS `LaunchAgent` plist 生成与 `launchctl bootstrap/bootout` 安装卸载（标签 `local.codeburn.hub`，路径 `~/Library/LaunchAgents/local.codeburn.hub.plist`，`RunAtLoad` + `KeepAlive`，参考 `ios/scriptable/install-mac.mjs`，Node 路径使用 `CODEBURN_HUB_NODE || process.execPath`，兼容 Intel `x86_64` 与 Apple Silicon `arm64`，不实现 Linux systemd / Docker 模板）。
  - 在 `src/main.ts` 中注册 `codeburn hub`（启动常驻服务，`--port`、`--data-dir`、`--widget-key-file`）、`codeburn hub register <url>`、`codeburn hub status`、`codeburn hub install-service`（默认安装 macOS `LaunchAgent`，输出 `tailscale serve --bg --https=443 http://127.0.0.1:37461` 与防休眠提示）及 `codeburn hub uninstall-service`。
- [x] **Step 3: 编写并运行单元测试**
  - 创建 `tests/hub-server.test.ts`，在随机本地端口启动 `HubServer`，验证设备注册、未鉴权 401、增量 Push/Pull 幂等性、Quota 去重、离线 `session-why` 响应与小组件接口筛选。
  - Run: `npx vitest run tests/hub-server.test.ts && npx tsc --noEmit`

---

### Task T1.5: 实现 Spoke 增量同步客户端与 Electron 电源钩子

- **前置依赖**：`T1.4`
- **涉及文件**：
  - Create: `src/hub/client.ts`
  - Modify: `src/main.ts`
  - Create: `app/electron/hub-syncer.ts`
  - Modify: `app/electron/main.ts`
  - Create: `tests/hub-client.test.ts`
  - Create: `app/electron/hub-syncer.test.ts`

- [x] **Step 1: 实现 Spoke 同步客户端（`src/hub/client.ts`）**
  - 读取 `config.json` 中 `hubs[]`，按顺序尝试健康 Hub（支持多节点主备故障转移）；
  - 实现 `syncOnce(opts)`：
    1. 收集本机自上次 `pushCursor` 之后变更的 Sessions、Daily、源端预计算的 Yield 归因、最新 Optimize findings 及本机最新 Quota 快照，执行 `sanitizeOutboundSession()` 后 Push；
    2. 调用 `/api/v1/sync/pull` 拉取其他设备增量变更并写入本地 `MirrorStore`；
    3. 任何网络错误或 Hub 离线时记录 `lastSyncError` 并安全返回（绝不抛出未捕获异常阻塞本机流程）。
  - 在 `src/main.ts` 增加 `codeburn hub sync [--force] [--format json]`，并在 `src/sharing/host.ts` 相关配置中保留已有 P2P 分享能力不回归。
- [x] **Step 2: 接入 Electron 周期同步与休眠/退出钩子（`app/electron/hub-syncer.ts`, `app/electron/main.ts`）**
  - 创建 `startHubSyncer()`：每 2 分钟执行一次增量 Push + Pull；同步附加主进程 `QuotaService` 最新结果；
  - 在 `app/electron/main.ts` 中挂载：
    - `powerMonitor.on('suspend')`：触发不超过 3 秒超时的快速增量 flush；
    - `powerMonitor.on('resume')`：延迟 1 秒后立即执行一次 Pull + Push；
    - `app.on('will-quit')`：触发不超过 3 秒超时的快速 flush 后放行退出。
- [x] **Step 3: 编写并运行测试**
  - 创建 `tests/hub-client.test.ts`（mock/回环 Hub 测试故障转移、cursor 推进、离线降级）与 `app/electron/hub-syncer.test.ts`（测试 `suspend`/`resume`/`will-quit` 触发与超时保护）。
  - Run: `npx vitest run tests/hub-client.test.ts && npm --prefix app test -- hub-syncer.test.ts`

---

## M2：核心汇聚引擎与 CLI 全命令支持

### Task T2.1: 统一数据汇聚切入点与跨设备唯一键

- **前置依赖**：`T1.3`, `T1.5`
- **涉及文件**：
  - Modify: `src/parser.ts`
  - Modify: `src/usage-aggregator.ts`
  - Modify: `src/sessions-report.ts`
  - Create: `tests/multi-device-aggregation.test.ts`

- [x] **Step 1: 升级 `parseAllSessions` 支持本地 + 镜像透明合流与正交过滤**
  - 修改 `src/parser.ts` 的 `parseAllSessions(dateRange, providerFilter, opts)`：新增可选参数 `devices?: string[]`（`'all' | 'local' | string[]`）与 `accounts?: string[]`。
  - 默认未传或传 `['local']` 时走现有逻辑，保证既有测试与性能完全不受影响；
  - 当包含远端设备时，从 `MirrorStore` 加载对应时间窗口内指定设备的 Sessions 镜像，经 `dedupeCrossDeviceSessions()` 去重后与本机解析结果合并；
  - 调用 `applyAccounts()` 统一补全本机与镜像会话的 `device` 与 `account` 字段，并新增 `filterProjectsByDevice()` 与 `filterProjectsByAccount()`，与现有 `filterProjectsByName`、`filterProjectsByClaudeConfigSource` 正交执行。
- [x] **Step 2: 升级 `buildDurablePeriod` 与 `sessions-report.ts`**
  - 在 `src/usage-aggregator.ts` 中，当 `devices` 包含远端设备或指定 `accounts` 时，合并远端 `MirrorStore` 中的 `dailyEntries`（当源会话已老化超过 90 天时直接由 `dailyEntries` 承接，保持与本机 `daily-cache` 一致的口吻）并应用账号过滤。
  - 在 `src/sessions-report.ts` 中：
    - 更新 `sessionIdentity(session)`：若存在 `session.device?.id` 则前缀纳入 `${session.device.id}\u0000`（未传时兼容原格式）；
    - 为 `SessionRow` 增加可选 `device?: DeviceRef` 与 `account?: AccountRef`，保证 JSON 与表格渲染可用。
- [x] **Step 3: 编写并运行测试**
  - 创建 `tests/multi-device-aggregation.test.ts`，验证本地 + 2 台模拟远端设备合并后 Cost/Tokens/Calls/Unique Sessions/Cache Hit/Top Models/By Branch/By PR 数值精准，以及重复会话跨设备去重正确。
  - Run: `npx vitest run tests/multi-device-aggregation.test.ts && npm test`

---

### Task T2.2: Yield / Optimize 镜像合流与 `session-why` 代理

- **前置依赖**：`T2.1`
- **涉及文件**：
  - Modify: `src/yield.ts`
  - Modify: `src/optimize.ts`
  - Modify: `src/session-why.ts`
  - Create: `tests/multi-device-yield-optimize-why.test.ts`

- [x] **Step 1: `yield.ts` 合并源设备预计算结果**
  - 在 `src/yield.ts` 中增加 `{ devices, accounts }` 筛选支持：本机继续本地 Git 归因；远端设备直接读取 `MirrorStore` 中同步过来的源设备预计算 Yield 归因结果（按日期、项目与账号过滤后合并汇总），绝不在本地重算远端仓库。
- [x] **Step 2: `optimize.ts` 合并远端 findings 并标注设备归属**
  - 在 `src/optimize.ts` 中扩展每条 finding 支持可选 `device?: DeviceRef` 与 `local?: boolean`；多设备模式下合并 `MirrorStore` 的各设备最新 `optimizeFindings`（按设备/账号过滤），本机条目 `local: true`，远端条目 `local: false`。
- [x] **Step 3: `session-why.ts` 支持远端会话透明代理与离线降级**
  - 在 `src/session-why.ts` 中当传入会话 ID（或 `deviceId\0provider\0sessionId`）属于远端设备时，调用 `hub/client` 请求 `GET /api/v1/devices/:id/session-why`；若源设备离线返回结构化降级结果 `{ available: false, reason: 'device_offline', deviceName }` 而非抛栈崩溃。
- [x] **Step 4: 编写并运行测试**
  - 创建 `tests/multi-device-yield-optimize-why.test.ts`，验证 Yield 汇总、Optimize 设备标签区分与 `session-why` 在线代理/离线降级。
  - Run: `npx vitest run tests/multi-device-yield-optimize-why.test.ts`

---

### Task T2.3: CLI 全子命令正交参数与 `serve.ts` 联动

- **前置依赖**：`T2.1`, `T2.2`
- **涉及文件**：
  - Modify: `src/main.ts`
  - Modify: `src/serve.ts`
  - Modify: `src/menubar-json.ts`
  - Create: `tests/cli-device-account-flags.test.ts`
  - Create: `tests/serve-multi-device.test.ts`

- [x] **Step 1: 为所有查询子命令新增 `--device` 与 `--account`**
  - 在 `src/main.ts` 中抽取共享 option helper，为 `status`、`report`、`overview`、`models`、`sessions`、`compare`、`compare-periods`、`yield`、`spend`、`optimize`、`audit`、`export` 统一注册 `--device <spec>`（如 `all`、`local`、`dev1,dev2`）与 `--account <spec>`（如 `all`、`acc1,acc2`）。
  - 移除 `status` 命令中 `--scope combined` 禁止与 `--provider`、`--project`、`--exclude`、`--claude-config-source` 共存的报错校验；将 `--scope combined` 兼容映射为基于新本地镜像汇聚（`devices = 'all'`），若未配置 Hub 且仅存在旧 P2P `remote-devices.json` 时平滑回退旧逻辑。
- [x] **Step 2: 更新 `MenubarPayload` 与 `serve.ts` 白名单**
  - 在 `src/menubar-json.ts` 中为 `MenubarPayload.current.topSessions[]` 增加可选 `device?: DeviceRef`、`account?: AccountRef`，并在根对象补充可选 `availableDevices`、`availableAccounts` 与 `activeFilter` 元数据。
  - 在 `src/serve.ts` 的 `SERVE_OPTIONS` 中为上述全部命令放行 `--device` 与 `--account`；同时监听/校验 `mirrors/` 目录最新修改时间戳（mtime/generation），当镜像更新时自动失效常驻 `serve` 的输出 memo，防止返回旧镜像数据。
- [x] **Step 3: 编写并运行测试**
  - 创建 `tests/cli-device-account-flags.test.ts` 与 `tests/serve-multi-device.test.ts`，校验参数解析、`--device` 与 `--provider`/`--project` 正交组合不再报错、`serve` 白名单放行及镜像变更 memo 失效。
  - Run: `npx vitest run tests/cli-device-account-flags.test.ts tests/serve-multi-device.test.ts && npx tsc --noEmit && npm run build:cli`

---

### Task T2.4: M1 + M2 端到端集成验收测试

- **前置依赖**：`T2.3`
- **涉及文件**：
  - Create: `tests/multi-device-e2e.test.ts`

- [x] **Step 1: 编写全链路集成测试**
  - 在 `tests/multi-device-e2e.test.ts` 中起一个回环 `HubServer`，模拟两台设备（`macbook-pro`、`home-mini`）拥有各自本地日志与重叠账号：
    1. 设备 A 写入消费并 Push 后模拟“合盖离线”；
    2. 设备 B 开机 Pull，校验本地 `MirrorStore` 完整性与隐私字段剥离；
    3. 分别执行 `parseAllSessions` / `buildDurablePeriod` 校验 `all`、单设备、单账号、`设备 × 账号 × provider × project` 组合计算一致；
    4. 校验同账号跨设备 Quota 去重且仅展示最新健康值；
    5. 关闭 Hub 模拟断网，校验设备 B 本地与镜像历史读取 0 报错降级可用。
- [x] **Step 2: 运行 Core 全量验证**
  - Run: `npx vitest run tests/multi-device-e2e.test.ts && npm test && npm run test:locks`

---

## M3：Electron 桌面端全页面改造

### Task T3.1: IPC 桥接、多账号 Quota 服务与渲染层缓存键升级

- **前置依赖**：`T2.3`
- **涉及文件**：
  - Modify: `app/electron/quota/types.ts`
  - Modify: `app/electron/quota/index.ts`
  - Modify: `app/electron/bridge-handlers.ts`
  - Modify: `app/electron/preload.ts`
  - Modify: `app/renderer/lib/types.ts`
  - Modify: `app/renderer/lib/ipc.ts`
  - Modify: `app/renderer/lib/reportMemoKey.ts`
  - Modify: `app/renderer/lib/navHistory.ts`
  - Modify: `app/electron/main.test.ts`
  - Modify: `app/electron/quota/index.test.ts`
  - Create: `app/renderer/lib/reportMemoKey.test.ts`

- [x] **Step 1: 扩展 `QuotaProvider` 与多账号聚合读取**
  - 在 `app/electron/quota/types.ts` 中为 `QuotaProvider` 增加可选 `accountId?: string`、`accountLabel?: string`、`deviceId?: string`、`deviceName?: string`、`updatedAt?: string`。
  - 在 `app/electron/quota/index.ts` 中新增 `getMergedQuota(opts)`：获取本机实时 Quota 后，与本地同步缓存或 Hub `/api/v1/quota` 返回的远端条目执行 `dedupeQuotaSnapshots()`，按 `(provider, accountId)` 返回去重后的多账号列表（未开启多设备时保持原数组结构）。
- [x] **Step 2: 扩展 IPC 通道与 argv 构造（严格保留旧默认行为）**
  - 在 `app/electron/bridge-handlers.ts` 与 `app/electron/preload.ts` 中：
    - 为 `getOverview`、`getTimeline`、`getPlans`、`getModels`、`getSessions`、`getSessionsContributions`、`getCompareModels`、`getCompare`、`getPeriodCompare`、`getPeriodCompareSessions`、`getCompareCohortModels`、`getCompareCohort`、`getYield`、`getSpendFlow`、`getBranchSpend`、`getOptimizeReport`、`getOptimizeSnapshot`、`getAudit`、`exportData` 增加可选尾参 `deviceAccountScope?: { devices?: string[]; accounts?: string[] }`（未传或空时**不追加任何新 CLI flag**，确保 `app/electron/main.test.ts` 现有全量 argv 断言不破裂）；
    - 新增 IPC 通道：`codeburn:hubStatus`、`codeburn:hubSyncNow`、`codeburn:hubRegister`、`codeburn:getAccountConfig`、`codeburn:saveAccountConfig`、`codeburn:getMergedQuota`。
- [x] **Step 3: 更新渲染层类型与缓存键**
  - 更新 `app/renderer/lib/types.ts`、`app/renderer/lib/ipc.ts`、`app/renderer/lib/navHistory.ts`；
  - 修改 `app/renderer/lib/reportMemoKey.ts` 与 `overviewMemoKey`（`App.tsx`），将 `devicesKey` 与 `accountsKey` 编入缓存键，确保切换设备或账号不会误命中旧缓存快照。
- [x] **Step 4: 更新并运行测试**
  - Run: `npm --prefix app run typecheck && npm --prefix app test -- main.test.ts quota/index.test.ts reportMemoKey.test.ts`

---

### Task T3.2: TopBar 全局 Device/Account 选择器与 Shell 适配

- **前置依赖**：`T3.1`
- **涉及文件**：
  - Create: `app/renderer/components/DevicePicker.tsx`
  - Create: `app/renderer/components/AccountPicker.tsx`
  - Modify: `app/renderer/components/TopBar.tsx`
  - Modify: `app/renderer/App.tsx`
  - Modify: `app/renderer/styles/plain.css`
  - Modify: `app/renderer/styles/indigo.css`
  - Modify: `app/renderer/App.test.tsx`
  - Create: `app/renderer/components/DevicePicker.test.tsx`

- [x] **Step 1: 实现 `DevicePicker` 与 `AccountPicker` 组件**
  - `DevicePicker`：支持“全部设备”、单选某设备（标注本机/在线/离线最后同步时间）或多选设备集合；
  - `AccountPicker`：按 Provider 分组列出已观测账号与 `accountRules` 账号，支持“全部账号”、单选或多选，并在缺失同步设备时优雅降级仅显示本机项。
- [x] **Step 2: 接入 `TopBar.tsx` 与 `App.tsx` 全局状态**
  - 在 `App.tsx` 中维护持久化状态 `selectedDevices` 与 `selectedAccounts`（支持在 `NavHistory` 中随导航记录恢复），并在 `scopeCaption` 中清晰展示当前设备与账号范围；
  - 移除 `onProviderSelect` / `onConfigSelect` / `projectFiltered` 中“自动把 `combined` 踢回 `local`”的旧耦合逻辑（设备筛选与 Provider/项目筛选现在完全正交）；
  - 修复 Shell 组件：
    - `StatusLine`（左侧栏底部金额）：不再只读未筛选本机数，而是读取当前 `{ devices, accounts }` 筛选下的最新 `overview.data`；
    - `DailyBudgetBanner`：支持基于当前筛选后的 `history.daily` 评估每日预算；
    - 后台 `prefetch` 队列将当前 `{ devices, accounts }` 传入预热请求并存入对应 memo key。
- [x] **Step 3: 编写并运行测试**
  - 创建 `app/renderer/components/DevicePicker.test.tsx` 并更新 `app/renderer/App.test.tsx`，验证全局筛选切换、与 Provider/项目筛选正交共存、StatusLine 与预算横幅联动。
  - Run: `npm --prefix app run typecheck && npm --prefix app test -- App.test.tsx DevicePicker.test.tsx`

---

### Task T3.3: 全业务页面适配（9 个分析页）

- **前置依赖**：`T3.2`
- **涉及文件**：
  - Modify: `app/renderer/sections/Overview.tsx`
  - Modify: `app/renderer/sections/Sessions.tsx`
  - Modify: `app/renderer/sections/SessionView.tsx`
  - Modify: `app/renderer/sections/PullRequests.tsx`
  - Modify: `app/renderer/sections/Spend.tsx`
  - Modify: `app/renderer/sections/Models.tsx`
  - Modify: `app/renderer/sections/Compare.tsx`
  - Modify: `app/renderer/sections/PeriodCompare.tsx`
  - Modify: `app/renderer/sections/Optimize.tsx`
  - Modify: 对应 `app/renderer/sections/*.test.tsx`

- [x] **Step 1: 升级 `Overview.tsx` 全面接入汇聚数据**
  - 移除“仅 Hero 读 `combined`，其余图表与表格仍读本机”的旧隔离逻辑；Hero、昨日/7 日均值/环比、热力图、效率评分、MTD 与月末预测、每日柱状图、Workflow、Coach、Signals、Yield、RoutingWhatIf、模型表、最贵会话、活动分布、账号拆分统一由 `{ devices, accounts }` 筛选后的汇聚数据驱动。
  - `CombinedDevices` 组件支持点击某台设备行一键将该设备设为全局筛选（再点可恢复全部）。
- [x] **Step 2: 升级 `Sessions.tsx` & `SessionView.tsx`**
  - 所有列表请求透传 `{ devices, accounts }`；每条会话行渲染设备小角标（如 `MBP` / `home`）与账号标签；
  - 支持在会话筛选芯片（`FilterChips`）中按设备与账号过滤；
  - `SessionView` 调用 `getSessionWhy` 时，遇到 `{ available: false, reason: 'device_offline' }` 展示清晰离线提示（保留完整会话统计指标，不弹报错红框）。
- [x] **Step 3: 升级 `PullRequests.tsx`、`Spend.tsx`、`Models.tsx`、`Compare.tsx`、`PeriodCompare.tsx`**
  - 全部数据拉取 Hook 与 `reportMemoKey` 透传 `{ devices, accounts }`，确保点击任意图表下钻跳转 `Sessions` 时同时继承或保留当前设备/账号筛选上下文。
- [x] **Step 4: 升级 `Optimize.tsx` 并守住单机修改边界**
  - 透传 `{ devices, accounts }` 合并展示各设备 Waste / Reverts / Abandoned / Fixes 列表，并在每行标注所属设备标签；
  - 若有涉及修改配置文件的 `Act` 操作入口，对 `local === false` 的远端 finding 禁用一键修改并提示“需在 `<deviceName>` 本机执行”。
- [x] **Step 5: 更新单测并验证**
  - 更新上述页面 `*.test.tsx`（覆盖多设备渲染、设备角标、`Why` 离线态、远端 Optimize 操作禁用）。
  - Run: `npm --prefix app run typecheck && npm --prefix app test -- Overview.test.tsx Sessions.test.tsx SessionView.test.tsx PullRequests.test.tsx Spend.test.tsx Models.test.tsx Compare.test.tsx PeriodCompare.test.tsx Optimize.test.tsx`

---

### Task T3.4: Plans 多账号 Quota 面板与 Settings（Hub & Accounts）面板

- **前置依赖**：`T3.2`
- **涉及文件**：
  - Modify: `app/renderer/sections/Plans.tsx`
  - Modify: `app/renderer/sections/Settings.tsx`
  - Modify: `app/renderer/i18n/catalogs/*.ts`
  - Modify: `app/renderer/sections/Plans.test.tsx`
  - Modify: `app/renderer/sections/Settings.test.tsx`

- [x] **Step 1: 升级 `Plans.tsx` 支持多账号 Quota 卡片与按设备/账号筛选**
  - 消费 `codeburn.getPlans(period, ..., scope)` 汇聚结果与 `codeburn.getMergedQuota()`；
  - 同一 Provider 存在多个去重后的账号时，按 `(provider, accountId)` 分别渲染额度卡片，显示账号别名、来源设备标签与最后刷新时间，并根据全局 `DevicePicker`/`AccountPicker` 筛选可见卡片；保留现有无账号标识时的单卡兼容渲染。
- [x] **Step 2: 升级 `Settings.tsx` 为 Hub 连接与账号规则管理中心**
  - 在 Devices 面板展示 `home` Hub 连接地址/状态、已连接及离线设备列表（最后同步时间、同步条数）、“立即同步”按钮及 `codeburn hub register` 引导（保留旧有 `PairedPanel` 兼容或作为高级 P2P 折叠区）；
  - 在 Providers / Accounts 面板新增**账号别名与规则映射管理**（修改 `accountAliases`、`accountRules`、`deviceDefaultAccounts`，支持为 `opencode`/`pi` 等按 `modelPrefix` 或 `configDir` 绑定账号），保存后触发 `onConfigMutated()` 刷新全站缓存。
- [x] **Step 3: 补齐多语言 i18n 文案并验证**
  - 更新 `app/renderer/i18n/catalogs/` 中的英文及简体/繁体中文等语言条目，确保无缺失 key。
  - Run: `npm --prefix app run typecheck && npm --prefix app run build && npm --prefix app test`

---

## M4：macOS + iPhone 小组件 v2 与菜单栏对齐

### Task T4.1: `snapshot.json` v2 升级与双端同构输出

- **前置依赖**：`T2.1`, `T3.1`
- **涉及文件**：
  - Modify: `app/electron/widget-snapshot.ts`
  - Modify: `src/hub/server.ts`
  - Modify: `app/electron/widget-snapshot.test.ts`
  - Modify: `mac/Widgets/tests/complete-snapshot.test.mjs`

- [x] **Step 1: 升级 `widget-snapshot.ts` 支持 `version: 2` 规范**
  - 将 `MAX_SNAPSHOT_BYTES` 从 `32 * 1024` 放宽至 `256 * 1024`，保留 `0600` 权限、原子写与时间栅栏校验；
  - 构建 `WidgetSnapshotV2` 结构：
    - `version: 2`, `updatedAt`
    - `devices: Array<{ id, name, online, lastSyncAt }>`
    - `accounts: Array<{ id, provider, label }>`
    - `usage`: `{ day, updatedAt, records: Array<{ day, deviceId, accountId, agent: 'codex' | 'zcode' | 'antigravity', tokens, input, cached }> }`（仅包含过去 7 天有数据的记录，体积紧凑，小组件端可按任意 `deviceId`/`accountId` 即时求和并重算加权缓存命中率）；
    - `quota`: `{ updatedAt, entries: Array<{ agent: 'codex' | 'zcode' | 'antigravity', accountId, accountLabel, deviceId, updatedAt, stale?, windows[] }> }`（经过 `dedupeQuotaSnapshots()` 去重）。
  - 写入来源由原来的 3 次本机单 `--provider` CLI 串行读升级为读取本地汇聚数据（本机 + `MirrorStore` 镜像）+ `getMergedQuota()`。
- [x] **Step 2: 复用同构生成器到 `HubServer`（`src/hub/server.ts`）**
  - 抽出纯函数 `buildWidgetSnapshotV2(...)` 供 Electron 与 `HubServer` 共用，使 `home` 节点的 `/codeburn-snapshot`、`/codeburn-usage`、`/codeburn-quota` 在带上 `?device=&account=` 时返回与 macOS 完全一致的切片或全量 v2 结构。
- [x] **Step 3: 更新测试并验证**
  - Run: `npm --prefix app test -- widget-snapshot.test.ts && npm run test:widgets`

---

### Task T4.2: macOS WidgetKit `AppIntentConfiguration` 升级

- **前置依赖**：`T4.1`
- **涉及文件**：
  - Modify: `mac/Widgets/CodeBurnWidgets.swift`
  - Modify: `mac/Widgets/tests/complete-snapshot.test.mjs`

- [x] **Step 1: 解码 v2 快照并兼容 v1**
  - 在 `mac/Widgets/CodeBurnWidgets.swift` 中新增 `SnapshotV2` `Decodable` 模型及文件大小校验（放宽至 `256 * 1024`），保留 `Snapshot` v1 解码 fallback；
  - 实现纯 Swift 过滤汇总函数：根据 `(selectedDeviceId, selectedAccountId)` 从 `usage.records` 计算今日各 Agent tokens/input/cached、总计、加权缓存命中率及 7 天每日序列，并从 `quota.entries` 筛选活跃窗口。
- [x] **Step 2: 升级为 `AppIntentConfiguration`（macOS 14+）**
  - 导入 `AppIntents`，定义 `DeviceEntity` + `DeviceEntityQuery`（首项为“全部设备”，其余项动态来自 `snapshot.json` 的 `devices`）、`AccountEntity` + `AccountEntityQuery`（首项为“全部账号”，其余项来自 `accounts`）以及 `CodeBurnWidgetIntent`（`WidgetConfigurationIntent`）；
  - 将 `TodayWidget`、`TrendWidget`、`QuotaWidget` 由 `StaticConfiguration` 迁移为 `AppIntentConfiguration` + `AppIntentTimelineProvider`；
  - 保留原有黑胶/卡带三色外观与视觉比例：
    - 非全选时在标题/副标题旁增加紧凑筛选胶囊标签；
    - 套餐额度卡片存在同 Agent 多账号且未筛选单账号时，在中/大号卡面按账号分组对齐，小号优先展示剩余比例最低的活跃窗口。
- [x] **Step 3: 打包并验证 macOS 小组件编译**
  - Run: `npm run test:widgets && npm --prefix app run package:widgets`
  - Expected: Xcode 编译 `CodeBurnWidgets.appex` 无警告错误，产物正常嵌入 `app/release-widgets/mac-arm64/CodeBurn.app`。

---

### Task T4.3: iPhone Scriptable 对接 `home` + 参数筛选，及 macOS 菜单栏对齐

- **前置依赖**：`T4.1`
- **涉及文件**：
  - Modify: `ios/scriptable/install-mac.mjs`
  - Modify: `ios/scriptable/quota-widget.js`
  - Modify: `ios/scriptable/quota-bridge.mjs`
  - Modify: `ios/scriptable/quota-widget.test.mjs`
  - Modify: `ios/scriptable/quota-bridge.test.mjs`
  - Modify: `mac/Sources/CodeBurnMenubar/Data/DataClient.swift`
  - Modify: `mac/Sources/CodeBurnMenubar/Data/MenubarPayload.swift`
  - Modify: `mac/Sources/CodeBurnMenubar/AppStore.swift`
  - Modify: `mac/Sources/CodeBurnMenubar/Views/HeroSection.swift`
  - Modify: `mac/Sources/CodeBurnMenubar/Views/MenuBarContent.swift`
  - Modify: `mac/Tests/CodeBurnMenubarTests/` 相关测试

- [x] **Step 1: 改造 iPhone Scriptable 安装器与客户端（`ios/scriptable/`）**
  - 更新 `install-mac.mjs`：默认接收 `home` 节点的 Tailscale HTTPS 地址（`https://home.<tailnet>.ts.net`）；新增 `--remote-hub`（或无本地 LaunchAgent 模式），在工作 Mac 上只生成 3 个已配对 `.js` 文件（复用 `home` 的 accessKey），无需在笔记本上常驻 `quota-bridge.mjs`。
  - 更新 `quota-bridge.mjs`：保持同构兼容，支持直接读取/透传 v2 快照及 `?device=&account=` 过滤。
  - 更新 `quota-widget.js`：
    - 扩展 `args.widgetParameter` 解析器 `parseWidgetParams(raw)`：单值 `light`/`dark`/`walnut` 完全向下兼容；支持 `finish=dark;device=all;account=all`（任意键可省略，支持单独 `device=mbp` 或 `account=work`）；
    - 拉取 `home` `/codeburn-snapshot?device=...&account=...`（或在本地从完整 v2 快照过滤），保留多账号额度展示、筛选副标题角标及断网本地缓存降级（含上次同步时间）。
- [x] **Step 2: 对齐 macOS 菜单栏（`mac/Sources/CodeBurnMenubar/`）**
  - 在 `DataClient.swift` 中使用 `--device` 与 `--account` 替代受限的 `--scope combined` 组合，解除选中设备合并后无法选 Provider 的限制；
  - 在 `MenubarPayload.swift`、`AppStore.swift`、`MenuBarContent.swift`、`HeroSection.swift` 中添加设备与账号切换菜单，Hero 展示多设备与多账号分布并同步更新菜单栏徽标。
- [x] **Step 3: 编写并运行双端测试**
  - 更新 `ios/scriptable/quota-widget.test.mjs`、`ios/scriptable/quota-bridge.test.mjs` 与 `mac/Tests/CodeBurnMenubarTests/`。
  - Run: `npm run test:widgets && (cd mac && swift test)`

---

## 总验收清单（Definition of Done）

1. **全量自动化测试通过**：
   - `npx tsc --noEmit && npm run build:cli && npm test && npm run test:locks`
   - `npm --prefix app run typecheck && npm --prefix app run build && npm --prefix app test`
   - `npm run test:widgets && npm --prefix app run package:widgets`
   - `cd mac && swift test`
2. **核心端到端场景验收**：
   - **合盖错峰**：MacBook 产生消费后立即合盖（触发 `suspend` flush），另一台设备开机从 `home` 自动拉取并看到完整最新数据与正确的 Git Yield 归因；
   - **全页面筛选**：在桌面端 TopBar 切换任意 Device × Account × Provider × Project 组合，10 个页面（含侧栏总计与每日预算横幅）数值口径完全自洽；
   - **Quota 去重与多账号**：两台设备登录同一账号时 Quota 不重复、始终显示最新健康状态；登录不同账号时并列展示并支持独立筛选；
   - **小组件 24h 可用与筛选**：笔记本合盖状态下，iPhone 三款 Scriptable 小组件正常通过 Tailscale 从 `home` 刷新数据并响应 `widgetParameter`；Mac 桌面可同时摆放多个绑定不同设备/账号的小组件实例。
