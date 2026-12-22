import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadNodeConfig } from "../config/store.js";
import { LIMITS, type NodeConfig, type PeerDefinition } from "../types.js";
import { buildOutboundCallChain, loadLocalAttachments } from "./index.js";
import { SshTunnelManager } from "./ssh-tunnel.js";

const APP_VERSION = "0.2.0";

const IDEMPOTENT_READ_TOOLS = new Set([
  "node_info",
  "task_get",
  "artifact_get",
  "host_list",
  "host_read",
  "host_grep",
]);

const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "needs_approval",
  "unknown",
]);

export interface LivePeerSummary {
  nodeId: string;
  alias?: string;
  os: string;
  url: string;
  online: boolean;
  busy: boolean;
  activeTasks: number;
  maxSlots: number;
  uptimeSeconds?: number;
  detail: string;
}

export interface MeshRouterOptions {
  configFile: string;
  /** Optional injected SshTunnelManager (used in tests and custom lifecycle control). */
  tunnelManager?: SshTunnelManager;
}

interface CachedPeerClient {
  url: string;
  token: string;
  client: Client;
}

/**
 * Resolves a requested peer identifier strictly against live `config.json` peers.
 * Never silently falls back to a different machine.
 */
export function resolvePeerStrict(
  config: NodeConfig,
  requestedPeer: string,
): { ok: true; peer: PeerDefinition } | { ok: false; errorText: string } {
  const raw = requestedPeer.trim();
  const exact = config.peers.find((p) => p.nodeId === raw);
  if (exact) {
    return { ok: true, peer: exact };
  }
  // Local short alias (e.g. "qc"), case-insensitive, optionally prefixed with "peer-".
  {
    const lower = raw.toLowerCase();
    const bare = lower.startsWith("peer-") ? lower.slice("peer-".length) : lower;
    const byAlias = config.peers.find(
      (p) => p.alias && (p.alias.toLowerCase() === lower || p.alias.toLowerCase() === bare),
    );
    if (byAlias) {
      return { ok: true, peer: byAlias };
    }
  }
  // Allow "peer-<id>" shorthand ONLY if <id> matches an exact configured nodeId
  if (raw.startsWith("peer-")) {
    const stripped = raw.slice("peer-".length);
    const strippedMatch = config.peers.find((p) => p.nodeId === stripped);
    if (strippedMatch) {
      return { ok: true, peer: strippedMatch };
    }
  }

  const available = config.peers.map((p) => (p.alias ? `${p.nodeId} (alias: ${p.alias})` : p.nodeId));
  return {
    ok: false,
    errorText: JSON.stringify(
      {
        error: "unknown_peer",
        requestedPeer: raw,
        selfNodeId: config.nodeId,
        availablePeers: available,
        message: `Unknown peer "${raw}". Available peers: [${available.join(", ") || "none"}]. Call mesh_peers to inspect live peers; NEVER silently reroute to a different peer.`,
      },
      null,
      2,
    ),
  };
}

export async function probeLiveMeshPeers(
  config: NodeConfig,
  checkOnline = true,
  timeoutMs = 3500,
  isTunnelOpen?: (peerNodeId: string) => boolean,
): Promise<{ selfNodeId: string; peers: LivePeerSummary[] }> {
  const peers = await Promise.all(
    config.peers.map(async (peer): Promise<LivePeerSummary> => {
      // Never auto-open an on-demand SSH tunnel just for a passive status listing.
      if (peer.sshTunnel && !(isTunnelOpen?.(peer.nodeId) ?? false)) {
        return {
          nodeId: peer.nodeId,
          alias: peer.alias,
          os: peer.os ?? "unknown",
          url: peer.url,
          online: true,
          busy: false,
          activeTasks: 0,
          maxSlots: 1,
          detail: "STANDBY (on-demand SSH)",
        };
      }
      if (!checkOnline) {
        return {
          nodeId: peer.nodeId,
          alias: peer.alias,
          os: peer.os ?? "unknown",
          url: peer.url,
          online: true,
          busy: false,
          activeTasks: 0,
          maxSlots: 1,
          detail: "not probed (check_online=false)",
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

  return {
    selfNodeId: config.nodeId,
    peers: peers.map((p) => ({
      ...p,
      alias: config.peers.find((d) => d.nodeId === p.nodeId)?.alias,
    })),
  };
}

/**
 * Creates a single unified dynamic MCP router server (`agy-mesh`) that reloads `config.json`
 * live on every tool call. Newly auto-joined machines become immediately available in existing
 * Antigravity sessions with zero restarts and constant tool count (12 tools).
 */
export function createMeshRouterMcpServer(options: MeshRouterOptions): {
  server: McpServer;
  closeAllClients: () => Promise<void>;
  tunnelManager: SshTunnelManager;
} {
  const clientPool = new Map<string, CachedPeerClient>();
  const connecting = new Map<string, Promise<Client>>();

  const dropClient = async (peerNodeId: string, expectedClient?: Client): Promise<void> => {
    const entry = clientPool.get(peerNodeId);
    if (!entry) {
      return;
    }
    if (expectedClient && entry.client !== expectedClient) {
      return;
    }
    clientPool.delete(peerNodeId);
    await entry.client.close().catch(() => undefined);
  };

  const tunnelManager =
    options.tunnelManager ??
    new SshTunnelManager({
      onDisconnect: (peerNodeId) => {
        void dropClient(peerNodeId);
      },
    });

  const closeAllClients = async (): Promise<void> => {
    tunnelManager.closeAll();
    const entries = Array.from(clientPool.values());
    clientPool.clear();
    await Promise.allSettled(entries.map((e) => e.client.close().catch(() => undefined)));
  };

  const getConnectedPeerClient = async (selfNodeId: string, peer: PeerDefinition): Promise<Client> => {
    const existing = clientPool.get(peer.nodeId);
    if (existing) {
      if (existing.url === peer.url && existing.token === peer.token) {
        return existing.client;
      }
      await dropClient(peer.nodeId, existing.client);
    }

    const inFlight = connecting.get(peer.nodeId);
    if (inFlight) {
      return inFlight;
    }

    const p = (async () => {
      const client = new Client({
        name: `agy-mesh-router-${selfNodeId}`,
        version: APP_VERSION,
      });
      const transport = new StreamableHTTPClientTransport(new URL(peer.url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${peer.token}`,
          },
        },
      });
      await client.connect(transport);
      clientPool.set(peer.nodeId, { url: peer.url, token: peer.token, client });
      return client;
    })().finally(() => {
      connecting.delete(peer.nodeId);
    });

    connecting.set(peer.nodeId, p);
    return p;
  };

  const callPeerTool = async (
    requestedPeer: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<{
    isError?: boolean;
    content: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    >;
  }> => {
    const config = loadNodeConfig(options.configFile);
    const resolved = resolvePeerStrict(config, requestedPeer);
    if (!resolved.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: resolved.errorText }],
      };
    }

    const peer = resolved.peer;
    const reqTimeoutMs = LIMITS.PEER_MCP_TIMEOUT_SECONDS * 1000;

    if (peer.sshTunnel) {
      await tunnelManager.ensureConnected(peer.nodeId, peer.sshTunnel, {
        bindHost: config.bindHost,
        port: config.port,
      });
    }

    const invokeOnce = async () => {
      const client = await getConnectedPeerClient(config.nodeId, peer);
      try {
        const res = await client.callTool(
          {
            name: toolName,
            arguments: toolArgs,
          },
          undefined,
          { timeout: reqTimeoutMs },
        );
        return res as {
          isError?: boolean;
          content: Array<
            | { type: "text"; text: string }
            | { type: "image"; data: string; mimeType: string }
          >;
        };
      } catch (err) {
        await dropClient(peer.nodeId, client);
        throw err;
      }
    };

    const updateTunnelLifecycle = (
      res: {
        isError?: boolean;
        content: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        >;
      },
    ): void => {
      if (!peer.sshTunnel) {
        return;
      }
      const firstText = res.content?.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
      let parsed: Record<string, unknown> | undefined;
      if (firstText) {
        try {
          const obj = JSON.parse(firstText) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          // non-JSON tool response
        }
      }

      if (toolName === "task_submit") {
        const taskId = typeof parsed?.taskId === "string" ? parsed.taskId : undefined;
        const status = typeof parsed?.status === "string" ? parsed.status : undefined;
        if (taskId && !parsed?.error) {
          if (status && TERMINAL_TASK_STATUSES.has(status)) {
            tunnelManager.markTaskDone(peer.nodeId, taskId);
          } else {
            tunnelManager.markTaskActive(peer.nodeId, taskId);
          }
        } else {
          tunnelManager.scheduleIdleCloseIfNoTasks(peer.nodeId);
        }
        return;
      }

      if (toolName === "task_get" || toolName === "task_cancel") {
        const status = typeof parsed?.status === "string" ? parsed.status : undefined;
        const taskId =
          typeof toolArgs.task_id === "string"
            ? toolArgs.task_id
            : typeof parsed?.taskId === "string"
              ? parsed.taskId
              : "";
        if (status && TERMINAL_TASK_STATUSES.has(status)) {
          tunnelManager.markTaskDone(peer.nodeId, taskId);
        } else if (parsed?.error) {
          tunnelManager.scheduleIdleCloseIfNoTasks(peer.nodeId);
        }
        return;
      }

      tunnelManager.scheduleIdleCloseIfNoTasks(peer.nodeId);
    };

    try {
      const res = await invokeOnce();
      updateTunnelLifecycle(res);
      return res;
    } catch (err) {
      if (IDEMPOTENT_READ_TOOLS.has(toolName)) {
        try {
          const retryRes = await invokeOnce();
          updateTunnelLifecycle(retryRes);
          return retryRes;
        } catch (retryErr) {
          if (peer.sshTunnel) {
            tunnelManager.scheduleIdleCloseIfNoTasks(peer.nodeId);
          }
          throw retryErr;
        }
      }
      if (peer.sshTunnel) {
        tunnelManager.scheduleIdleCloseIfNoTasks(peer.nodeId);
      }
      throw err;
    }
  };

  const server = new McpServer({
    name: "agy-mesh-router",
    version: APP_VERSION,
  });

  const peerField = z
    .string()
    .min(1)
    .max(64)
    .describe(
      "Exact target peer nodeId (e.g. from mesh_peers). Never substitute a different peer if the requested one is unavailable.",
    );

  // 0. mesh_peers (live dynamic discovery from disk config.json, zero window restarts!)
  server.registerTool(
    "mesh_peers",
    {
      description:
        "List all currently paired agy-mesh peers live from disk config.json along with real-time online/OS/busy status. Always call this first when selecting or validating a target peer.",
      inputSchema: {
        check_online: z.boolean().default(true),
      },
    },
    async (args) => {
      const config = loadNodeConfig(options.configFile);
      const result = await probeLiveMeshPeers(config, args.check_online, 3500, (id) =>
        tunnelManager.isOpen(id),
      );
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  // 1. node_info
  server.registerTool(
    "node_info",
    {
      description: "Inspect a specific remote peer's capabilities, workspaces, and busy state.",
      inputSchema: {
        peer: peerField,
      },
    },
    async (args) => callPeerTool(args.peer, "node_info", {}),
  );

  // 2. task_submit
  server.registerTool(
    "task_submit",
    {
      description:
        "Delegate a task to a specific peer's official agy ACP. Pass peer=<exact nodeId>. Omit workspace_id to use the peer's default workspace; pass caller_workspace_id (e.g. current local project directory path) with grant_host_ops so the peer can directly read/edit/test your local project.",
      inputSchema: {
        peer: peerField,
        request_id: z.string().min(1).max(128).optional(),
        task: z.string().min(1).max(120_000),
        workspace_id: z.string().min(1).max(512).optional(),
        mode: z.enum(["default", "accept-edits", "plan"]).default("accept-edits"),
        context: z.string().max(512_000).optional(),
        timeout_seconds: z
          .number()
          .int()
          .min(10)
          .max(7200)
          .optional()
          .describe(
            "Optional total task timeout in seconds (defaults to 3600s on the peer). Usually omit this parameter; avoid setting short values like 180s for multi-step or real-machine tasks.",
          ),
        grant_host_ops: z.enum(["none", "readonly", "verify", "readwrite"]).default("none"),
        caller_workspace_id: z.string().max(512).optional(),
        attachments: z
          .array(
            z.object({
              path: z.string().min(1),
              mime_type: z.string().optional(),
            }),
          )
          .max(10)
          .optional(),
      },
    },
    async (args) => {
      const config = loadNodeConfig(options.configFile);
      const requestedTimeoutSec = args.timeout_seconds ?? config.defaultTaskTimeoutSeconds ?? 3600;
      const chain = buildOutboundCallChain({
        selfNodeId: config.nodeId,
        defaultTimeoutSeconds: requestedTimeoutSec,
      });
      const encodedAttachments = args.attachments
        ? loadLocalAttachments(args.attachments)
        : undefined;

      return callPeerTool(args.peer, "task_submit", {
        request_id: args.request_id || `req_${crypto.randomBytes(6).toString("hex")}`,
        task: args.task,
        workspace_id: args.workspace_id,
        mode: args.mode,
        context: args.context,
        timeout_seconds: args.timeout_seconds,
        grant_host_ops: args.grant_host_ops,
        caller_workspace_id: args.caller_workspace_id,
        attachments: encodedAttachments,
        call_chain: chain,
      });
    },
  );

  // 3. task_get
  server.registerTool(
    "task_get",
    {
      description: "Poll task status on a specific peer (supports 45-110s long-polling).",
      inputSchema: {
        peer: peerField,
        task_id: z.string().min(1),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(LIMITS.TASK_GET_MAX_WAIT_SECONDS)
          .default(LIMITS.TASK_GET_DEFAULT_WAIT_SECONDS),
      },
    },
    async (args) =>
      callPeerTool(args.peer, "task_get", {
        task_id: args.task_id,
        wait_seconds: args.wait_seconds,
      }),
  );

  // 4. task_cancel
  server.registerTool(
    "task_cancel",
    {
      description: "Cancel a running task on a specific peer.",
      inputSchema: {
        peer: peerField,
        task_id: z.string().min(1),
      },
    },
    async (args) => callPeerTool(args.peer, "task_cancel", { task_id: args.task_id }),
  );

  // 5. artifact_get
  server.registerTool(
    "artifact_get",
    {
      description: "Read a registered artifact chunk from a specific peer.",
      inputSchema: {
        peer: peerField,
        artifact_id: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        max_bytes: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.ARTIFACT_CHUNK_BYTES)
          .default(LIMITS.ARTIFACT_CHUNK_BYTES),
      },
    },
    async (args) =>
      callPeerTool(args.peer, "artifact_get", {
        artifact_id: args.artifact_id,
        offset: args.offset,
        max_bytes: args.max_bytes,
      }),
  );

  // 6-11. Host ops tools
  server.registerTool(
    "host_list",
    {
      description: "List or search files inside a workspace on a specific peer.",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().min(1),
        relative_path: z.string().default("."),
        query: z.string().optional(),
        max_depth: z.number().int().min(0).max(10).default(4),
        max_entries: z.number().int().min(1).max(1000).default(300),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_list", rest);
    },
  );

  server.registerTool(
    "host_read",
    {
      description:
        "Read a text file (capped at 400 lines / 64 KiB by default; use start_line/end_line or host_grep for large files) on a specific peer.",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().min(1),
        relative_path: z.string().min(1),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_read", rest);
    },
  );

  server.registerTool(
    "host_grep",
    {
      description:
        "Search regex (default; invalid regex falls back to literal) or literal text across files directly on a specific peer.",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().min(1),
        pattern: z.string().min(1).max(500),
        relative_path: z.string().default("."),
        regex: z.boolean().default(true),
        case_sensitive: z.boolean().default(false),
        file_pattern: z.string().max(120).optional(),
        context_lines: z.number().int().min(0).max(5).default(0),
        max_matches: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.HOST_GREP_MAX_MATCHES)
          .default(LIMITS.HOST_GREP_DEFAULT_MAX_MATCHES),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_grep", rest);
    },
  );

  server.registerTool(
    "host_edit",
    {
      description: "Edit or write a file inside a readwrite workspace on a specific peer.",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().min(1),
        relative_path: z.string().min(1),
        mode: z.enum(["replace", "write"]),
        target: z.string().optional(),
        replacement: z.string().optional(),
        content: z.string().optional(),
        replace_all: z.boolean().optional(),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_edit", rest);
    },
  );

  server.registerTool(
    "host_run_command",
    {
      description:
        "Run a command inside a verify/readwrite workspace on a specific peer (truncated head/tail + fullLogPath).",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().min(1),
        command: z.string().min(1).max(4000),
        relative_cwd: z.string().default("."),
        timeout_seconds: z.number().int().min(1).max(1800).default(120),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_run_command", rest);
    },
  );

  server.registerTool(
    "host_screenshot",
    {
      description: "Capture a lightweight compressed desktop/region screenshot on a specific peer.",
      inputSchema: {
        peer: peerField,
        workspace_id: z.string().optional(),
        max_width: z.number().int().min(160).max(3840).optional(),
        quality: z.number().int().min(30).max(100).optional(),
        full_res: z.boolean().optional(),
        region: z
          .object({
            x: z.number().int().min(0),
            y: z.number().int().min(0),
            width: z.number().int().min(10),
            height: z.number().int().min(10),
          })
          .optional(),
      },
    },
    async (args) => {
      const { peer, ...rest } = args;
      return callPeerTool(peer, "host_screenshot", rest);
    },
  );

  return { server, closeAllClients, tunnelManager };
}

export async function startMeshRouterStdioProxy(options: MeshRouterOptions): Promise<void> {
  const { server, closeAllClients } = createMeshRouterMcpServer(options);
  const cleanup = () => {
    void closeAllClients();
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
}
