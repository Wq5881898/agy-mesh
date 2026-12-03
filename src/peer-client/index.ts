import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LIMITS, type CallChainContext, type PeerDefinition } from "../types.js";

const APP_VERSION = "0.2.0";

export interface PeerCliContextArgs {
  selfNodeId: string;
  rootTaskId?: string;
  parentTaskId?: string;
  ancestors?: string[];
  deadlineEpochMs?: number;
  maxDepth?: number;
  defaultTimeoutSeconds?: number;
}

/**
 * Builds the outbound call-chain context for a peer stdio MCP client.
 * When launched directly from native `agy` (no parent args), automatically creates a new root task
 * so no custom `open` wrapper command is ever required.
 */
export function buildOutboundCallChain(args: PeerCliContextArgs, nowMs = Date.now()): CallChainContext {
  const defaultDeadline = nowMs + (args.defaultTimeoutSeconds ?? 3600) * 1000;

  if (!args.rootTaskId) {
    return {
      rootTaskId: `root_${crypto.randomBytes(6).toString("hex")}`,
      ancestors: [args.selfNodeId],
      deadlineEpochMs: args.deadlineEpochMs ?? defaultDeadline,
      maxDepth: args.maxDepth ?? 3,
    };
  }

  const baseAncestors = args.ancestors && args.ancestors.length > 0 ? args.ancestors : [];
  const ancestors =
    baseAncestors[baseAncestors.length - 1] === args.selfNodeId
      ? [...baseAncestors]
      : [...baseAncestors, args.selfNodeId];

  return {
    rootTaskId: args.rootTaskId,
    parentTaskId: args.parentTaskId,
    ancestors,
    deadlineEpochMs: Math.min(args.deadlineEpochMs ?? defaultDeadline, defaultDeadline),
    maxDepth: args.maxDepth ?? 3,
  };
}

/**
 * Serializes call-chain metadata into explicit CLI args passed via ACP `session/new` `mcpServers`,
 * avoiding reliance on environment variable inheritance through child processes.
 */
export function formatPeerChainArgs(peerNodeId: string, chain: CallChainContext, parentTaskId: string): string[] {
  return [
    "peer",
    "--peer",
    peerNodeId,
    "--root-task",
    chain.rootTaskId,
    "--parent-task",
    parentTaskId,
    "--ancestors",
    chain.ancestors.join(","),
    "--deadline",
    String(chain.deadlineEpochMs),
    "--max-depth",
    String(chain.maxDepth),
  ];
}

export function guessMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return "application/octet-stream";
  }
}

export function loadLocalAttachments(
  items: Array<{ path: string; mime_type?: string }>,
  maxTotalBytes = LIMITS.MAX_REQUEST_SOFT_BYTES,
): Array<{ name: string; mime_type: string; base64_data: string }> {
  let cumulativeBytes = 0;
  const loaded: Array<{ name: string; mime_type: string; base64_data: string }> = [];

  for (const item of items) {
    const resolved = path.resolve(item.path);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      throw new Error(`Attachment file not found: ${resolved}`);
    }
    const raw = fs.readFileSync(resolved);
    // Base64 inflates ~33%; count serialized payload impact
    const encodedSize = Math.ceil((raw.length * 4) / 3);
    cumulativeBytes += encodedSize;
    if (cumulativeBytes > maxTotalBytes) {
      throw new Error(
        `Attachments exceed soft payload budget (${cumulativeBytes} > ${maxTotalBytes} bytes).`,
      );
    }
    loaded.push({
      name: path.basename(resolved),
      mime_type: item.mime_type || guessMimeType(resolved),
      base64_data: raw.toString("base64"),
    });
  }

  return loaded;
}

export interface PeerProxyOptions {
  selfNodeId: string;
  peer: PeerDefinition;
  chainArgs: Omit<PeerCliContextArgs, "selfNodeId">;
}

/**
 * Connects a local official `agy` (over stdio MCP) to a remote peer's Streamable HTTP MCP server.
 * - stdout is strictly reserved for MCP JSON-RPC frames; diagnostics go to stderr.
 * - Automatically attaches call-chain metadata and loads local attachment paths as bytes.
 */
export async function startPeerStdioProxy(options: PeerProxyOptions): Promise<void> {
  const IDEMPOTENT_READ_TOOLS = new Set([
    "node_info",
    "task_get",
    "artifact_get",
    "host_list",
    "host_read",
    "host_grep",
  ]);

  let cachedClient: Client | null = null;
  let connectingPromise: Promise<Client> | null = null;

  const dropCachedClient = async (target?: Client | null): Promise<void> => {
    const clientToClose = target ?? cachedClient;
    if (clientToClose && clientToClose === cachedClient) {
      cachedClient = null;
    }
    if (clientToClose) {
      await clientToClose.close().catch(() => undefined);
    }
  };

  const getConnectedClient = async (): Promise<Client> => {
    if (cachedClient) {
      return cachedClient;
    }
    if (connectingPromise) {
      return connectingPromise;
    }
    connectingPromise = (async () => {
      const client = new Client({
        name: `agy-mesh-peer-${options.selfNodeId}`,
        version: APP_VERSION,
      });
      const transport = new StreamableHTTPClientTransport(new URL(options.peer.url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${options.peer.token}`,
          },
        },
      });
      await client.connect(transport);
      cachedClient = client;
      return client;
    })().finally(() => {
      connectingPromise = null;
    });
    return connectingPromise;
  };

  const callRemote = async (toolName: string, toolArgs: Record<string, unknown>) => {
    const reqTimeoutMs = LIMITS.PEER_MCP_TIMEOUT_SECONDS * 1000;
    const invokeOnce = async () => {
      const client = await getConnectedClient();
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
        await dropCachedClient(client);
        throw err;
      }
    };

    try {
      return await invokeOnce();
    } catch (err) {
      if (IDEMPOTENT_READ_TOOLS.has(toolName)) {
        return await invokeOnce();
      }
      throw err;
    }
  };

  const stdioServer = new McpServer({
    name: `agy-mesh-peer-to-${options.peer.nodeId}`,
    version: APP_VERSION,
  });

  // 1. node_info
  stdioServer.registerTool(
    "node_info",
    { description: `Inspect remote peer "${options.peer.nodeId}" capabilities, workspaces, and busy state.` },
    async () => callRemote("node_info", {}),
  );

  // 2. task_submit (accepts local file paths for attachments; injects call_chain automatically)
  stdioServer.registerTool(
    "task_submit",
    {
      description: `Delegate a task to peer "${options.peer.nodeId}" official agy ACP. Omit workspace_id to use the peer's default workspace; pass caller_workspace_id (a registered workspace ID or, when open-workspace mode is enabled, any absolute local project directory path) with grant_host_ops so the peer can directly read/edit/test your local project.`,
      inputSchema: {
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
      const requestedTimeoutSec =
        args.timeout_seconds ?? options.chainArgs.defaultTimeoutSeconds ?? 3600;
      const chain = buildOutboundCallChain({
        selfNodeId: options.selfNodeId,
        ...options.chainArgs,
        defaultTimeoutSeconds: requestedTimeoutSec,
      });
      const encodedAttachments = args.attachments
        ? loadLocalAttachments(args.attachments)
        : undefined;

      return callRemote("task_submit", {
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
  stdioServer.registerTool(
    "task_get",
    {
      description: `Poll task status on "${options.peer.nodeId}" (supports 60-120s long-polling).`,
      inputSchema: {
        task_id: z.string().min(1),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(LIMITS.TASK_GET_MAX_WAIT_SECONDS)
          .default(LIMITS.TASK_GET_DEFAULT_WAIT_SECONDS),
      },
    },
    async (args) => callRemote("task_get", args),
  );

  // 4. task_cancel
  stdioServer.registerTool(
    "task_cancel",
    {
      description: `Cancel a running task on "${options.peer.nodeId}".`,
      inputSchema: {
        task_id: z.string().min(1),
      },
    },
    async (args) => callRemote("task_cancel", args),
  );

  // 5. artifact_get
  stdioServer.registerTool(
    "artifact_get",
    {
      description: `Read a registered artifact chunk from "${options.peer.nodeId}".`,
      inputSchema: {
        artifact_id: z.string().min(1),
        offset: z.number().int().min(0).default(0),
        max_bytes: z.number().int().min(1).max(LIMITS.ARTIFACT_CHUNK_BYTES).default(LIMITS.ARTIFACT_CHUNK_BYTES),
      },
    },
    async (args) => callRemote("artifact_get", args),
  );

  // 6-10. Host operations tools on remote peer
  stdioServer.registerTool(
    "host_list",
    {
      description: `List or search files inside an allowed workspace on "${options.peer.nodeId}".`,
      inputSchema: {
        workspace_id: z.string().min(1),
        relative_path: z.string().default("."),
        query: z.string().optional(),
        max_depth: z.number().int().min(0).max(10).default(4),
        max_entries: z.number().int().min(1).max(1000).default(300),
      },
    },
    async (args) => callRemote("host_list", args),
  );

  stdioServer.registerTool(
    "host_read",
    {
      description: `Read a text file (capped at 400 lines / 64 KiB by default; use start_line/end_line or host_grep for large files) inside a workspace on "${options.peer.nodeId}".`,
      inputSchema: {
        workspace_id: z.string().min(1),
        relative_path: z.string().min(1),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      },
    },
    async (args) => callRemote("host_read", args),
  );

  stdioServer.registerTool(
    "host_grep",
    {
      description: `Search regex (default; invalid regex falls back to literal) or literal text across files directly on "${options.peer.nodeId}".`,
      inputSchema: {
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
    async (args) => callRemote("host_grep", args),
  );

  stdioServer.registerTool(
    "host_edit",
    {
      description: `Edit or write a file inside a readwrite workspace on "${options.peer.nodeId}".`,
      inputSchema: {
        workspace_id: z.string().min(1),
        relative_path: z.string().min(1),
        mode: z.enum(["replace", "write"]),
        target: z.string().optional(),
        replacement: z.string().optional(),
        content: z.string().optional(),
        replace_all: z.boolean().optional(),
      },
    },
    async (args) => callRemote("host_edit", args),
  );

  stdioServer.registerTool(
    "host_run_command",
    {
      description: `Run a command inside a verify/readwrite workspace on "${options.peer.nodeId}" (truncated head/tail + fullLogPath).`,
      inputSchema: {
        workspace_id: z.string().min(1),
        command: z.string().min(1).max(4000),
        relative_cwd: z.string().default("."),
        timeout_seconds: z.number().int().min(1).max(1800).default(120),
      },
    },
    async (args) => callRemote("host_run_command", args),
  );

  stdioServer.registerTool(
    "host_screenshot",
    {
      description: `Capture a lightweight compressed desktop/region screenshot on "${options.peer.nodeId}".`,
      inputSchema: {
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
    async (args) => callRemote("host_screenshot", args),
  );

  const stdioTransport = new StdioServerTransport();
  await stdioServer.connect(stdioTransport);
}
