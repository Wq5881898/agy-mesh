# agy-mesh

**Bidirectional thin MCP/ACP collaboration mesh for official Google Antigravity (`agy`) nodes over Tailscale — plus on-demand JIT SSH tunnels for non-Tailscale public VPS nodes.**

让同一位使用者在多台 Windows 和 Ubuntu/Linux 机器上运行**未修改的官方 `agy`**，组成**无中心网关、对等双向的 MCP/ACP 协作网**：
- 每台机器固定使用本机原生官方登录（绝不读取、复制或轮换 Google OAuth token）；
- 每台机器常驻同一个 `agy-mesh` 薄服务，同时提供 **AI Agent 任务委派**（通过官方 `agy acp --stdio` 驱动）与受目录沙箱保护的 **现场操作**（`host_list` / `host_read` / `host_grep` / `host_edit` / `host_run_command` / `host_screenshot`）；
- **一行 `agy-mesh up` 零密钥全网自动互联**：同一 Tailscale 账号下的节点自动发现并完成双向配对，自动安装开机常驻服务（Windows Session 1 Scheduled Task / Linux `systemd --user`）、统一路由 MCP、`/peer-<node>` Tab 补全 Skill 与零模型 `PreInvocation` Hook（**不改动 `~/.gemini/config/GEMINI.md`**）；
- **支持公网非 Tailscale VPS 按需自动插拔 SSH 隧道**：VPS 仅监听 `127.0.0.1:8765`（公网零端口暴露、不进 Tailscale），平时彻底拔线，发起委派自动插线，任务终态自动拔线。

详细文档：
- 架构与安全设计：[docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)
- 零密钥自动组网与常驻服务：[docs/AUTO_MESH_AND_SERVICE_DESIGN.zh-CN.md](./docs/AUTO_MESH_AND_SERVICE_DESIGN.zh-CN.md)
- 性能优化与实机压测记录：[docs/PERFORMANCE_AND_FIELD_BENCHMARK.zh-CN.md](./docs/PERFORMANCE_AND_FIELD_BENCHMARK.zh-CN.md)

---

## 核心特性

### 1. 统一动态路由 MCP (`agy-mesh`) — 新增节点免重启窗口
- `mcp_config.json` 永久只注册**一个** `agy-mesh` 入口（`agy-mesh router`），提供 12 个工具（`mesh_peers` + 11 个带显式必填 `peer` 参数的远程工具）。
- 每次调用实时读取磁盘 `config.json`：新机器通过 `auto-join` 加入后，**已打开的 `agy` 窗口与 `agy --resume` 无需重启**即可直接调度。
- **严格防串节点**：传入不存在或拼错的 `peer` 直接返回 `unknown_peer` 错误，**绝不静默回落到其它节点**。

### 2. 原生 `/peer-` Tab 补全 + 零模型 `PreInvocation` Hook
- `agy-mesh up` 与后台 `auto-join` 会根据 `config.json` 自动同步 `~/.gemini/config/skills/` 下的快捷 Skill（`/peer` 以及每个节点对应的 `/peer-<nodeId>`，带托管标记，绝不动用户自定义 Skill）。
- 在 `agy` 输入框敲 **`/peer`**（不用回车）即可直接用原生下拉框 **↑/↓ 选择 + Tab 补全**（如 `/peer-linux-box`），空格写任务回车一轮直达；自然语言直接点名节点同样生效。
- 自动合并零依赖 `PreInvocation` Hook 到 `~/.gemini/config/hooks.json`：
  - 单独敲 `/peer` 回车：**0 模型思考、0 Token**，约 1 秒并发探测并直接渲染实时节点状态表；
  - 敲错节点名（如 `/peer 999 ...`）：在调用模型前直接拦截报错；
  - 普通聊天无感放行（零第三方依赖入口，极低开销）。

### 3. 公网非 Tailscale VPS：按任务自动插拔 SSH 隧道（JIT Ephemeral Tunnel）
- 适用于不想拉进 Tailscale 内网、避免公网机器被攻破后横向渗透的公网 VPS：
  - VPS 端 `agy-mesh` 仅绑定 **`127.0.0.1:8765`**（`autoJoin: false`），公网不暴露任何新端口；
  - 调用端配置 `sshTunnel`（强制 `BatchMode=yes`、`ExitOnForwardFailure=yes`、`ForwardAgent=no`、`ForwardX11=no`）：
    - **平时空闲**：隧道断开，`/peer` 清单中显示 `STANDBY (on-demand SSH)`，VPS 完全不可达内网；
    - **发起任务**：自动插上 `-L`（及可选反向 `-R`）SSH 隧道，完整支持跨机改代码与跑测试；
    - **任务终态**（`completed` / `failed` / `timed_out` / `cancelled`）：**立刻自动拔线**并清理旧连接池，完美适配定时轮询（如每 20 分钟 cron）场景。

### 4. 长任务稳定性与并发保护
- **超时与收尾保护**：默认任务超时 `3600s`（最高 `7200s`）+ 写终稿时自动宽限 `30s` 防冤杀 + 超时/取消保留已产出的部分正文与工具进度；
- **智能空闲看门狗**：默认空闲阈值 `900s`；当远端 `agy` 调用 `schedule` 进入定时等待或存在 `in_progress` 长耗时工具调用时自动暂停空闲计时（仍由外层总超时兜底）；
- **安全与效率**：60 秒滑动单线写锁防多节点并发写坏工作区、`host_grep` 高速检索、`host_read` 64 KiB/400 行默认上限防撑爆上下文、自动内联远端 `.gemini/.../brain/*.md` 报告。

---

## 一行安装与零密钥组网（Tailscale 内网）

前提：本机已安装 **Node.js >= 22 LTS**、**Git**、**Tailscale** 与官方 **`agy` CLI**。

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/Wq5881898/agy-mesh/main/scripts/install.ps1 | iex
```

### Ubuntu / Linux (Bash)
```bash
curl -fsSL https://raw.githubusercontent.com/Wq5881898/agy-mesh/main/scripts/install.sh | bash
```

只需这一行命令，即可在同 Tailscale 账号的每台机器上自动完成拉取编译、`agy-mesh up` 初始化、安装开机常驻服务、零密钥双向全网互联、注册统一 `agy-mesh` MCP、`/peer-*` Tab 补全 Skill 与 `hooks.json`（如需仅安装不自动组网，可设置环境变量 `AGY_MESH_NO_UP=1`）。

---

## 接入公网非 Tailscale VPS（按需自动插拔 SSH 隧道）

```bash
# 1. 在 VPS 上安装并仅监听 127.0.0.1:8765（不进 Tailscale、autoJoin=false）
agy-mesh init --name vps1 --bind 127.0.0.1 --port 8765 --workspace app=/srv/myapp:readwrite
agy-mesh service install && agy-mesh service start
agy-mesh pair create --for node-a --raw

# 2. 在发起端（已有免密 SSH 到 VPS）导入配对串并绑定按需插拔隧道
agy-mesh pair add <VPS配对串> \
  --ssh-tunnel user@203.0.113.10 \
  --local-port 38765 \
  --reverse-port 38766

# 3. （可选，若需 VPS 在插线期间反向读写/测试发起端代码）
#    在发起端签发给 VPS：agy-mesh pair create --for vps1 --raw
#    在 VPS 上导入并指向反向隧道端口：
agy-mesh pair add <发起端配对串> --url http://127.0.0.1:38766/mcp --no-mcp-config
agy-mesh service restart
```

---

## 常用运维与手动配对命令

```bash
agy-mesh status                         # 1 秒全网在线/忙闲快照
agy-mesh top                            # 终端实时 TUI 仪表盘 + 操作审计流
agy-mesh doctor                         # 6 项运行环境体检
agy-mesh service <install|start|stop|restart|status|uninstall>
# 本地可视化看板：浏览器打开 http://127.0.0.1:18766/ui（或 bindHost 端口 + 1）

# 手动配对备选（跨账号或无 auto-join 时）
agy-mesh pair --ssh node-b              # 经 SSH 一键双向配对
agy-mesh pair --accept                  # 接收端开启 60s 一次性 6 位 PIN 窗口
agy-mesh pair <IP> --port 8765 --code <6位码>
```

---

## 核心模块一览

| 模块 | 目录 | 职责 |
| :--- | :--- | :--- |
| `config` | `src/config/` | 跨平台配置路径、Zod 校验、配对串编解码与随机门禁 Token（SHA-256 哈希 + 等时比对） |
| `workspace-guard` | `src/workspace-guard/` | 目录白名单、符号链接/Windows junction 真实路径防逃逸、分级权限、60s 滑动单线写锁 |
| `host-ops` | `src/host-ops/` | `host_list` / `host_read` / `host_grep` / `host_edit` / `host_run_command` / `host_screenshot` |
| `acp-runner` | `src/acp-runner/` | 官方 `@agentclientprotocol/sdk` 会话驱动、`agent_thought_chunk` 过滤、权限白名单、智能看门狗、写终稿宽限、进程树强杀 |
| `mesh-server` | `src/mesh-server/` | Streamable HTTP 双向 MCP 服务、同 Tailscale 账号零密钥 `/pair/auto-join`、长轮询、幂等、祖先链防循环、仅本机 `/ui` 看板 |
| `peer-client` | `src/peer-client/` | 统一动态路由 `agy-mesh router`、长连接池、严格防错路由、`SshTunnelManager` 按需自动插拔隧道 |
| `cli-ops` | `src/cli-ops/` | `up` / `service` / `doctor` / `discover` / `pair` / `status` / `top` / `peer-hook` 零模型 Hook 与 `/peer-*` Skill 同步 |

---

## 安全与合规边界

- 本项目**不读取、不提取、不转发**任何 Google OAuth 凭据，不做通用模型代理（不暴露 OpenAI/Anthropic 兼容接口），不改写客户端身份（无 cloak）。
- 节点间门禁 Token 仅由 `agy-mesh` 在本地随机生成，按调用方独立签发、以 SHA-256 哈希存储、可随时单独吊销；Tailscale 节点仅监听 Tailscale 内网 IP，公网 VPS 仅监听 `127.0.0.1` 并通过单向/按需 SSH 隧道接入，本地监控 `/ui` 仅监听 `127.0.0.1`。
- 详细边界与风险说明见 [docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)。
