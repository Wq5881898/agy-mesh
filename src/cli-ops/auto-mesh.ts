import path from "node:path";
import { generateNodeToken, hashNodeToken, saveNodeConfig } from "../config/store.js";
import { detectNodeOs, type NodeConfig, type NodeOs } from "../types.js";
import { discoverTailscaleMeshNodes, type DiscoveredNode } from "./discover.js";
import {
  syncPeerSkillsInAgyConfig,
  upsertUnifiedRouterInAgyMcpConfig,
} from "./mcp-config.js";

export interface AutoJoinOutcome {
  peerNodeId: string;
  targetUrl: string;
  status: "paired" | "already_paired" | "skipped" | "failed";
  detail?: string;
}

export interface AutoMeshOptions {
  selfConfig: NodeConfig;
  getSelfAddress: () => { host: string; port: number };
  configFile?: string;
  updateAgyMcpConfig?: boolean;
  mcpConfigPath?: string;
  cliScriptPath: string;
  /** Default 30_000 ms. */
  intervalMs?: number;
  /** Grace period (ms) for lexicographically larger nodeId to let smaller nodeId initiate first. Default 15_000 ms. */
  tieBreakerGraceMs?: number;
  /** Test hook: inject custom node discovery instead of calling local `tailscale status --json`. */
  discoverFn?: (port: number) => Promise<DiscoveredNode[]>;
  onLog?: (msg: string) => void;
}

async function isExistingPeerCredentialValid(peerUrl: string, token: string): Promise<"ok" | "unauthorized" | "unreachable"> {
  const statusUrl = peerUrl.replace(/\/mcp\/?$/, "/status");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(statusUrl, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    if (res.ok) {
      return "ok";
    }
    if (res.status === 401 || res.status === 403) {
      return "unauthorized";
    }
    return "unreachable";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

export async function requestAutoJoinPeer(params: {
  selfConfig: NodeConfig;
  selfAddress: { host: string; port: number };
  targetIp: string;
  targetPort: number;
  configFile?: string;
  updateAgyMcpConfig?: boolean;
  mcpConfigPath?: string;
  cliScriptPath: string;
}): Promise<AutoJoinOutcome> {
  const targetMcpUrl = `http://${params.targetIp}:${params.targetPort}/mcp`;
  const autoJoinUrl = `http://${params.targetIp}:${params.targetPort}/pair/auto-join`;
  const tokenForAcceptor = generateNodeToken();

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(autoJoinUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        peerNodeId: params.selfConfig.nodeId,
        peerUrl: `http://${params.selfAddress.host}:${params.selfAddress.port}/mcp`,
        peerOs: detectNodeOs(),
        peerCapabilities: params.selfConfig.capabilities,
        tokenForAcceptor,
      }),
      signal: ctrl.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      alreadyPaired?: boolean;
      nodeId?: string;
      os?: NodeOs;
      capabilities?: string[];
      tokenForPeer?: string;
      error?: string;
      message?: string;
    };

    if (!res.ok) {
      return {
        peerNodeId: data.nodeId ?? params.targetIp,
        targetUrl: targetMcpUrl,
        status: "failed",
        detail: data.message || data.error || `HTTP ${res.status}`,
      };
    }

    const remoteNodeId = data.nodeId || params.targetIp;
    if (data.alreadyPaired) {
      return {
        peerNodeId: remoteNodeId,
        targetUrl: targetMcpUrl,
        status: "already_paired",
        detail: "Existing healthy bidirectional pairing preserved.",
      };
    }

    if (!data.nodeId || !data.tokenForPeer) {
      return {
        peerNodeId: remoteNodeId,
        targetUrl: targetMcpUrl,
        status: "failed",
        detail: "Incomplete auto-join response from peer.",
      };
    }

    const nowIso = new Date().toISOString();
    const keptAlias = params.selfConfig.peers.find((p) => p.nodeId === data.nodeId)?.alias;
    params.selfConfig.peers = params.selfConfig.peers.filter((p) => p.nodeId !== data.nodeId);
    params.selfConfig.peers.push({
      nodeId: data.nodeId,
      alias: keptAlias,
      url: targetMcpUrl,
      token: data.tokenForPeer,
      os: data.os,
      capabilities: data.capabilities,
      addedAt: nowIso,
    });

    params.selfConfig.inboundClients = params.selfConfig.inboundClients.filter(
      (c) => c.callerNodeId !== data.nodeId,
    );
    params.selfConfig.inboundClients.push({
      callerNodeId: data.nodeId,
      tokenHash: hashNodeToken(tokenForAcceptor),
      issuedAt: nowIso,
    });

    if (params.configFile) {
      saveNodeConfig(params.configFile, params.selfConfig);
    }
    if (params.updateAgyMcpConfig && params.mcpConfigPath) {
      upsertUnifiedRouterInAgyMcpConfig({
        mcpConfigPath: params.mcpConfigPath,
        cliScriptPath: params.cliScriptPath,
        removeLegacyPeerEntries: false,
      });
      syncPeerSkillsInAgyConfig({
        skillsDir: path.join(path.dirname(params.mcpConfigPath), "skills"),
        peers: params.selfConfig.peers,
      });
    }

    return {
      peerNodeId: data.nodeId,
      targetUrl: targetMcpUrl,
      status: "paired",
    };
  } catch (err: unknown) {
    return {
      peerNodeId: params.targetIp,
      targetUrl: targetMcpUrl,
      status: "failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Periodically scans Tailscale peers owned by the same account and automatically establishes
 * decentralized N-way bidirectional pairings with any node advertising `autoJoin: true`.
 */
export class AutoMeshReconciler {
  private readonly options: AutoMeshOptions;
  private readonly inFlightPeers = new Set<string>();
  private readonly firstSeenUnpairedMs = new Map<string, number>();
  private initialTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;

  constructor(options: AutoMeshOptions) {
    this.options = options;
  }

  start(): void {
    if (this.stopped || this.intervalTimer || this.initialTimer) {
      return;
    }
    const intervalMs = this.options.intervalMs ?? 30_000;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.reconcileOnce({ immediate: false });
    }, 1500);
    this.initialTimer.unref?.();

    this.intervalTimer = setInterval(() => {
      void this.reconcileOnce({ immediate: false });
    }, intervalMs);
    this.intervalTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  async reconcileOnce(opts?: { immediate?: boolean }): Promise<AutoJoinOutcome[]> {
    if (this.stopped || this.running || !this.options.selfConfig.autoJoin) {
      return [];
    }
    this.running = true;
    const outcomes: AutoJoinOutcome[] = [];
    try {
      const selfAddr = this.options.getSelfAddress();
      const discover = this.options.discoverFn ?? discoverTailscaleMeshNodes;
      const discovered = await discover(selfAddr.port);
      const graceMs = this.options.tieBreakerGraceMs ?? 15_000;
      const nowMs = Date.now();

      for (const candidate of discovered) {
        if (this.stopped) {
          break;
        }
        if (
          candidate.self ||
          !candidate.online ||
          !candidate.sameOwner ||
          candidate.shareeNode ||
          !candidate.meshDetected ||
          !candidate.autoJoin ||
          !candidate.meshNodeId ||
          candidate.meshNodeId === this.options.selfConfig.nodeId
        ) {
          continue;
        }

        const remoteId = candidate.meshNodeId;
        if (this.inFlightPeers.has(remoteId)) {
          continue;
        }

        const existingPeer = this.options.selfConfig.peers.find((p) => p.nodeId === remoteId);
        if (existingPeer) {
          // Verify existing token still works; only re-pair if peer reinstalled and returns 401
          const health = await isExistingPeerCredentialValid(existingPeer.url, existingPeer.token);
          if (health === "ok") {
            this.firstSeenUnpairedMs.delete(remoteId);
            continue;
          }
          if (health === "unreachable") {
            continue;
          }
          // health === "unauthorized" -> peer rotated/reinstalled; fall through to re-pair
        }

        // Tie-breaker: lexicographically smaller nodeId initiates immediately; larger nodeId waits
        // one grace period unless `immediate: true` was explicitly requested (e.g. `agy-mesh up`).
        if (!opts?.immediate && this.options.selfConfig.nodeId > remoteId) {
          const seenAt = this.firstSeenUnpairedMs.get(remoteId);
          if (seenAt === undefined) {
            this.firstSeenUnpairedMs.set(remoteId, nowMs);
            outcomes.push({
              peerNodeId: remoteId,
              targetUrl: `http://${candidate.ipv4}:${candidate.port}/mcp`,
              status: "skipped",
              detail: "Deferring briefly to lexicographically smaller peer to avoid dual-init race.",
            });
            continue;
          }
          if (nowMs - seenAt < graceMs) {
            continue;
          }
        }

        this.inFlightPeers.add(remoteId);
        try {
          const out = await requestAutoJoinPeer({
            selfConfig: this.options.selfConfig,
            selfAddress: selfAddr,
            targetIp: candidate.ipv4,
            targetPort: candidate.port,
            configFile: this.options.configFile,
            updateAgyMcpConfig: this.options.updateAgyMcpConfig,
            mcpConfigPath: this.options.mcpConfigPath,
            cliScriptPath: this.options.cliScriptPath,
          });
          if (out.status === "paired" || out.status === "already_paired") {
            this.firstSeenUnpairedMs.delete(remoteId);
          }
          if (out.status === "paired") {
            this.options.onLog?.(
              `[agy-mesh] Auto-joined peer "${out.peerNodeId}" (${out.targetUrl})`,
            );
          }
          outcomes.push(out);
        } finally {
          this.inFlightPeers.delete(remoteId);
        }
      }
    } catch (err: unknown) {
      this.options.onLog?.(
        `[agy-mesh] Auto-mesh scan warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.running = false;
    }
    return outcomes;
  }
}
