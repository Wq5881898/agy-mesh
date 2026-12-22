import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LivePeerSummary } from "../peer-client/router.js";
import type { NodeConfig, PeerDefinition } from "../types.js";

export interface PreInvocationHookInput {
  invocationNum?: number;
  initialNumSteps?: number;
  lastUserInput?: string;
  hookEventName?: string;
  conversationId?: string;
  [key: string]: unknown;
}

export interface PreInvocationHookOutput {
  injectSteps?: Array<{
    systemMessage?: {
      systemMessage: string;
      metadata?: Record<string, unknown>;
    };
  }>;
  terminationBehavior?: "" | "terminate";
}

export interface PeerHookOptions {
  configFile?: string;
  probeTimeoutMs?: number;
  probePeersFn?: (config: NodeConfig, timeoutMs: number) => Promise<LivePeerSummary[]>;
}

function getDefaultConfigFile(): string {
  const configDir = process.env.AGY_MESH_CONFIG_DIR || path.join(os.homedir(), ".config", "agy-mesh");
  return path.join(configDir, "config.json");
}

function toSkillName(nodeId: string): string {
  const slug = nodeId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return `peer-${slug || "node"}`;
}

function extractHostPort(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function matchPeerToken(peers: PeerDefinition[], rawToken: string): PeerDefinition | undefined {
  const token = rawToken.trim();
  if (!token) {
    return undefined;
  }
  const exact = peers.find((p) => p.nodeId === token);
  if (exact) {
    return exact;
  }
  const lower = token.toLowerCase();
  const normalizedSlashName = lower.startsWith("peer-") ? lower : `peer-${lower}`;
  return peers.find(
    (p) => p.nodeId.toLowerCase() === lower ||
      p.alias?.toLowerCase() === lower ||
      toSkillName(p.alias ?? p.nodeId) === normalizedSlashName ||
      toSkillName(p.nodeId) === normalizedSlashName,
  );
}

function looksLikePeerIdentifier(token: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(token);
}

function formatLivePeerTable(
  selfNodeId: string,
  peers: LivePeerSummary[],
  defs: PeerDefinition[] = [],
): string {
  const aliasOf = (id: string): string | undefined => defs.find((d) => d.nodeId === id)?.alias;
  if (peers.length === 0) {
    return [
      `### agy-mesh 节点清单（本机：\`${selfNodeId}\`）`,
      "",
      "当前尚未配对任何远程节点。请在其它 Tailscale 机器上运行 `agy-mesh up` 自动组网。",
    ].join("\n");
  }

  const rows = peers.map((p) => {
    const slash = `/${toSkillName(aliasOf(p.nodeId) ?? p.nodeId)}`;
    const state = p.online ? `UP · ${p.detail}` : `OFFLINE (${p.detail})`;
    const hostPort = extractHostPort(p.url);
    return `| \`${slash}\` | \`${p.nodeId}${aliasOf(p.nodeId) ? ` (${aliasOf(p.nodeId)})` : ""}\` | ${p.os} | ${state} | \`${hostPort}\` |`;
  });

  const exampleSlash = `/${toSkillName(aliasOf(peers[0]!.nodeId) ?? peers[0]!.nodeId)}`;
  return [
    `### agy-mesh 节点清单（本机：\`${selfNodeId}\`）`,
    "",
    "| Slash 补全 | 节点 | OS | 实时状态 | 地址 |",
    "| :--- | :--- | :--- | :--- | :--- |",
    ...rows,
    "",
    `> 提示：直接敲 \`/peer-\` 可用 **↑/↓ + Tab** 补全节点名，后面跟任务即可一轮直达（例如：\`${exampleSlash} 帮我检查日志\`）。`,
  ].join("\n");
}

function terminateWithMarkdown(markdown: string): PreInvocationHookOutput {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
    terminationBehavior: "terminate",
  };
}

async function probePeersFast(config: NodeConfig, timeoutMs: number): Promise<LivePeerSummary[]> {
  return Promise.all(
    config.peers.map(async (peer): Promise<LivePeerSummary> => {
      if (peer.sshTunnel) {
        return {
          nodeId: peer.nodeId,
          os: peer.os ?? "unknown",
          url: peer.url,
          online: true,
          busy: false,
          activeTasks: 0,
          maxSlots: 1,
          detail: "STANDBY (on-demand SSH)",
        };
      }
      const statusUrl = peer.url.replace(/\/mcp\/?$/, "/status");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(statusUrl, {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: ctrl.signal,
        });
        if (!res.ok) {
          return {
            nodeId: peer.nodeId,
            os: peer.os ?? "unknown",
            url: peer.url,
            online: false,
            busy: false,
            activeTasks: 0,
            maxSlots: 1,
            detail: `HTTP ${res.status}`,
          };
        }
        const body = (await res.json()) as {
          os?: string;
          activeTasks?: number;
          maxSlots?: number;
          uptimeSeconds?: number;
        };
        const activeTasks = body.activeTasks ?? 0;
        const maxSlots = body.maxSlots ?? 1;
        return {
          nodeId: peer.nodeId,
          os: body.os ?? peer.os ?? "unknown",
          url: peer.url,
          online: true,
          busy: activeTasks >= maxSlots,
          activeTasks,
          maxSlots,
          uptimeSeconds: body.uptimeSeconds,
          detail: activeTasks >= maxSlots ? `BUSY ${activeTasks}/${maxSlots}` : `IDLE ${activeTasks}/${maxSlots}`,
        };
      } catch (err: unknown) {
        const isAbort = err instanceof Error && err.name === "AbortError";
        return {
          nodeId: peer.nodeId,
          os: peer.os ?? "unknown",
          url: peer.url,
          online: false,
          busy: false,
          activeTasks: 0,
          maxSlots: 1,
          detail: isAbort ? "timeout" : "offline",
        };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}

async function probeAllPeers(
  config: NodeConfig,
  options: PeerHookOptions,
): Promise<LivePeerSummary[]> {
  const timeoutMs = options.probeTimeoutMs ?? 1500;
  if (options.probePeersFn) {
    return options.probePeersFn(config, timeoutMs);
  }
  return probePeersFast(config, timeoutMs);
}

async function probeSinglePeer(
  config: NodeConfig,
  peer: PeerDefinition,
  options: PeerHookOptions,
): Promise<LivePeerSummary> {
  const singleConfig: NodeConfig = { ...config, peers: [peer] };
  const list = await probeAllPeers(singleConfig, options);
  return (
    list[0] ?? {
      nodeId: peer.nodeId,
      os: peer.os ?? "unknown",
      url: peer.url,
      online: false,
      busy: false,
      activeTasks: 0,
      maxSlots: 1,
      detail: "offline",
    }
  );
}

function readNodeConfigFast(configFile: string): NodeConfig {
  const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as Partial<NodeConfig>;
  return {
    ...(parsed as NodeConfig),
    nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : "local",
    peers: Array.isArray(parsed.peers) ? parsed.peers : [],
  };
}

/**
 * Zero-dependency, fast handler for official agy's `PreInvocation` hook (`~/.gemini/config/hooks.json`).
 *
 * - Normal user prompts return `{}` immediately with zero third-party module load overhead.
 * - Bare `/peer` or bare `/peer-<id>` renders live config/status directly via `user_markdown`
 *   with `terminationBehavior: "terminate"` (0 model calls, 0 tokens, instant response).
 * - Invalid peer names (e.g. `/peer 219 ...` or `/peer-219 ...`) are blocked immediately before
 *   the LLM runs, preventing wasted thinking and cross-node misrouting.
 * - Valid `/peer-<id> <task>` or `/peer <id> <task>` injects an exact validated peer binding so
 *   the model dispatches directly in 1 turn without a redundant `mesh_peers` round-trip.
 */
export async function handlePeerPreInvocationHook(
  input: PreInvocationHookInput,
  options: PeerHookOptions = {},
): Promise<PreInvocationHookOutput> {
  if (typeof input.invocationNum === "number" && input.invocationNum > 1) {
    return {};
  }

  const raw = typeof input.lastUserInput === "string" ? input.lastUserInput.trim() : "";
  if (!raw.startsWith("/peer")) {
    return {};
  }

  const match = raw.match(/^\/peer(?:-([^\s]+))?(?:\s+([\s\S]*))?$/);
  if (!match) {
    return {};
  }

  const slashSlug = match[1]?.trim() ?? "";
  const restAfterCmd = match[2]?.trim() ?? "";

  const configFile = options.configFile ?? getDefaultConfigFile();
  if (!fs.existsSync(configFile)) {
    return terminateWithMarkdown(
      `### agy-mesh 尚未初始化\n\n未找到配置文件 \`${configFile}\`，请先运行 \`agy-mesh up\`。`,
    );
  }

  const config = readNodeConfigFast(configFile);

  if (slashSlug) {
    const matched = matchPeerToken(config.peers, slashSlug);
    if (!matched) {
      const livePeers = await probeAllPeers(config, options);
      return terminateWithMarkdown(
        [
          `### 未找到节点 \`${slashSlug}\`（已直接拦截，未调用模型）`,
          "",
          formatLivePeerTable(config.nodeId, livePeers, config.peers),
        ].join("\n"),
      );
    }

    if (!restAfterCmd) {
      const status = await probeSinglePeer(config, matched, options);
      const slash = `/${toSkillName(matched.alias ?? matched.nodeId)}`;
      const stateText = status.online ? `UP · ${status.detail}` : `OFFLINE (${status.detail})`;
      return terminateWithMarkdown(
        [
          `### 节点 \`${matched.nodeId}\`（${status.os} · ${stateText}）`,
          "",
          `- 地址：\`${extractHostPort(matched.url)}\``,
          `- 用法：直接输入 \`${slash} <你的任务>\` 即可一轮直达该节点（无需再查节点清单）。`,
        ].join("\n"),
      );
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[agy-mesh peer-hook] Target peer "${matched.nodeId}" (${matched.os ?? "unknown"}) is validated against live config.json. ` +
              `Call agy-mesh/task_submit directly with peer="${matched.nodeId}" in this turn (no redundant pre-flight mesh_peers call needed). ` +
              `NEVER substitute another peer.`,
          },
        },
      ],
    };
  }

  if (!restAfterCmd) {
    const livePeers = await probeAllPeers(config, options);
    return terminateWithMarkdown(formatLivePeerTable(config.nodeId, livePeers, config.peers));
  }

  const spaceIdx = restAfterCmd.search(/\s/);
  const firstToken = spaceIdx >= 0 ? restAfterCmd.slice(0, spaceIdx) : restAfterCmd;
  const trailingTask = spaceIdx >= 0 ? restAfterCmd.slice(spaceIdx).trim() : "";

  const matched = matchPeerToken(config.peers, firstToken);
  if (matched) {
    if (!trailingTask) {
      const status = await probeSinglePeer(config, matched, options);
      const slash = `/${toSkillName(matched.alias ?? matched.nodeId)}`;
      const stateText = status.online ? `UP · ${status.detail}` : `OFFLINE (${status.detail})`;
      return terminateWithMarkdown(
        [
          `### 节点 \`${matched.nodeId}\`（${status.os} · ${stateText}）`,
          "",
          `- 地址：\`${extractHostPort(matched.url)}\``,
          `- 用法：输入 \`${slash} <你的任务>\` 或 \`/peer ${matched.nodeId} <你的任务>\` 即可一轮直达。`,
        ].join("\n"),
      );
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              `[agy-mesh peer-hook] Target peer "${matched.nodeId}" (${matched.os ?? "unknown"}) is validated against live config.json. ` +
              `Call agy-mesh/task_submit directly with peer="${matched.nodeId}" in this turn (no redundant pre-flight mesh_peers call needed). ` +
              `NEVER substitute another peer.`,
          },
        },
      ],
    };
  }

  if (looksLikePeerIdentifier(firstToken)) {
    const livePeers = await probeAllPeers(config, options);
    return terminateWithMarkdown(
      [
        `### 未知节点 \`${firstToken}\`（已直接拦截，未调用模型）`,
        "",
        formatLivePeerTable(config.nodeId, livePeers, config.peers),
      ].join("\n"),
    );
  }

  const livePeers = await probeAllPeers(config, options);
  const peerSummary = livePeers
    .map((p) => `${p.nodeId} (${p.os}, ${p.online ? p.detail : "OFFLINE"})`)
    .join(", ");
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `[agy-mesh peer-hook] User invoked /peer without naming a peer. Live peers from config.json: [${peerSummary || "none"}]. ` +
            `Do NOT call mesh_peers again; use ask_question immediately to let the user pick one of these exact peers before dispatching their task.`,
        },
      },
    ],
  };
}

export async function runPeerPreInvocationHookCli(configFile?: string): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) {
      process.stdout.write("{}\n");
      return;
    }
    const input = JSON.parse(text) as PreInvocationHookInput;
    const output = await handlePeerPreInvocationHook(input, { configFile });
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
}
