import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig } from "../config/store.js";
import type { AuditEntry, NodeConfig } from "../types.js";

export interface NodeStatusSnapshot {
  nodeId: string;
  self: boolean;
  os: string;
  endpoint: string;
  online: boolean;
  activeTasks: number;
  maxSlots: number;
  uptimeSeconds?: number;
  currentTaskSummary?: string;
  audits: AuditEntry[];
  error?: string;
}

async function fetchStatus(
  url: string,
  token: string | undefined,
  timeoutMs = 2000,
): Promise<{
  ok: boolean;
  data?: {
    nodeId?: string;
    os?: string;
    activeTasks?: number;
    maxSlots?: number;
    uptimeSeconds?: number;
    tasks?: Array<{ taskId: string; status: string; summary: string; callerNodeId: string }>;
    audits?: AuditEntry[];
  };
  error?: string;
}> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      nodeId?: string;
      os?: string;
      activeTasks?: number;
      maxSlots?: number;
      uptimeSeconds?: number;
      tasks?: Array<{ taskId: string; status: string; summary: string; callerNodeId: string }>;
      audits?: AuditEntry[];
    };
    return { ok: true, data };
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : "";
    return {
      ok: false,
      error: name === "AbortError" ? "timeout" : "offline",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function collectMeshStatus(configDir?: string): Promise<NodeStatusSnapshot[]> {
  const paths = getAgyMeshPaths({ configDir });
  const config: NodeConfig = loadNodeConfig(paths.configFile);

  const snapshots: NodeStatusSnapshot[] = [];

  // 1. Self node via localhost UI API (no token needed on loopback) or /health fallback
  const isLoopback = config.bindHost === "127.0.0.1" || config.bindHost === "localhost";
  const uiPort = isLoopback ? config.port : (config.uiPort ?? config.port + 1);
  const localUiRes = await fetchStatus(`http://127.0.0.1:${uiPort}/api/mesh-status`, undefined, 1200);
  if (localUiRes.ok && localUiRes.data) {
    const localBody = localUiRes.data as unknown as {
      nodes?: Array<{ self?: boolean; activeTasks?: number; maxSlots?: number; os?: string }>;
      tasks?: Array<{ taskId: string; status: string; summary: string; callerNodeId: string }>;
      audits?: AuditEntry[];
    };
    const selfInfo = localBody.nodes?.find((n) => n.self);
    const activeTask = localBody.tasks?.find((t) => ["accepted", "running", "cancelling"].includes(t.status));
    snapshots.push({
      nodeId: config.nodeId,
      self: true,
      os: selfInfo?.os ?? process.platform,
      endpoint: `${config.bindHost}:${config.port}`,
      online: true,
      activeTasks: selfInfo?.activeTasks ?? 0,
      maxSlots: selfInfo?.maxSlots ?? config.maxTaskSlots,
      currentTaskSummary: activeTask ? `#${activeTask.taskId} (${activeTask.callerNodeId})` : undefined,
      audits: localBody.audits ?? [],
    });
  } else {
    // Fallback to public /health on bindHost
    const healthRes = await fetchStatus(`http://${config.bindHost}:${config.port}/health`, undefined, 1200);
    snapshots.push({
      nodeId: config.nodeId,
      self: true,
      os: healthRes.data?.os ?? process.platform,
      endpoint: `${config.bindHost}:${config.port}`,
      online: healthRes.ok,
      activeTasks: 0,
      maxSlots: config.maxTaskSlots,
      audits: [],
      error: healthRes.ok ? undefined : healthRes.error,
    });
  }

  // 2. Paired peers via authenticated /status
  const peerSnaps = await Promise.all(
    config.peers.map(async (peer): Promise<NodeStatusSnapshot> => {
      const statusUrl = peer.url.replace(/\/mcp\/?$/, "/status");
      const res = await fetchStatus(statusUrl, peer.token, 2000);
      if (!res.ok || !res.data) {
        return {
          nodeId: peer.nodeId,
          self: false,
          os: peer.os ?? "unknown",
          endpoint: peer.url,
          online: false,
          activeTasks: 0,
          maxSlots: 1,
          audits: [],
          error: res.error,
        };
      }
      const activeTask = res.data.tasks?.find((t) => ["accepted", "running", "cancelling"].includes(t.status));
      return {
        nodeId: peer.nodeId,
        self: false,
        os: res.data.os ?? peer.os ?? "unknown",
        endpoint: peer.url,
        online: true,
        activeTasks: res.data.activeTasks ?? 0,
        maxSlots: res.data.maxSlots ?? 1,
        uptimeSeconds: res.data.uptimeSeconds,
        currentTaskSummary: activeTask
          ? `#${activeTask.taskId} [${activeTask.status}] ${activeTask.summary.slice(0, 40)}`
          : undefined,
        audits: res.data.audits ?? [],
      };
    }),
  );

  snapshots.push(...peerSnaps);
  return snapshots;
}

export function formatStatusTable(snapshots: NodeStatusSnapshot[]): string {
  const header = `${"NODE".padEnd(16)} ${"OS".padEnd(9)} ${"STATE".padEnd(8)} ${"SLOT".padEnd(11)} ${"DETAIL"}`;
  const lines = [header, "-".repeat(78)];

  for (const s of snapshots) {
    const name = s.self ? `${s.nodeId}*` : s.nodeId;
    const state = s.online ? "UP" : "DOWN";
    const slot = s.online
      ? s.activeTasks > 0
        ? `BUSY ${s.activeTasks}/${s.maxSlots}`
        : `IDLE 0/${s.maxSlots}`
      : "-";
    const detail = !s.online
      ? s.error ?? "offline"
      : s.currentTaskSummary ?? (s.uptimeSeconds !== undefined ? `uptime ${s.uptimeSeconds}s` : s.endpoint);
    lines.push(
      `${name.slice(0, 15).padEnd(16)} ${s.os.slice(0, 8).padEnd(9)} ${state.padEnd(8)} ${slot.padEnd(11)} ${detail}`,
    );
  }
  return lines.join("\n");
}

/**
 * Real-time terminal TUI dashboard (`agy-mesh top`). Works over Windows Terminal and Ubuntu SSH.
 */
export async function runTopTui(options?: { configDir?: string; intervalMs?: number }): Promise<void> {
  const intervalMs = options?.intervalMs ?? 2000;
  let running = true;

  const render = async (): Promise<void> => {
    const snapshots = await collectMeshStatus(options?.configDir);
    const allAudits: Array<AuditEntry & { hostNode: string }> = [];
    for (const s of snapshots) {
      for (const a of s.audits.slice(0, 8)) {
        allAudits.push({ ...a, hostNode: s.nodeId });
      }
    }
    allAudits.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    process.stdout.write("\x1b[2J\x1b[H");
    console.log(
      `agy-mesh top  |  ${new Date().toLocaleTimeString()}  |  Press [r] refresh, [q] / Ctrl+C quit`,
    );
    console.log("");
    console.log(formatStatusTable(snapshots));
    console.log("");
    console.log("Recent Operations Audit Stream:");
    console.log("-".repeat(78));
    if (allAudits.length === 0) {
      console.log("  (no recent host_ops audit events)");
    } else {
      for (const a of allAudits.slice(0, 12)) {
        const time = a.timestamp.slice(11, 19);
        const target = a.commandSummary || a.targetPath || a.workspaceId || "-";
        console.log(
          `  ${time} [${a.callerNodeId} -> ${a.hostNode}] ${a.tool.padEnd(16)} ${a.status.padEnd(6)} ${a.durationMs}ms  ${target.slice(0, 36)}`,
        );
      }
    }
  };

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key: string) => {
      if (key === "q" || key === "Q" || key === "\u0003") {
        running = false;
        if (process.stdin.isTTY) {
          process.stdin.setRawMode(false);
        }
        process.stdin.pause();
      } else if (key === "r" || key === "R") {
        void render();
      }
    });
  }

  process.on("SIGINT", () => {
    running = false;
  });

  while (running) {
    await render();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
