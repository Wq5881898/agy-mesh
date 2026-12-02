# agy-mesh

**Bidirectional thin MCP/ACP collaboration mesh for official Google Antigravity (`agy`) nodes over Tailscale.**

让同一位使用者在多台 Windows 和 Ubuntu 机器上运行**未修改的官方 `agy`**，通过 Tailscale 私有网络组成**无中心网关、对等双向的 MCP 协作网**：
- 每台机器固定使用本机原生官方登录（绝不读取、复制或轮换 Google OAuth token）；
- 每台机器常驻同一个 `agy-mesh` 薄服务，同时提供 **任务委派**（调用对方 `agy acp`）与受目录白名单保护的 **现场操作**（读/改文件、截断大日志的命令测试、轻量压缩桌面截屏）；
- 平时直接按原生方式启动 `agy`，无需额外聊天 UI、数据库或 Docker。

详细架构设计请参阅：[docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)

---

## 核心模块

| 模块 | 目录 | 状态 | 职责 |
| :--- | :--- | :--- | :--- |
| `config` | `src/config/` | ✅ 阶段一完成 | 跨平台配置路径、Zod 校验、配对串编解码与随机门禁 Token 生成 |
| `workspace-guard` | `src/workspace-guard/` | ✅ 阶段一完成 | 目录白名单、符号链接/Windows junction 真实路径防逃逸、分级权限（`readonly`/`verify`/`readwrite`）、单线写锁 |
| `host-ops` | `src/host-ops/` | ✅ 阶段一完成 | `host_list` / `host_read` / `host_edit` / `host_run_command`（头尾各 12 KiB 截断 + 全量写盘 + 进程树超时强杀） / `host_screenshot`（轻量缩放压缩 + 区域裁剪） |
| `cli-ops` | `src/cli-ops/` | ✅ 阶段一完成（`doctor`/`init`/`discover`） | 6 项红绿灯环境体检、节点初始化、Tailscale 自动探测 |
| `acp-runner` | `src/acp-runner/` | 🚧 阶段二实施中 | 官方 `@agentclientprotocol/sdk` 会话驱动、合法模式映射（拒绝 `yolo`）、看门狗、跨平台进程树强杀 |
| `mesh-server` | `src/mesh-server/` | 🚧 阶段二实施中 | Streamable HTTP 双向 MCP 服务、门禁鉴权、幂等、祖先链防循环、`/health` & `/status` & `/ui` |
| `peer-client` | `src/peer-client/` | 🚧 阶段二实施中 | 给官方 `agy` 挂载的 stdio MCP 转发进程、显式调用链注入、附件搬运 |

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

### 手动开发安装
```bash
git clone https://github.com/Wq5881898/agy-mesh.git
cd agy-mesh
npm install
npm test
```

---

## 快速使用（阶段一已可用命令）

```bash
# 1. 环境体检（Node / agy / agy acp / Tailscale / 截屏 / 端口）
agy-mesh doctor

# 2. 初始化本机节点配置与首批白名单目录
agy-mesh init --name node-a --port 8765 --workspace demo=./

# 3. 探测同一 Tailscale 网络中在线的 agy-mesh 节点
agy-mesh discover
```

---

## 安全与合规边界

- 本项目**不读取、不提取、不转发**任何 Google OAuth 凭据，不做通用模型代理（不暴露 OpenAI/Anthropic 兼容接口），不改写客户端身份（无 cloak）。
- 节点间门禁 Token 仅由 `agy-mesh` 在本地随机生成，按调用方独立签发、可随时单独吊销，且只监听 Tailscale 内网 IP（本地监控 `/ui` 仅监听 `127.0.0.1`）。
- 详细边界与风险说明见 [docs/TECHNICAL_DESIGN.zh-CN.md](./docs/TECHNICAL_DESIGN.zh-CN.md)。
