# agy 网状协作：双向薄 MCP 技术方案（定稿）

版本：0.2（设计定稿，公开脱敏版）  
日期：2026-12-02  
状态：技术设计定稿，进入分阶段模块实施与验收。

> **核心架构概览**
> 1. **对等双向 MCP**：每节点常驻服务同时提供「任务委派组」与受目录白名单保护的「现场操作组（文件读写 / 命令执行 / 压缩截屏）」，支持被委托节点直接操作主节点项目并完成闭环测试与看图排查，任意方向均可互查互助。
> 2. **零侵入启动**：日常直接按原生方式启动官方 `agy`，后台常驻 `serve` 监听即可；防循环调用链由 `serve` 拉起受托 `agy acp` 时通过命令行参数显式注入，不依赖环境变量透传。
> 3. **长轮询与本地 Git 存档**：`task_get` 支持 60–120 秒长轮询以减少主节点空轮询额度消耗；代码以主节点本机目录为唯一真实源，由主节点本地 Git 负责提交存档与回滚，免除常规跨机代码同步。
> 4. **吸收官方 `agy acp` 实测避坑**：工具数量精简、按需单节点注入、命令输出硬截断、截图轻量压缩、Windows 直接 `spawn` 官方 `agy.exe`、仅映射官方合法模式与活跃度看门狗。
> 5. **模块化 + 极简部署 + 三档监控**：拆分为 6 个可独立单测模块；支持 GitHub 一行安装、Tailscale 自动探测（`discover`）与 SSH / 一次性 6 位配对码安全配对；自带 `status`（CLI）、`top`（TUI）和零依赖本机 `/ui` 网页看板。

---

## 1. 目标与核心结论

让同一位使用者在多台 Windows 和 Ubuntu 机器上运行完整的官方 `agy`。每台机器固定使用自己的一个官方登录账号，各节点通过现有 Tailscale 私有网络组成**无中心网关的对等双向 MCP 协作网**：任意节点既可以成为一次任务的主节点，也可以作为辅助节点接受委托并在授权范围内直接操作主节点现场。

核心协作结构如下：

> 主节点官方 `agy`（直接原生启动） → 主节点薄 MCP 连接 → 辅助节点 `serve` → 辅助节点官方 `agy acp` ──（按本次任务授权反向调用主节点 `serve` 的现场操作工具：改文件 / 跑命令测试 / 截屏看图）──► 返回终态与审计记录 → 主节点复核并本地 Git 存档。

关键设计原则：
- **完整子 Agent 协作，而非模型代理**：对方接收的是“完成一个子任务”，不是 Anthropic/OpenAI 模型请求。对方官方 `agy` 保留自己的运行框架、会话、原生工具与权限判断。
- **复用官方 SDK + 自研极薄外壳**：底层协议 100% 复用官方 `@modelcontextprotocol/sdk` 与 `@agentclientprotocol/sdk`，只自研薄 TypeScript 胶水层，编译后一份跨平台 JavaScript 产物通吃 Windows 11 与 Ubuntu。
- **零重型依赖**：第一版不引入数据库服务、Docker、中心调度器、反向代理、前端框架或公网入口。

---

## 2. 使用前提与合规边界

### 2.1 使用前提

- 所有节点账号均由同一位使用者本人使用，服务于本人的任务。
- 每台机器固定一个官方 `agy` 原生登录，包装层**不读取、不复制、不维护**任何 Google OAuth token，也不做多账号轮换。
- 每个节点运行未修改的官方 `agy`，只通过官方 ACP 和 MCP 接口交互。
- 任意节点均可成为主节点或辅助节点，无固定中心；日常以单线协助（`A↔B`、`A↔C`、`A↔D`）为主，也支持无环多跳（`A→B→C`）。

### 2.2 条款依据与判断限度

核对的 Google Antigravity 服务条款与 FAQ 明确允许：未修改的 Antigravity 通过受支持接口运行、第三方 ACP 界面、作为其他 harness 的工具或子 agent、无头 CLI，以及 MCP 等受支持扩展。

同一条款同时限制：在官方运行时之外直接使用其凭证、修改或绕过运行时、将其改作外部 agent 的通用模型代理／推理后端，以及跨多个用户共享、汇集或转售个人权益。

本方案严格对齐“完整子 agent 协作”，不因一机一号而宣称自动获得合规保证。本设计的目标是彻底消除代理伪装、凭证提取与多号池等争议行为，让身份、边界与执行位置完全透明。

---

## 3. 节点部署清单与目录约定

所有参与节点部署完全相同的组件：

| 组件 | 职责 | 是否每节点需要 |
|---|---|---|
| 官方 `agy` CLI | 本机原生交互使用，以及通过 `agy acp` 接收委托任务 | 是 |
| 该机器本人的官方 `agy` 登录 | 仅由 `agy` 原生读取与续期；包装层绝不触碰 OAuth token | 是 |
| Tailscale | 节点间私有加密网络，同时用于 `tailscale status --json` 探测 | 是，复用现有安装 |
| `agy-mesh` 薄程序 | 同一份跨平台构建产物，提供常驻 `serve`、stdio `peer` 与部署/监控 CLI | 是 |
| 受支持的 Node.js LTS (>= 22) | 运行编译后的 JavaScript | 是 |
| 节点配置目录与状态目录 | 节点配置、门禁密钥、工作区白名单、任务状态、审计日志与截图缓存 | 是 |

### 3.1 多机部署示例（脱敏示意）

| 节点示例 | 系统与 Tailscale 示例地址 | 角色特点 | 实施前核实要点 |
|---|---|---|---|
| `node-win-a` | Windows 11，`100.64.0.10` | 主力桌面/测试/截图节点 | 确认官方 `agy` 原生登录与常驻 `serve` 归属同一 Windows 登录用户 |
| `node-ubuntu-b` | Ubuntu，`100.64.0.11` | 无头 Linux 辅助节点 | 确认独立原生登录可用；无桌面环境自动标记不支持截屏 |
| `node-win-c` | Windows 11，`100.64.0.12` | Windows 辅助/测试节点 | 确认官方 `agy` 安装、原生登录及登录用户桌面会话 |

### 3.2 目录约定

| 内容 | Windows | Ubuntu |
|---|---|---|
| 程序目录 | `%LOCALAPPDATA%\Programs\agy-mesh` | `~/.local/share/agy-mesh` |
| 配置与私有门禁密钥 | `%USERPROFILE%\.config\agy-mesh` | `~/.config/agy-mesh` |
| 运行状态、日志与截图缓存 | `%LOCALAPPDATA%\agy-mesh` | `~/.local/state/agy-mesh` |
| 主节点产物接收目录（可选） | `<项目根目录>\.agy-mesh\inbox\`（写入 `.gitignore`） | `<项目根目录>/.agy-mesh/inbox/`（写入 `.gitignore`） |

官方 `agy` 继续使用自身原生配置与系统凭据存储，不改 `HOME`，不拷贝账号 token。

---

## 4. 总体架构：双向 MCP 与零侵入启动

```mermaid
flowchart LR
    UA["用户 (原生启动 agy)"] --> AA["A：官方 agy"]
    AA --> PA["A：stdio peer 客户端"]
    PA -->|"1. 委派任务 (Tailscale MCP HTTP)"| SB["B：agy-mesh serve"]
    SB -->|"2. ACP (stdio JSON-RPC)"| AB["B：官方 agy acp"]
    AB -->|"3. 反向现场操作 (经 B 的 peer)"| SA["A：agy-mesh serve"]
    SA -->|"4. 改文件 / 跑测试 / 截屏 (白名单内)"| FA["A：本机项目与桌面会话"]
    SA -->|"5. 返回截断日志 / 压缩截图"| AB
    SB -->|"6. 返回终态与审计摘要"| PA
    PA --> AA
    MON["任意节点监控 (status / top / 127.0.0.1/ui)"] -.->|"只读 /status 与操作审计流"| SA
    MON -.->|"只读 /status 与操作审计流"| SB
```

### 4.1 零侵入启动与调用链防环

- 日常直接按原生方式启动 `agy`，无需额外包装命令。
- 本机直接发起任务时，`peer` 自动作为新根任务（`ancestors = [self]`）。
- `serve` 通过 ACP `session/new` 拉起受托 `agy acp` 并注入动态 `mcpServers` 时，**通过命令行参数数组显式传入** `--root-task / --parent-task / --ancestors / --deadline`，不依赖环境变量透传。
- 单次受托任务**按需仅注入本次任务所需的目标节点 MCP**，避免过多工具触发官方 `agy acp` 工具预算驱逐（`#1530`）。

### 4.2 网络与私有门禁 Token

- 节点间采用 **MCP Streamable HTTP**（`/mcp`），仅绑定本机 Tailscale 内网 IP；本地可视化看板 `/ui` 仅绑定 `127.0.0.1`。
- 门禁 Token 为 `agy-mesh` 在各节点本地随机生成的 32 字节节点间访问密钥，经 `Authorization: Bearer <token>` 传输，**按调用方独立签发、可单独吊销**，与 Google OAuth、Tailscale Auth Key 完全隔离，且绝不出现在模型上下文或日志中。

---

## 5. 双向 MCP 工具接口设计

单节点 `serve` 对外暴露 **2 组共 10 个核心工具**：

### 5.1 组 A：任务委派工具（5 个）

| 工具 | 作用 |
|---|---|
| `node_info` | 返回节点 ID、OS、能力标签、工作区列表、当前槽位忙闲与最近明确错误；不触发模型或配额请求 |
| `task_submit` | 提交子任务并快速返回 `task_id`；支持幂等 `request_id` 与本次授权的反向 `host_access` 范围 |
| `task_get` | 查询任务状态、最近进度摘要与终态结果；支持 **60–120 秒长轮询** |
| `task_cancel` | 取消任务，先发 ACP `session/cancel`，超时则强杀任务进程树 |
| `artifact_get` | 按已登记 `artifact_id` 分块读取任务产物 |

### 5.2 组 B：现场操作工具（5 个，受白名单与权限级别严格保护）

| 工具 | 作用与安全护栏 |
|---|---|
| `host_list` | 列出 `workspace_id` 内目录结构或按 glob/关键字搜索（遵循忽略规则，限制返回条目数） |
| `host_read` | 按行号范围读取 `workspace_id` 内文本文件（真实路径解析，防 `..`/符号链接/junction 越界） |
| `host_edit` | 对 `workspace_id` 内文件执行精确块替换或写入，记录审计日志，受单线写锁保护 |
| `host_run_command` | 在 `workspace_id` 目录内执行测试命令，带超时与进程树清理；**强制截断 stdout/stderr**（默认头尾各 ≤ 12 KiB，全量写盘给路径，避免 `#2094` 撑爆会话库） |
| `host_screenshot` | 截取当前登录桌面全屏或指定区域；**默认输出轻量压缩图**（宽 ≤ 1280px，目标 200–400 KiB，避免 `#2095` 多轮卡死），本地保留原图供按需局部高清裁剪 |

工作区权限分级：`readonly`（只读+截屏）、`verify`（只读+截屏+命令）、`readwrite`（完整读写+命令+截屏+单线写锁）。

---

## 6. ACP 执行规范与开源实测避坑条款

1. **采用官方新版 `@agentclientprotocol/sdk`**：使用声明式 `acp.client(...).onRequest(...).onNotification(...).connectWith(ndJsonStream(...))`。
2. **Windows 严禁套 Shell 外壳**：直接 `spawn` 官方 `agy.exe` 绝对路径（`shell: false`），不经 `cmd/npx/PowerShell`；`stderr` 进独立环形缓冲，绝不污染 `stdout` NDJSON 流。
3. **仅映射官方合法模式，严禁中途切模型**：只使用 `default` / `accept-edits` / `plan`，拒绝 `yolo`（`#32925`）；执行中不调用 `session/set_config_option` 切模型（`#2092/#2093`）。
4. **活跃度看门狗（Watchdog）**：连续 300 秒无任何 `session/update` 活动自动判超时并强杀进程树释放执行槽。
5. **跨平台强杀进程树**：先发 `session/cancel`，超时后 Windows 用 `taskkill /PID <pid> /T /F`（或 Job Object），Linux 用进程组 `kill(-pgid)`。
6. **不滥采思考流与配额**：`agent_thought_chunk` 不入普通日志；不周期探测 Google 配额（`#1045`），按官方错误明确分类。

---

## 7. 数据、截图与长任务约束

- **本地 Git 存档**：常规协作代码仅存主节点一份，主节点在派单前本地 `git commit` 存档，验收后提交或 `git reset` 回滚。
- **硬限制默认值**：
  - 单次 MCP HTTP 请求体：软目标 ≤ 8 MiB，硬上限 16 MiB
  - `host_run_command` 内联输出：头尾各 ≤ 12 KiB，全量写盘
  - `host_screenshot` 默认压缩输出：宽 ≤ 1280px，目标 200–400 KiB
  - `task_get` 长轮询：默认 60 秒，上限 120 秒（`peer` 超时 150 秒）
  - 任务状态机：`accepted → running → completed / failed / needs_approval / cancelling → cancelled / timed_out / unknown`
  - 幂等键：`已认证 caller_node_id + request_id`；`serve` 重启不自动重放未终态任务，标记 `unknown`。
  - 防循环规则：A 派任务给 B 时允许 B 反向调用 A 的 `host_*` 现场操作工具，但严格禁止 B 再反向调用 A 的 `task_submit`（祖先链防环，默认最大 3 跳）。

---

## 8. 模块化拆分与独立验收

| 模块 | 职责 | 单模块验收标准 |
|---|---|---|
| `workspace-guard` | 路径白名单、真实路径解析防逃逸、分级 ACL、单线写锁 | 白名单放行、越界与符号链接逃逸拦截、写锁互斥 |
| `host-ops` | 文件读写搜索、大日志截断命令执行、压缩截屏 | 读写改准确、超长日志截断写盘、超时杀进程树、截图非黑屏且可控体积 |
| `acp-runner` | 官方 ACP SDK 驱动、模式校验、看门狗、杀进程树 | 拒绝 `yolo`、正常编辑不卡审批、取消彻底清理子进程树 |
| `mesh-server` | Streamable HTTP 双向 MCP、门禁 Token、幂等、防环、`/health`/`/status`/`/ui` | 无 Token 401、重复请求幂等、成环委派被拒、重启标 `unknown` |
| `peer-client` | stdio MCP 转发、显式调用链注入、附件路径校验与搬运 | `stdout` 纯净、自动带调用链和认证头 |
| `cli-ops` | `init` / `discover` / `pair` / `doctor` / `status` / `top` | 6 项环境体检绿灯、Tailscale 探测、SSH/配对码配对、监控看板可用 |

---

## 9. 极简部署、Tailscale 探测与三档监控

1. **一行拉取安装**：提供 `scripts/install.ps1`（Windows）与 `scripts/install.sh`（Ubuntu），拉取 GitHub 仓库后 `npm ci && npm run build` 即可使用。
2. **初始化与自动探测**：`agy-mesh init` 自动识别 Tailscale IP 与 `agy` 路径；`agy-mesh discover` 读本机 `tailscale status --json` 探测网内在线节点的公开只读 `/health`。
3. **两种安全配对**：
   - 已有 SSH：`agy-mesh pair --ssh <host>` 一条命令全自动双向签发门禁 Token 并写入配置（不复制 SSH 私钥）；
   - 无双向 SSH：接收端 `agy-mesh pair --accept` 生成 60 秒一次性 6 位配对码，发起端 `agy-mesh pair <node> --code <6位码>` 完成双向交换并自动备份写入 `mcp_config.json`。
4. **常驻启动要求**：Windows 必须使用当前登录用户计划任务（**仅在用户登录时运行**，保证 DPAPI 凭据与真实桌面截屏可用）；Ubuntu 使用 `systemd --user`。
5. **三档监控**：`agy-mesh status`（CLI 1 秒快照）、`agy-mesh top`（终端实时 TUI 审计流 + `k` 急停）、`http://127.0.0.1:<port>/ui`（零依赖单页 HTML 本地看板，支持预览辅助机截取的截图与命令输出）。

---

## 10. 分阶段实施路线

- **阶段一**：完成 `config`、`workspace-guard`、`host-ops`、`cli-ops`（`doctor`/`init`/`discover`）与其余模块骨架及全套单测跑绿。
- **阶段二**：完成 `acp-runner`、`mesh-server`、`peer-client` 与 `pair / serve / top / /ui`，单机完成生命周期与强杀验收。
- **阶段三**：两节点（Windows ↔ Ubuntu）双向闭环联调，验证改文件、跑测试、截图预览与本地 Git 验收。
- **阶段四**：三节点网状防环、一次性配对码与故障模拟验收。
- **阶段五**：接入真实项目，支持按工作区独立配置 `readonly` / `verify` / `readwrite`，随时可一键回退。
