# AI 用量与额度看板（`usage-quota-monitor`）

适用于 **Orca 桌面端（`>= 1.4.300`）** 的专属插件：统一监控 **Antigravity (Gemini)** 与 **Codex** 全量 Token 消耗、逐时和每日趋势及多账号实时剩余额度，零服务端侵入。

## 功能特性

- **全量 Token 可视化看板（KPI → 趋势 → 活动与排行 → 历史明细 → 账号剩余额度）**：
  - 核心 KPI：总吞吐、未缓存输入、缓存命中率、API 参考价（2x2 紧凑卡片）
  - 逐时与每日趋势堆叠柱状图（纯内联 SVG，自适应容器宽度，零外链 CDN）
  - 近 42 天活动强度热力图 & Token 构成条
  - Bot / 项目工作区消耗排行 & 模型分布
  - 响应式历史明细：窄侧边栏（`< 560px`）自动呈现紧凑双行列表、零横向滚动条，宽屏（`>= 560px`）自动展开完整多列表格，均支持关键词检索与分页展开
  - 账号剩余额度（主内容区底部）：默认优先展示「剩余 %」，支持一键切换「进度条: 剩余 / 已用」；剩余 `<= 15%` 标红、`<= 40%` 标橙，已过重置时间的缓存窗口自动标灰提示；高亮当前激活账号且重置时间完整不截断
- **底部状态栏胶囊** 默认显示今日实际用量和美元参考价，例如 `今日 76.8M · $23.5`。Orca 自带的底栏显示激活账号还剩多少额度，插件补充今天用了多少 Token。
- **本地 Node 拉取引擎（`trusted-worker`）**：支持 `SSH` / `HTTP` / `Local` 三种只读采集模式，内置并发防重入、25 秒超时保护、断网/失败保留旧缓存优雅降级、以及超大数据自动裁剪（确保快照体积 `< 850 KB`，远低于 Orca 通信上限）。
- **原生主题与容器查询自适应**：严格复用 Orca 主题 CSS 变量（`--orca-*` / `--background` / `--chart-*`），深浅色自动跟随，基于 CSS `@container` 适配 320px–900px 任意侧边栏宽度，全程零横向溢出。

## 底部状态栏（v0.3.3）

在 **Orca Settings → Plugins → AI 用量与额度看板 → 底部状态栏展示内容** 中切换 `statusBarMode`，保存后立即生效。点击可见的胶囊即可刷新。

| 选项 | 底栏显示 | 悬停提示 |
| --- | --- | --- |
| 今日实际用量（`today`，默认） | `今日 76.8M · $23.5`，含未定价模型时在已知金额后加 `+`，金额为零时省略价格，无消耗时显示 `今日 0` | 今日总吞吐、调用次数、参考价、AG 和 CX 分项、近 24 小时总吞吐（有逐时数据时）、主账号周剩余额度和更新时间 |
| 账号剩余额度（`quota`） | `AG 5h 48% · 周 74% \| CX 5h 55%` | 主账号额度、未在胶囊展示的低额度提醒和更新时间，完整账号明细见看板 |
| 隐藏状态栏胶囊（`off`） | 通过 Orca 的 `statusBar.update` 设置 `visible: false`，只隐藏本插件的胶囊 | 看板、定时刷新和命令面板中的「刷新 AI 用量与剩余额度」仍可使用 |

**今日用量** 按快照中的北京时间 `snapshot.today` 汇总两端的未缓存输入、缓存读取和输出，不受看板筛选影响。参考价取自采集数据，实际账单以服务商为准。正常时胶囊保持中性色。拉取失败时，有缓存就保留上次用量、标橙并在末尾加 `!`，无缓存才标红。

例如，`今日 58.4M · $16.4+` 表示今日有部分模型尚未定价，金额只包含已知费用。悬停可查看更精确的参考价和「含未定价模型」提示。若当天只有未定价模型，胶囊只显示用量，悬停提示「参考价不完整（含未定价模型）」。

**账号剩余额度** 只按胶囊中可见的有效百分比判色。最低剩余不超过 15% 时标红，超过 15% 且不超过 35% 时标橙。已重置的窗口不参与判色。主账号未展示的窗口（如 3P）即使只剩 0%，也只在悬停提示中提醒。

## 时间范围（v0.3.0）

默认选中 **30D**，下次打开时恢复上次选择。统计以快照的北京时间（Asia/Shanghai）为准，查看缓存时也沿用快照的生成时间。

| 范围 | 统计窗口 | 趋势与明细 |
| --- | --- | --- |
| 当天 | 当天 00:00 至快照生成时 | 按小时 |
| 24小时 | 快照所在小时及此前 23 个整点小时，含当前小时已记录的用量 | 按小时，跨日标注日期 |
| 7D、14D、30D | 含当天的最近 7、14、30 个自然日 | 按天 |
| 本月 | 当月 1 日至当天 | 按天 |
| 上月 | 上一个完整自然月 | 按天 |
| 全部 | 快照中的所有记录 | 按天 |

例如快照生成于 12 月 26 日 17:35，选「24小时」时首列是 12 月 25 日 18:00，末列是 12 月 26 日 17:00。核心指标、Token 构成、排行和历史明细共用所选窗口。近 42 天热力图和账号剩余额度独立展示。

新版采集脚本提供近 48 小时的 `hourlyRows` 与 `hourlySessions`。逐时视图显示活跃小时数，每个会话在窗口内只计一次。若旧快照没有 `hourlyRows`，选择「当天」或「24小时」会提示并展示当天按日汇总，无法推算的活跃小时数将隐藏。

## 插件权限清单（最小权限原则）

安装或启用时，Orca 会提示你审批以下权限：

| 权限 / 执行级别 | 用途说明 |
| --- | --- |
| `execution: trusted-worker` | 在本机独立 Node.js 进程中运行数据采集（SSH / HTTP / 本机命令）与状态栏定时刷新 |
| `storage:own` | 在插件私有存储中缓存最近一次成功快照与筛选偏好，实现面板秒开无白屏 |
| `settings:own` | 读取你在 Orca Settings 中配置的数据源、刷新间隔、底栏显示内容和看板默认额度模式 |
| `secrets:own` | 将可选的 HTTP Bearer Token 加密存入系统密钥链（OS Keyring），绝不明文落盘或回显 |
| `notifications:show` | 手动点击状态栏或命令面板刷新失败时，弹出清晰错误与排错提示 |

> 不申请任何 `workspace:*`、`terminal:*`、`agent:*`、`history:read` 或 `hooks` 权限。

## 桌面端安装与更新

### 从 GitHub 安装与一键更新（推荐）

在 Orca 桌面端的 **Settings → Plugins** 中开启 **Turn on plugins**，然后在终端安装：

```bash
orca plugin install Yasin0924/orca-usage-quota-plugin
```

首次安装若提示 `approval_required`，请核对仓库和权限，再按提示执行带 `--approve` 的命令。安装后按下方说明配置自己的数据源。

使用 `orca plugin update` 一键升级。Orca 1.4.304 要求指定更新目标，用 `orca plugin list` 查到本插件的键后，将下方的 `<plugin-key>` 替换为该键：

```bash
orca plugin update <plugin-key>
```

### 从本地目录加载（开发调试）

1. 将本仓库克隆或同步到你的桌面端电脑（例如 `~/orca-plugins/usage-quota-monitor`）。
2. 在 Orca 桌面端打开 **Settings → Plugins**，确保已开启 **Turn on plugins**。
3. 在终端执行检查与加载：

```bash
# 1) 校验清单与查看权限摘要
orca plugin validate ~/orca-plugins/usage-quota-monitor --json
orca plugin inspect ~/orca-plugins/usage-quota-monitor --json

# 2) 加载为本地开发插件（首次执行会返回 approval_required 及指纹）
orca plugin dev load ~/orca-plugins/usage-quota-monitor --json

# 3) 核对权限清单无误后，使用 Orca 返回的指纹完成审批
orca plugin dev load ~/orca-plugins/usage-quota-monitor --approve <fingerprint> --json

# 4) 打开右侧边栏看板
orca plugin open local.usage-quota-monitor --panel dashboard
```

## 三种数据源配置示例

打开 **Orca Settings → Plugins → AI 用量与额度看板** 进行配置。仓库不包含示例命令中的 `agy-usage-stats.py`，可按下方 JSON 契约接入自己的采集脚本或只读接口。

### 1. SSH 远程模式（默认，推荐）

直接通过本机 OpenSSH 客户端免密执行远端只读采集脚本，无需开放任何额外端口：

- `sourceMode`：`SSH 远程命令`（`ssh`）
- `sshTarget`：`my-orca-server`（填 `~/.ssh/config` 主机别名，或 `root@<your-server-ip>`）
- `sshPort`：`22`（若希望完全跟随 `~/.ssh/config` 的 `Port`，设为 `0`）
- `sshIdentityFile`：留空（使用 `ssh-agent` / `~/.ssh/config`），或填 `~/.ssh/id_ed25519`
- `remoteCommand`：`python3 /opt/orca-agent-tools/agy-usage-stats.py --json`
- `refreshIntervalMinutes`：`5`（设为 `0` 仅手动刷新）

> 提示：插件以 `ssh -o BatchMode=yes` 运行（不弹出密码输入）。首次连接新主机前，请先在终端执行一次 `ssh my-orca-server` 确认主机指纹与免密登录正常。

### 2. HTTP 只读模式

适用于内网或受保护的只读 JSON 端点：

- `sourceMode`：`HTTP 只读 JSON`（`http`）
- `httpUrl`：`https://metrics.example.internal/usage.json`
- **Bearer Token**：切到 HTTP 模式后，看板底部会出现「HTTP Bearer Token（系统密钥链）」卡片，填入 Token 并保存即可加密存入操作系统密钥链（日志与前端均不可见）。

### 3. 本机命令模式

当 Orca 桌面端与日志脚本在同一台机器上时使用：

- `sourceMode`：`本机命令`（`local`）
- `localCommand`：`python3 /opt/orca-agent-tools/agy-usage-stats.py --json`

## 数据源 JSON 输出契约

SSH 和本机命令将单个 JSON 对象写到标准输出，日志写到标准错误。HTTP 接口在收到 `GET` 请求时返回同样的对象。根对象至少包含 `rows` 数组或 `accounts` 对象之一。日期和小时均按北京时间（Asia/Shanghai）填写。

```json
{
  "generatedAt": "2026-12-26T10:30:00+08:00",
  "today": "2026-12-26",
  "rows": [
    { "s": "codex", "d": "2026-12-26", "m": "demo-model", "b": "demo", "c": 2, "i": 100, "k": 50, "o": 20, "t": 5, "p": 0.01 }
  ],
  "sessions": [
    { "src": "codex", "bot": "demo", "days": ["2026-12-26"] }
  ],
  "hourlyRows": [
    { "s": "codex", "h": "2026-12-26 10", "m": "demo-model", "b": "demo", "c": 2, "i": 100, "k": 50, "o": 20, "t": 5, "p": 0.01 }
  ],
  "hourlySessions": [
    { "src": "codex", "bot": "demo", "hours": ["2026-12-26 10"] }
  ],
  "accounts": {
    "antigravity": [],
    "codex": [
      {
        "provider": "codex", "email": "demo", "active": true,
        "plan": "Plus", "status": "ok", "updatedLabel": "10:30",
        "buckets": [
          { "id": "codex-5h", "name": "5 小时", "usedPercent": 25, "resetsAt": 1798268400000, "resetsLabel": "12-26 15:00", "expired": false }
        ]
      }
    ]
  }
}
```

- `rows` 按提供方 `s`（`gemini` 或 `codex`）、日期 `d`（`YYYY-MM-DD`）、模型 `m` 和 Bot 或工作区 `b` 汇总。`c` 为调用次数，`i/k/o/t` 依次为未缓存输入、缓存读取、输出、推理 Token 数，总吞吐为 `i + k + o`。`p` 为美元参考费用。
- `sessions` 每个会话一项，`src`、`bot` 对应 `s`、`b`，`days` 列出该会话活跃的所有日期。
- `hourlyRows` 按小时汇总，用 `h`（`YYYY-MM-DD HH`，小时取 `00`–`23`）代替 `d`，插件会推导 `d` 和 `hr`。不支持逐时统计时省略该字段，支持但无活动时传 `[]`。
- `hourlySessions` 同样每个会话一项，用 `hours` 列出活跃小时，格式与 `h` 一致。
- `accounts.antigravity` 和 `accounts.codex` 分别存放 `provider` 为 `gemini` 和 `codex` 的账号。`email` 可用匿名标识，`active` 标记当前账号。`buckets` 中的 `usedPercent` 是已用百分比（0–100），`resetsAt` 为 Unix 毫秒时间戳，两者未知时可填 `null`。状态栏按 `id` 识别 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly`、`codex-5h` 和 `codex-weekly`。

## 开发与测试

```bash
# 校验插件清单与 host API 调用
orca plugin validate . --json

# 查看贡献点与权限清单
orca plugin inspect . --json

# 静态检查插件
orca plugin check . --json

# 运行单元测试（Node >= 22 原生运行，或桌面端执行 orca plugin test . --json）
node --test src/*.test.ts
```
