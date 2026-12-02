# agy-mesh

**Bidirectional thin MCP/ACP collaboration mesh for official Google Antigravity (`agy`) nodes over Tailscale.**

让同一位使用者在多台 Windows 和 Ubuntu 机器上运行**未修改的官方 `agy`**，通过 Tailscale 私有网络组成**无中心网关、对等双向的 MCP 协作网**：
- 每台机器固定使用本机原生官方登录（绝不读取、复制或轮换 Google OAuth token）；
- 每台机器常驻同一个 `agy-mesh` 薄服务，同时提供 **任务委派**（调用对方 `agy acp`）与受目录白名单保护的 **现场操作**（读/改文件、截断大日志的命令测试、轻量压缩桌面截屏）；
- 平时直接按原生方式启动 `agy`，无需额外聊天 UI、数据库或 Docker。

详细架构设计请参阅：[docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)

---

## 核心模块（阶段一 + 阶段二已完成）

| 模块 | 目录 | 状态 | 职责 |
| :--- | :--- | :--- | :--- |
| `config` | `src/config/` | ✅ 完成 | 跨平台配置路径、Zod 校验、配对串编解码与随机门禁 Token（SHA-256 哈希 + 等时比对） |
| `workspace-guard` | `src/workspace-guard/` | ✅ 完成 | 目录白名单、符号链接/Windows junction 真实路径防逃逸、分级权限（`readonly`/`verify`/`readwrite`）、单线写锁 |
| `host-ops` | `src/host-ops/` | ✅ 完成 | `host_list` / `host_read` / `host_edit` / `host_run_command`（头尾各 12 KiB 截断 + 全量写盘 + 进程树超时强杀） / `host_screenshot`（轻量缩放压缩 + 区域裁剪 + 黑屏自检） |
| `acp-runner` | `src/acp-runner/` | ✅ 完成 | 官方 `@agentclientprotocol/sdk` 会话驱动、合法模式校验（拒 `yolo`）、`agent_thought_chunk` 过滤、`needs_approval` 快速收敛、活跃度看门狗、跨平台进程树强杀 |
| `mesh-server` | `src/mesh-server/` | ✅ 完成 | Streamable HTTP 双向 MCP 服务（10 工具）、按调用方独立门禁 Token、60–120s 长轮询、幂等、祖先链防循环、重启标 `unknown`、`/health` & `/status` & 仅本机 `127.0.0.1/ui` 可视化看板 |
| `peer-client` | `src/peer-client/` | ✅ 完成 | 给官方 `agy` 挂载的 stdio MCP 转发进程、显式调用链参数注入、本地附件路径转字节搬运 |
| `cli-ops` | `src/cli-ops/` | ✅ 完成 | `doctor` / `init` / `discover` / `pair`（`--ssh` 一键配对 + 6 位一次性配对码 + 手动配对串）/ `serve` / `status` / `top` |

---

## 一行拉取安装

前提：本机已安装 **Node.js >= 22 LTS**、**Git**、**Tailscale** 与官方 **`agy` CLI**。

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/Wq5881898/agy-mesh/main/scripts/install.ps1 | iex
```

### Ubuntu / Linux (Bash)
```bash
curl -fsSL https://raw.githubusercontent.com/Wq5881898/agy-mesh/main/scripts/install.sh | bash
```

---

## 两台机器互联完整步骤（3 分钟上手）

```bash
# 1. 两台机器分别初始化并体检
agy-mesh init --name node-a --port 8765 --workspace myproj=/path/to/project:readwrite
agy-mesh doctor

# 2. 探测同一 Tailscale 网络中的在线同伴
agy-mesh discover

# 3. 双向配对（三选一，全部自动签发独立门禁 Token 并备份写入 agy mcp_config.json）
# 方式 A：已有 SSH 免密（如连 Ubuntu 节点），一条命令完成双向配对
agy-mesh pair --ssh node-b

# 方式 B：Windows <-> Windows（无双向 SSH），用 60 秒一次性 6 位配对码
#   接收端执行：
agy-mesh pair --accept
#   发起端执行：
agy-mesh pair <目标Tailscale_IP> --port 8765 --code <6位码>

# 方式 C：手动配对串（每边各执行一次 create / add）
agy-mesh pair create --for node-b
agy-mesh pair add agy-pair-v1:...

# 4. 两边分别启动常驻服务（含本机 127.0.0.1 可视化看板）
agy-mesh serve

# 5. 随时监控运行状态（三选一）
agy-mesh status                  # 1 秒命令行快照
agy-mesh top                     # 终端实时 TUI 仪表盘 + 操作审计流
# 或浏览器打开 http://127.0.0.1:8766/ui （预览节点状态、最近截图、一键急停）
```

---

## 安全与合规边界

- 本项目**不读取、不提取、不转发**任何 Google OAuth 凭据，不做通用模型代理（不暴露 OpenAI/Anthropic 兼容接口），不改写客户端身份（无 cloak）。
- 节点间门禁 Token 仅由 `agy-mesh` 在本地随机生成，按调用方独立签发、以 SHA-256 哈希存储、可随时单独吊销；MCP 仅监听 Tailscale 内网 IP，本地监控 `/ui` 仅监听 `127.0.0.1`。
- 详细边界与风险说明见 [docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)。
