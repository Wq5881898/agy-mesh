# agy-mesh 零口令自动全互联、常驻服务与并发保护设计方案

版本：0.3-draft  
日期：2026-12-03  
状态：方案评审中（定稿后再进入编码实现）

---

## 1. 背景与目标

当前 `agy-mesh` 已打通 Windows 双机双向 MCP/ACP 协作，但节点上线与运维仍存在三处明显摩擦：
1. **手工配对成本高**：每新增一台机器，都需要人工在旧节点开 6 位 PIN 窗口、在新节点输 IP 和 PIN，N 台机器两两全互联需要 $N(N-1)/2$ 次手工操作。
2. **缺少内置常驻服务管理**：节点需要手工后台跑 `agy-mesh serve`，一旦会话退出或系统重启，服务就会掉线导致对端反向调用失败。
3. **多机并发写保护尚未真正激活**：`WorkspaceGuard` 虽然已实现 `WriteLease`，但 `host_edit` 目前仅调用 `assertWriteLease` 而未自动 `acquireWriteLease`，在 3 节点并发协同（例如 A 同时派活给 B 和 C）时无法阻止后写覆盖先写。

本方案聚焦**“打通即用、极简上线、并发安全”**三个核心目标：
- **每台机器永远只跑一行命令：`agy-mesh up`**（零口令、零 PIN、无中心节点）。
- **内置开机自启常驻服务：`agy-mesh service`**（Windows 交互式 Session 1 计划任务 / Ubuntu `systemd --user`）。
- **去中心化自动发现与两两全互联**：第 1 台启动自动待机可被探测；第 2 台启动自动与第 1 台互连；第 3 台启动一次发现第 1、2 台并分别直连；错峰开机由后台巡检自动补连。
- **并发防撞车与安全闭环**：真正激活单写者滑窗租约、原子写入防碰撞、强化多跳防环路验证，并完成双机反向对称验收（含反向桌面截屏）。

> **本阶段刻意不做（留作后续迭代）**：`--join-key` 共享口令分组、`--trust-tailnet-owner` 显式策略开关、`--trusted` 权限一键预设，以及单 MCP 聚合路由器。本阶段优先把个人 Tailnet 下的零口令全自动互联和并发安全打牢。

---

## 2. 总体流程与全互联拓扑

```mermaid
flowchart TB
    subgraph Boot["任意机器仅执行一行命令: agy-mesh up"]
        S1["1. 自动 init / 复用已有 config.json"] --> S2["2. 注册并启动常驻服务 (Session 1 / systemd)"]
        S2 --> S3["3. 立刻扫描 tailscale status --json"]
        S3 --> S4["4. 发现未配对的同账号在线节点 -> POST /pair/auto-join"]
        S4 --> S5["5. 双方写入独立 Bearer Token 与 mcp_config.json"]
        S5 --> S6["6. 后台每 30s 静默巡检新上线节点"]
    end
```

### 2.1 三节点（N 节点）去中心化全互联演进
所有节点地位完全平等，不存在中心服务器（Master/Hub）：

| 阶段 | 动作 | 网络拓扑与结果 |
|---|---|---|
| **第 1 台（A）上线** | 执行 `agy-mesh up` | 自动初始化并启动常驻服务；扫 Tailnet 无其他 `agy-mesh` 节点 → 保持 `/health` 返回 `autoJoin: true`，静默待机等待探测 |
| **第 2 台（B）上线** | 执行 `agy-mesh up` | 启动常驻服务（同样对外 `autoJoin: true`）；扫 Tailnet 发现 `[A]` → 发起 `/pair/auto-join` → 完成 **`A ↔ B`** 双向配对 |
| **第 3 台（C）上线** | 执行 `agy-mesh up` | 启动常驻服务；扫 Tailnet **同时发现 `[A, B]`** → 分别并发向 A 和 B 发起配对 → 同时建立 **`A ↔ C`** 与 **`B ↔ C`** 直连 |
| **错峰开机 / 重连** | 例如 C 启动时 B 刚好关机 | C 先完成 `A ↔ C`；之后 B 开机上线，30 秒内后台巡检发现彼此未配对 → 自动补齐 **`B ↔ C`** |

最终结果：A 拥有 `[B, C]`，B 拥有 `[A, C]`，C 拥有 `[A, B]`。即使 A 关机，**B ↔ C 依然直接互通**。

---

## 3. 零口令自动互连协议与安全边界

零口令**不等于**无认证裸奔。底层直接复用 Tailscale（WireGuard 端到端加密 + Tailscale 账号身份）作为强信任根，服务端在接收自动入网请求时执行 **四重强制核验**：

### 3.1 健康探活扩展（`GET /health`）
保持公开只读，仅新增 1 个布尔字段用于宣告可自动发现：
```json
{
  "app": "agy-mesh",
  "version": "0.2.0",
  "nodeId": "node-a",
  "os": "windows",
  "capabilities": ["acp", "host-ops", "screenshot"],
  "pairingOpen": false,
  "autoJoin": true
}
```
- 节点配置新增 `autoJoin?: boolean`（通过 `agy-mesh up` 初始化或启用时为 `true`；手动禁用可设为 `false`）。

### 3.2 自动入网接口（`POST /pair/auto-join`）

**请求体**（发起方 B 发往接收方 A）：
```json
{
  "peerNodeId": "node-b",
  "peerUrl": "http://100.64.0.11:8765/mcp",
  "peerOs": "windows",
  "peerCapabilities": ["acp", "host-ops", "screenshot"],
  "tokenForAcceptor": "am_xxx_issued_by_B_for_A"
}
```

**服务端四重强制核验（缺一即返回 HTTP `403 Forbidden`）**：
1. **开关核验**：本机配置必须开启 `autoJoin: true`（否则 `403`）。
2. **真实 WireGuard 来源 IP 核验**：
   - 从底层 TCP 连接 `req.socket.remoteAddress` 提取真实来源 IPv4（处理 `::ffff:100.x.y.z` 映射格式），**绝不信任任何 `X-Forwarded-For` 等 HTTP 头**。
   - 来源 IP 必须落在 Tailscale CGNAT 网段 `100.64.0.0/10` 内（本机单元测试可通过注入自定义 verifier 覆盖，生产默认严格校验）。
3. **Tailscale 同账号归属核验（防外部共享节点）**：
   - 查询本机 `tailscale status --json`（内存中缓存 15 秒，避免高频拉起子进程）：
     - 来源 IP 必须命中本 Tailnet 中某个在线的 `Peer`；
     - 必须满足 **`peer.UserID === Self.UserID`** 且 **`!peer.ShareeNode`**（确保对方确实登录在同一位使用者的 Tailscale 账号下，彻底挡住外部共享进来的机器）。
4. **声称地址一致性核验**：
   - 请求体中的 `peerUrl` 解析出的 hostname 必须与真实来源 IP **完全一致**，协议必须为 `http:`，端口为合法端口（1024–65535），防止冒名把回调指向第三方地址。

**核验通过后的双向落地**：
- A 为 B 签发独立随机 256-bit Bearer Token（`tokenForPeer`），仅将 SHA-256 hash 写入 A 的 `inboundClients`；
- A 将 B 的 `peerUrl` 与 `tokenForAcceptor` 写入 A 的 `peers`；
- A 原子保存本机 `config.json` 并更新本机官方 `~/.gemini/config/mcp_config.json`（注册 `peer-<peerNodeId>`）；
- A 返回 HTTP `200`：
```json
{
  "ok": true,
  "alreadyPaired": false,
  "nodeId": "node-a",
  "os": "windows",
  "capabilities": ["acp", "host-ops", "screenshot"],
  "tokenForPeer": "am_yyy_issued_by_A_for_B"
}
```
- B 收到 `200` 后，将 A 写入 B 的 `peers`、将 B 刚才发出的 `tokenForAcceptor` 的 SHA-256 hash 写入 B 的 `inboundClients`，原子保存 B 的 `config.json` 并更新 B 的官方 `mcp_config.json`。
- **热生效**：A 与 B 都在内存中即时生效，**无需重启 `serve`** 即可立刻互调 `/mcp` 与 `/status`。

### 3.3 双机同时启动的防撞车（竞态处理）
当 A 和 B 几乎在同一秒启动时，双方都可能扫描到对方并同时调用 `/pair/auto-join`，如果无协调会导致互相覆盖刚签发的 token。采用**三层防撞车机制**：
1. **发起方字典序错峰（Tie-Breaker）**：
   - 自动发现巡检发现一个尚未配对的在线节点 `remoteNodeId` 时：
     - 若 `selfNodeId < remoteNodeId`（按字典序）：**立刻主动发起** `/pair/auto-join`；
     - 若 `selfNodeId > remoteNodeId`：首次发现先等待 1 个巡检宽限周期（例如 15 秒），给较小方优先发起的机会；宽限期满仍未建立连接再由本方主动发起（覆盖较小方重启/网络瞬断场景）。
2. **每对节点内存串行锁**：
   - 服务端与客户端均维护 `inFlightPairs: Set<string>`（按 `peerNodeId` 互斥），同一时间对同一节点只允许存在一个进行中的配对事务。
3. **已配对幂等保护（不破坏现役 Token）**：
   - 收到来自 `peerNodeId` 的 `/pair/auto-join` 时，若本机已存在该 `peerNodeId` 且用现有保存的 token 探活对方 `/status` 返回 `200 OK`（说明现有双向链路完全健康），则**不覆盖现有凭据**，直接返回 `200 { ok: true, alreadyPaired: true }`；
   - 仅当本机尚无该节点，或现有凭据已失效（对方重装导致 `/status` 返回 `401 Unauthorized`）时，才签发并轮换新凭据——这样连**某台机器重装系统后也能自动无感重连**！

---

## 4. 并发协同保护：防多跳环路 + 防同时改坏文件

当 3 台及以上机器互联后，常见并发场景包括：
- **并发扇出**：A 同时把任务 1 派给 B、把任务 2 派给 C；
- **多跳接力**：A 派给 B，B 再转派给 C（`A → B → C`）；
- **共享工作区并发访问**：B 和 C 同时通过反向 MCP 读写 A 上的同一个项目目录。

### 4.1 并发任务与防多跳环路保障
| 维度 | 当前机制与行为 | 本次核查与补强 |
|---|---|---|
| **并行度** | 每节点独立维护 `maxTaskSlots`（默认 1）；A 同时向 B、C 提交任务互不阻塞 | 保持独立，新增 3 节点并发扇出集成测试验证互不干扰 |
| **防环路** | `LoopGuard` 校验 `ancestors`：若本节点 ID 已在 `ancestors` 中，直接拒绝（`LOOP_DETECTED`） | 补齐真实 3 节点 `A → B → C → A` 环路阻断集成测试 |
| **深度限制** | `ancestors.length > maxDelegationDepth`（默认 3）拒绝（`MAX_DEPTH_EXCEEDED`） | 已具备，继续严格执行 |
| **嵌套超时收敛** | 根委派（无 `parentTaskId`）采用目标节点 3600s 预算；子跳（有 `parentTaskId`）严格继承且不可延长上游 `deadlineEpochMs` | 已在 `9f8e190` 实现，补单测确保子跳绝不突破根截止时间 |

### 4.2 真正落地“防同时改坏同一文件”（单写者滑窗租约）
针对上一轮代码核查发现的缺口（`host_edit` 仅调用 `assertWriteLease` 未自动上锁），本次做完整闭环：

1. **读操作零锁并发**：`host_list`、`host_read`、`host_grep`、`host_screenshot` 保持完全无锁并发，B 和 C 可同时高频读取 A 的代码。
2. **写操作自动获取 60 秒滑窗租约**：
   - 在 [src/host-ops/index.ts](../src/host-ops/index.ts) 的 `hostEdit()` 中，将 `this.guard.assertWriteLease(...)` 升级为：
     ```ts
     this.guard.acquireWriteLease(params.workspaceId, callerNodeId, 60_000);
     ```
   - **效果**：
     - B 对 A 的工作区 `W`（无论用 ID 还是绝对路径，均按 `canonicalRoot` 归一化）首次调用 `host_edit` 时，自动获得 `W` 的 60 秒写租约；
     - B 在 60 秒内持续编辑 `W` 下任意文件时，自动平滑续期 60 秒；
     - 若此时 C 也试图调用 `host_edit` 修改 `W`（哪怕用 `mode="write"` 整文件覆盖），A 立即拦截并返回明确错误：`WRITE_LEASE_CONFLICT`（附带当前写锁持有者 `node-b` 与过期时间戳），彻底杜绝“后写静默覆盖先写”；
     - B 停止写入 60 秒后租约自动释放（避免因远端断网或崩溃导致永久死锁），C 即可安全接手。
3. **原子临时文件防并发碰撞**：
   - 将 `hostEdit` 临时文件名从 `${path}.agymesh.tmp.${process.pid}` 升级为：
     ```ts
     `${resolved.absolutePath}.agymesh.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`
     ```
   - 即使同一节点在同一毫秒并发发出两个不同文件的写请求或重入，也不会发生临时文件名冲突。
4. **冲突审计可观测**：
   - 所有被 `WRITE_LEASE_CONFLICT` 拦下的写入请求都会按 `status: "denied"` 写入 `audits.jsonl` 并在本机 Web UI `/ui` 与 `agy-mesh top` 中可见。

---

## 5. 常驻服务管理（`agy-mesh service`）与一行命令（`agy-mesh up`）

### 5.1 子命令 `agy-mesh service <action>`
提供跨平台统一生命周期管理，支持 `install | start | stop | restart | status | uninstall`：

| 平台 | 实现方式 | 关键特性 |
|---|---|---|
| **Windows 11** | 当前用户的 Windows 计划任务 `agy-mesh-serve`（`LogonType Interactive`, `RunLevel Limited`） | 1. 独立于 Antigravity 对话进程，不会随会话重启掉线；<br>2. 运行在交互式桌面 **Session 1**，原生支持 `ffmpeg-gdigrab` 桌面截屏；<br>3. 登录自启（`AtLogOn`）、不限执行时长、异常退出自动重启、日志追加至 `%LOCALAPPDATA%\agy-mesh\serve.log` |
| **Ubuntu Linux** | `~/.config/systemd/user/agy-mesh.service` | 1. `Restart=on-failure`、`RestartSec=5`；<br>2. `systemctl --user daemon-reload && enable --now`；<br>3. 若检测到无linger，提示可执行 `loginctl enable-linger $USER` 实现无登录后台保活 |

### 5.2 一行命令总入口：`agy-mesh up`
命令签名：
```bash
agy-mesh up [--name <node-id>] [--port <8765>] [--no-service]
```
内部按严格幂等顺序执行（重复执行安全无副作用）：
1. **检查或自动初始化配置**：
   - 若 `config.json` 不存在：自动检测本机 Tailscale IPv4、官方 `agy` 路径、默认主机名，创建配置并默认写入 `autoJoin: true`、`defaultTaskTimeoutSeconds: 3600`；
   - 若 `config.json` 已存在：保留全部已有工作区、peers、inboundClients 与自定义端口，仅确保 `autoJoin: true`。
2. **防火墙预检（Windows）**：
   - 检查是否存在针对 `100.64.0.0/10` TCP `<port>` 的入站放行规则；若无且当前具管理员权限则自动添加，无管理员权限则打印单行 PowerShell 放行提示（不中断主流程）。
3. **安装并启动/重启常驻服务**（除非显式 `--no-service`）：
   - 调用 `service install` + `service restart`，等待本机 `/health` 返回 `200 OK`（最长 8 秒）。
4. **触发一轮立即自动发现与全互联**：
   - 扫描 `tailscale status --json` 中同账号在线节点，探活 `/health`，对尚未配对且 `autoJoin: true` 的节点立即完成双向 `/pair/auto-join`（无需等第一个 30 秒周期）。
5. **打印清晰总结**：
   - 打印本机 MCP 地址、Web 看板地址、服务状态（Session / systemd）；
   - 打印当前 `agy-mesh status` 全网表格（展示已自动连上的全部节点；若你是第 1 台，则提示“暂未发现其他节点，已进入常驻可发现状态，在其他机器运行 `agy-mesh up` 即可自动互联”）。

---

## 6. 代码模块改动清单

| 文件 | 变更类型 | 职责说明 |
|---|---|---|
| `src/types.ts` & `src/config/store.ts` | 修改 | `NodeConfig` 新增 `autoJoin?: boolean`（默认 `false` 保持显式开启；`agy-mesh up` 自动设为 `true`） |
| `src/cli-ops/discover.ts` | 修改 | `TailscalePeerInfo` 补充 `userId`、`sameOwner`、`shareeNode` 字段；`/health` 探测解析 `autoJoin` 字段；提供带 15 秒缓存的 `verifyTailscaleSameOwnerPeer(sourceIp)` |
| `src/cli-ops/auto-mesh.ts` | **新增** | 自动发现与自动入网协调器：封装单轮扫描、字典序防撞车、`POST /pair/auto-join` 客户端调用、30 秒后台定时器（支持 `stop()` 优雅清理） |
| `src/mesh-server/index.ts` | 修改 | `/health` 输出 `autoJoin`；新增 `POST /pair/auto-join`（四重核验 + 幂等防覆写 + 内存热生效 + 同步写 `mcp_config.json`）；启动时若 `autoJoin: true` 自动挂载后台 30s 巡检器并在 `stop()` 时清理 |
| `src/host-ops/index.ts` | 修改 | `hostEdit` 升级为 `acquireWriteLease(..., 60_000)` 真正启用 60 秒滑窗单写者写锁 + 临时文件名加 4 字节随机后缀 |
| `src/cli-ops/service.ts` | **新增** | 跨平台常驻服务管理（Windows Session 1 计划任务 + Linux `systemd --user`），实现 `install/start/stop/restart/status/uninstall` |
| `src/cli-ops/up.ts` & `src/cli.ts` | **新增/修改** | 注册 `agy-mesh up` 与 `agy-mesh service <action>` CLI 入口并更新 `--help` |
| `test/auto-mesh-and-lease.test.ts` | **新增** | 覆盖自动入网四重校验、3 节点全互联、双机并发写租约冲突（`WRITE_LEASE_CONFLICT`）、3 节点环路拦截与子跳截止时间单测 |

---

## 7. 验收清单（实机闭环标准）

代码实现并跑通全部单元测试后，按以下 4 项完成多机实机验收：
1. **常驻服务自启验收**：在 `node-win-a` 与 `node-win-b` 上均执行 `agy-mesh up`（或 `agy-mesh service install`），确认两台机器均以 **Windows Session 1 计划任务 `agy-mesh-serve`** 常驻运行，不依赖任何聊天终端进程。
2. **零口令自动互联验收**：验证 `/health` 返回 `autoJoin: true`，模拟第 2、第 3 节点自动发现并完成无 PIN 两两全互联（同时验证非同账号来源 IP 被 `403` 拦截）。
3. **并发写租约验收**：模拟节点 B 写入某工作区后，节点 C 立即试图写入同一工作区，确认宿主节点立即返回 `WRITE_LEASE_CONFLICT` 且审计记为 `denied`，而并发读操作全部 `ok`。
4. **反向对称验收（`node-win-b` → `node-win-a`）**：
   - 从 `node-win-b` 反向委派一次真实 ACP 任务给 `node-win-a`，验证执行与回传闭环；
   - 从 `node-win-b` 反向调用 `node-win-a` 的 `host_screenshot`，验证 Session 1 常驻服务能正常截取桌面清晰画面（非黑屏、无 AMSI 拦截）。
