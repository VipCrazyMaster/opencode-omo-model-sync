# opencode-omo-model-sync

`omo-model-sync` 是一个 **OpenCode 2.x 本地服务端插件**（仅使用 Node 内置模块与运行时自带的 `bun:sqlite`，无第三方依赖）：以 `oh-my-opencode-slim` / CC Switch 的模型配置为唯一 source of truth，把 agent 模型同步到 OpenCode 实际生效和显示的所有位置。

## 解决什么问题

同时使用 **CC Switch + oh-my-opencode-slim** 时，在 CC Switch 里修改/切换某个 agent 的模型后，经常出现「配置改了，但旧会话、侧边栏或子 agent 仍显示/使用旧模型」的问题。原因是模型配置存在多个层，而 CC Switch 只改其中一层：

- **CC Switch** 只写 `~/.config/opencode/oh-my-opencode-slim.json`；
- **原生 agent md**（如 `planner.md`、`doc-editor.md`、`video-designer.md`）的 frontmatter `model:` 优先级更高，且不会被 CC Switch 更新；
- **已存在的 session** 会把模型固定保存（`session_v2.model`），不会随配置重新解析；
- **OMO-Slim 侧边栏**实际展示 `tui-state.json` 中 `agentModels` / `sessionModels` 的观测值，旧会话观测会覆盖新配置；
- **OMO-Slim session preset 快照**保存在 `opencode.db` 的 `kv` 表（`session-preset/v1/<sessionID>`），旧快照会在侧边栏覆盖 `tui-state` 的显示，并可能影响后续子会话的模型解析。

`omo-model-sync` 把上述位置全部对齐到 `oh-my-opencode-slim.json` 中的当前模型，解决「切换模型后新旧会话和侧边栏不同步」的问题。

## 同步内容

启动时同步一次，之后仅在配置文件被改写时通过文件系统事件立即同步：

1. 原生 agent md 的 frontmatter `model:` 行（写入后调用 `ctx.agent.reload()`）；
2. 当前项目目录下既有 session 的模型（`ctx.session.switchModel`）；
3. `opencode.db` 中 OMO-Slim 的 per-session preset 快照（`bundle.profiles` / `execution.profiles` 的 `model`、`sidebarModel`、`sidebarVariant`）；
4. OMO-Slim 侧边栏状态 `tui-state.json` 中的 `agentModels` / `agentVariants` / `sessionModels`。

插件不轮询、不使用 `setInterval`；正常运行时只有 `fs.watch` 文件事件触发，空闲时几乎无开销。仅当 JSON 半写入解析失败时做一次短重试；每次实际修改前会备份原文件/记录到 `<dataRoot>/omo-model-sync/backups/`。

## 安装

需要 OpenCode 2.x（已在 `2.6.7` 验证）与 `oh-my-opencode-slim`（已在 `3.0.10` 验证）。

### npm 安装（推荐）

```bash
opencode plugin add opencode-omo-model-sync@latest
# 或
opencode plugin add opencode-omo-model-sync
```

### GitHub 安装

```bash
opencode plugin add github:VipCrazyMaster/opencode-omo-model-sync
```

### 手动 / 本地目录安装

```bash
mkdir -p ~/.config/opencode/plugins/omo-model-sync
cp index.js config.json README.md ~/.config/opencode/plugins/omo-model-sync/
```

安装后执行一次配置重载或重启 TUI/server：

```bash
opencode reload --server http://127.0.0.1:4097
```

（`--server` 按实际 TUI 连接的 server 地址调整；也可在 TUI 内执行 `/reload`。）

## 触发方式（事件驱动，无轮询/无 setInterval）

- 插件 `setup` 时执行一次启动同步（`syncOnStartup: true`）。
- 用 `fs.watch` 监听 `~/.config/opencode` 目录（可捕获原子 rename 替换），只在文件名是 `oh-my-opencode-slim.json`（或 `.jsonc`）或文件名为空时立即读取解析。
- 解析成功且期望模型签名（desired map signature）变化时才执行同步；重复事件因签名相同直接 no-op。
- 仅在 JSON 解析失败（如半写入）时安排一次短延时重试（`retryOnParseErrorMs`，默认 80ms）；新事件、成功读取或 dispose 时清除该定时器；重试仍失败则只记录错误，等待下一次事件/命令。
- **侧栏状态保护监听（sidebar guard，事件驱动、无轮询）**：`syncSidebarState` 启用时，另维护一个 `fs.watch` 监听 `tui-state.json` 所在目录（接受 basename `tui-state.json`、OMO-Slim 原子写入临时前缀 `tui-state.json.*`（如 `tui-state.json.<pid>.<uuid>.tmp`）或空文件名；本插件自己的临时文件以 `.` 开头会被忽略。目录尚不存在时不创建，只在该文件成功读取/写入且目录已存在后惰性启动）。每次同步会缓存最新 desired 模型与 mdAgents，并打开约 10 秒的 `sidebarGuardUntil` 窗口；窗口内收到 `tui-state.json` 文件事件时，串行重跑 `syncSidebar` 对齐（用于覆盖 OMO-Slim 在配置变更后约 300ms 用旧快照回写 `agentModels`/`agentVariants` 的情况）。窗口外仅做一次时间戳比较后直接返回，不读文件、不做任何工作；文件内容已符合期望时 `syncSidebar` 不写入（避免自触发循环/无谓 mtime 变化）。`cleanup()` 关闭该监听。
- 所有同步尝试串行执行，异步错误均在内部捕获，不会让服务崩溃。

## 单次同步顺序

1. 从 omo json `agents.<name>` 计算期望模型：
   - `model` 可为字符串 `"providerID/id"`（可带 `#variant`）或 fallback 数组（取第一项，支持字符串或 `{id, providerID, variant}` 对象）；
   - variant 取 `agents.<name>.variant`，缺省时回退条目/字符串内嵌 variant；
   - 跳过 `excludeAgents` 中的 agent，以及无法解析的条目。
2. `syncAgentMd`：对每个有 `~/.config/opencode/agents/<name>.md` 的期望 agent，只改 frontmatter `model:` 行（无该行则在结束 `---` 前插入），其余字节与换行风格保持不变；修改前把原文件备份到 `<dataRoot>/omo-model-sync/backups/<agent>.md.<timestamp>.<hash>.bak`；同目录临时文件 + rename 原子写入；有变化时调用 `ctx.agent.reload()`。
3. `syncSessions`：分页列出当前 `ctx.location.directory` 的会话（上限 5000），对 `agent` 命中期望 map、已有 `session.model` 且 `{providerID,id,variant}` 与期望不同的会话逐个 `ctx.session.switchModel`；没有 `session.model` 的新会话跳过；单会话失败只记入 `errors`。
4. `syncSessionPresets`（默认开启）：读取 `<dataRoot>/opencode.db` 的 `kv` 表，按 OMO 前缀 `plugin:<oh-my-opencode-slim 的 UTF-16BE hex>:session-preset/v1/` 范围查询，只处理 sessionID 属于当前 location `listAllSessions()` 结果的记录。对 `bundle.profiles` 和（如存在）`execution.profiles` 中命中期望 agent 的 profile：写入精确 `model: {providerID,id,variant?}`（无 variant 时移除）、`sidebarModel: "providerID/id"`、`sidebarVariant`（无 variant 时删除），保留 `temperature` / `providerOptions` / `managedProviderOptionKeys` 及其他未知字段。仅在有变化时处理：先把原始记录 `key→value` 映射备份到 `<dataRoot>/omo-model-sync/backups/session-presets-<timestamp>.json`，再用 `bun:sqlite` 在单个 `BEGIN IMMEDIATE` 事务中（`busy_timeout=5000`）更新 `value`（紧凑 JSON）与 `time_updated = Date.now()`，结束后关闭 DB。非法 JSON/非对象跳过并记录错误、绝不覆盖；DB 文件缺失时静默跳过（count 0、不报错）；DB 锁定/失败只记录错误并继续。修复 OMO-Slim 持久化的旧 preset 快照覆盖侧栏/子会话模型解析的问题。
5. `syncSidebarState`：读取 `<dataRoot>/storage/oh-my-opencode-slim/<projectHash>/tui-state.json`：
   - `agentModels` / `agentVariants`：更新 `agentModels` 已有 key 或存在 md 文件的期望 agent（不注入无关 agent），variant 为空时删除 `agentVariants[name]`；
   - `sessionModels`：所有命中期望 agent 的观测更新为 `{model:"providerID/id", variant?}`，清除旧模型观测；
   - 保留其他字段；文件缺失时不创建；JSON 非法时不覆盖；仅在内容变化时原子写回（temp + rename）。
6. 写状态文件 `<dataRoot>/omo-model-sync/status-<projectHash>.json`（reason、mdChanged、switchedSessions、skippedSessions、sidebarUpdated、presetsUpdated、errors、lastSignature、timestamp、location）。

## 配置

配置加载优先级（高到低）；每一层只覆盖该层中**存在且合法**的 key，非法单个值会被忽略，非法 JSON/非对象会让该层整体失效并回退到更低层：

1. `ctx.options`：在 `opencode.json` 插件对象条目中配置的 `options`（plain object）。
2. 用户覆盖文件：`~/.config/opencode/omo-model-sync.json`（plain object）。
3. 插件包内 `config.json`（与 `index.js` 同目录）。
4. 内置默认值 `DEFAULT_CONFIG`。

配置在插件 `setup` 时读取一次；修改用户覆盖文件或 `opencode.json` 后需要执行 `/reload` 或重启 server/TUI 才会生效（插件不监听这两个配置文件）。

示例 `~/.config/opencode/omo-model-sync.json`：

```json
{
  "syncSessionPresets": true,
  "excludeAgents": ["council"],
  "retryOnParseErrorMs": 80
}
```

`opencode.json` 插件对象条目示例（`options` 会作为 `ctx.options` 传入，优先级最高）：

```json
{
  "package": "opencode-omo-model-sync",
  "options": {
    "syncSessionPresets": true,
    "excludeAgents": ["council"],
    "retryOnParseErrorMs": 80
  }
}
```

| key | 默认 | 说明 |
| --- | --- | --- |
| `syncOnStartup` | `true` | setup 时执行一次同步 |
| `watchConfig` | `true` | 监听配置目录并响应 omo json 变化 |
| `syncAgentMd` | `true` | 同步原生 agent md frontmatter |
| `syncSessions` | `true` | 同步当前 location 既有会话模型 |
| `syncSidebarState` | `true` | 同步 OMO-Slim `tui-state.json` |
| `syncSessionPresets` | `true` | 同步 OMO-Slim 持久化的 session preset KV 快照（`opencode.db` `kv` 表） |
| `excludeAgents` | `[]` | 不同步的 agent 名列表 |
| `retryOnParseErrorMs` | `80` | 配置解析失败时唯一一次重试延时（毫秒） |

## 路径

- 插件目录：`~/.config/opencode/plugins/omo-model-sync/`
- 用户覆盖配置：`~/.config/opencode/omo-model-sync.json`
- 插件包内默认配置：`~/.config/opencode/plugins/omo-model-sync/config.json`
- 配置源：`~/.config/opencode/oh-my-opencode-slim.json`
- 原生 agent md：`~/.config/opencode/agents/<name>.md`
- data root：`${XDG_DATA_HOME:-~/.local/share}/opencode`
- 状态：`<dataRoot>/omo-model-sync/status-<projectHash>.json`
- 备份：`<dataRoot>/omo-model-sync/backups/`（md 为 `<agent>.md.<timestamp>.<hash>.bak`；session preset 为 `session-presets-<timestamp>.json`，内容为 `key→原始 value` 映射）
- tui-state：`<dataRoot>/storage/oh-my-opencode-slim/<projectHash>/tui-state.json`
- 会话 preset KV 数据库：`<dataRoot>/opencode.db` 的 `kv` 表（插件仅按当前 location 的 sessionID 更新）

`projectHash = sha256(path.resolve(locationDir)).slice(0, 12)`，与 OMO-Slim 的目录哈希规则一致。

## 手动触发

若 `ctx.command.transform` 可用，插件注册斜杠命令 `omo-model-sync`（描述：`Sync OMO agent models from oh-my-opencode-slim.json now`）。执行该命令会强制重跑同步（即使签名未变），状态文件 reason 为 `command`。插件 dispose 时注销命令。

## 注意

- OpenCode 2.x 中 agent md frontmatter 的 `model:` 会覆盖 omo json；因此不能只靠 `ctx.agent.transform`，必须改写 md 并 `agent.reload()`。
- `tui-state.json` 是 OMO-Slim TUI 约每秒轮询的状态文件，属于跨插件耦合：本插件保留未知字段并只在内容变化时原子替换；若文件缺失或非法，跳过且不覆盖。
- OMO-Slim 自身也会监听 `oh-my-opencode-slim.json`（约 300ms debounce）并在刷新时可能用缓存的旧 md 快照回写 `agentModels`/`agentVariants`；因此本插件在同步后的短保护窗口内通过上述无轮询目录监听按需重新对齐，窗口外不产生文件读取或写入。OMO-Slim 与 OpenCode 均以 Bun 运行；Bun 的目录 `fs.watch` 对原子 rename 只报告临时文件名，所以监听同时接受 `tui-state.json.*` 临时前缀。
- 启动同步与 `opencode reload` 会重新执行一次（按当前配置对齐）；日常由文件事件即时触发。
