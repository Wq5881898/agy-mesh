import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { detectTerminalQuotaError } from "../acp-runner/index.js";
import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig } from "../config/store.js";
import { resolvePeerStrict } from "../peer-client/router.js";
import { SshTunnelManager } from "../peer-client/ssh-tunnel.js";
import { LIMITS } from "../types.js";

const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "needs_approval",
  "unknown",
]);

export interface WatchTaskOptions {
  peerNodeId: string;
  taskId: string;
  /** Long-poll wait per request in seconds (default 300 = 5 minutes; returns within <1s on state change). */
  waitSeconds?: number;
  /** Overall watcher safety cap in seconds (default 7500 = 2h05m). */
  maxWatchSeconds?: number;
  configFile?: string;
}

export interface WatchTaskResult {
  peerNodeId: string;
  taskId: string;
  status: string;
  errorCategory?: string;
  quotaExhausted: boolean;
  summary: string;
  toolEventsCount: number;
  exitCode: number;
  formattedMessage: string;
}

async function isLocalPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(400);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function truncatePreview(text: string, maxChars = 600): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}... [truncated; call agy-mesh/task_get for full output]`;
}

/**
 * Passive event-driven long-poll watcher for long-running remote tasks.
 *
 * - Default wait window: 300s (5 minutes) per long-poll HTTP request (zero LLM tokens, negligible load).
 * - Because remote `MeshServer` resolves `task_get` immediately when a task finishes or hits
 *   `quota_exhausted`, this command exits within <1s of terminal transition — waking up official
 *   `agy`'s background task notification immediately instead of sleeping blindly on a long timer.
 * - Never performs any active quota probing.
 */
export async function watchRemoteTask(options: WatchTaskOptions): Promise<WatchTaskResult> {
  const configFile = options.configFile ?? getAgyMeshPaths().configFile;
  const config = loadNodeConfig(configFile);
  const resolved = resolvePeerStrict(config, options.peerNodeId);
  if (!resolved.ok) {
    throw new Error(resolved.errorText);
  }
  const peer = resolved.peer;
  const waitSeconds = Math.max(
    1,
    Math.min(LIMITS.TASK_GET_MAX_WAIT_SECONDS, options.waitSeconds ?? LIMITS.TASK_GET_MAX_WAIT_SECONDS),
  );
  const maxWatchMs = (options.maxWatchSeconds ?? 7500) * 1000;
  const deadlineMs = Date.now() + maxWatchMs;
  const perCallTimeoutMs = (waitSeconds + 30) * 1000;

  let ownTunnel: SshTunnelManager | null = null;
  if (peer.sshTunnel) {
    const alreadyOpen = await isLocalPortOpen(peer.sshTunnel.localPort);
    if (!alreadyOpen) {
      ownTunnel = new SshTunnelManager();
      await ownTunnel.ensureConnected(peer.nodeId, peer.sshTunnel, {
        bindHost: config.bindHost,
        port: config.port,
      });
    }
  }

  let client: Client | null = null;
  const connectClient = async (): Promise<Client> => {
    if (client) {
      return client;
    }
    const next = new Client({ name: `agy-mesh-watch-${config.nodeId}`, version: "0.2.0" });
    const transport = new StreamableHTTPClientTransport(new URL(peer.url), {
      requestInit: {
        headers: { Authorization: `Bearer ${peer.token}` },
      },
    });
    await next.connect(transport);
    client = next;
    return next;
  };

  const dropClient = async (): Promise<void> => {
    if (!client) {
      return;
    }
    const old = client;
    client = null;
    await old.close().catch(() => undefined);
  };

  let consecutiveErrors = 0;

  try {
    while (Date.now() < deadlineMs) {
      try {
        const c = await connectClient();
        const remainingSec = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
        const callWaitSec = Math.min(waitSeconds, remainingSec);
        const res = await c.callTool(
          {
            name: "task_get",
            arguments: { task_id: options.taskId, wait_seconds: callWaitSec },
          },
          undefined,
          { timeout: perCallTimeoutMs },
        );
        consecutiveErrors = 0;

        const contentArr = Array.isArray(res.content) ? res.content : [];
        const firstText = contentArr.find(
          (item): item is { type: "text"; text: string } =>
            Boolean(item && typeof item === "object" && (item as { type?: unknown }).type === "text"),
        )?.text;

        const parsed = firstText ? (JSON.parse(firstText) as Record<string, unknown>) : {};
        if (parsed.error === "not_found") {
          const msg = `[ALERT: NOT_FOUND] Peer "${peer.nodeId}" has no task "${options.taskId}".`;
          return {
            peerNodeId: peer.nodeId,
            taskId: options.taskId,
            status: "unknown",
            errorCategory: "unknown_error",
            quotaExhausted: false,
            summary: String(parsed.message ?? "Task not found."),
            toolEventsCount: 0,
            exitCode: 2,
            formattedMessage: msg,
          };
        }

        const rawStatus = typeof parsed.status === "string" ? parsed.status : "running";
        const summary = typeof parsed.summary === "string" ? parsed.summary : "";
        const toolEventsCount = Array.isArray(parsed.toolEvents) ? parsed.toolEvents.length : 0;
        let errorCategory =
          typeof parsed.errorCategory === "string" ? parsed.errorCategory : undefined;

        if (!TERMINAL_STATUSES.has(rawStatus)) {
          continue;
        }

        // Defense-in-depth passive quota check even if remote node runs an older build
        const quotaDetected =
          errorCategory === "quota_exhausted" || detectTerminalQuotaError(summary).isQuotaError;
        const effectiveStatus = quotaDetected ? "failed" : rawStatus;
        if (quotaDetected) {
          errorCategory = "quota_exhausted";
        }

        let formattedMessage: string;
        let exitCode = 0;
        if (quotaDetected) {
          exitCode = 2;
          formattedMessage = [
            `[ALERT: QUOTA_EXHAUSTED] Peer "${peer.nodeId}" stopped task ${options.taskId} due to model quota exhaustion.`,
            `Tool calls completed: ${toolEventsCount}`,
            `Summary: ${truncatePreview(summary)}`,
            `Next step: Call agy-mesh/task_get(peer="${peer.nodeId}", task_id="${options.taskId}", wait_seconds=0) to finalize (and auto-unplug any JIT SSH tunnel), then alert the user. NEVER silently reroute to another peer.`,
          ].join("\n");
        } else if (effectiveStatus !== "completed") {
          exitCode = 2;
          formattedMessage = [
            `[ALERT: TASK_${effectiveStatus.toUpperCase()}] Peer "${peer.nodeId}" task ${options.taskId} ended with status=${effectiveStatus}${errorCategory ? ` (${errorCategory})` : ""}.`,
            `Tool calls completed: ${toolEventsCount}`,
            `Summary: ${truncatePreview(summary)}`,
            `Next step: Call agy-mesh/task_get(peer="${peer.nodeId}", task_id="${options.taskId}", wait_seconds=0) to inspect full details and finalize.`,
          ].join("\n");
        } else {
          exitCode = 0;
          formattedMessage = [
            `[DONE: COMPLETED] Peer "${peer.nodeId}" task ${options.taskId} completed (${toolEventsCount} tool calls).`,
            `Summary: ${truncatePreview(summary)}`,
            `Next step: Call agy-mesh/task_get(peer="${peer.nodeId}", task_id="${options.taskId}", wait_seconds=0) to retrieve the full report (and auto-unplug any JIT SSH tunnel).`,
          ].join("\n");
        }

        return {
          peerNodeId: peer.nodeId,
          taskId: options.taskId,
          status: effectiveStatus,
          errorCategory,
          quotaExhausted: quotaDetected,
          summary,
          toolEventsCount,
          exitCode,
          formattedMessage,
        };
      } catch (err: unknown) {
        await dropClient();
        consecutiveErrors += 1;
        if (consecutiveErrors >= 3) {
          const errMsg = err instanceof Error ? err.message : String(err);
          return {
            peerNodeId: peer.nodeId,
            taskId: options.taskId,
            status: "unknown",
            errorCategory: "network_error",
            quotaExhausted: false,
            summary: errMsg,
            toolEventsCount: 0,
            exitCode: 2,
            formattedMessage: `[ALERT: WATCH_DISCONNECTED] Lost connection watching "${peer.nodeId}" task ${options.taskId}: ${errMsg}`,
          };
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    }

    return {
      peerNodeId: peer.nodeId,
      taskId: options.taskId,
      status: "timed_out",
      errorCategory: "timeout",
      quotaExhausted: false,
      summary: "Watcher reached maxWatchSeconds limit.",
      toolEventsCount: 0,
      exitCode: 2,
      formattedMessage: `[ALERT: WATCH_TIMEOUT] Watcher reached maxWatchSeconds for "${peer.nodeId}" task ${options.taskId}.`,
    };
  } finally {
    await dropClient();
    ownTunnel?.closeAll();
  }
}
