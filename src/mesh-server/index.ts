import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  AcpRunner,
  buildGrantedHostOpsAllowlist,
  type ActiveAcpTaskHandle,
  type AutoApproveMcpTool,
} from "../acp-runner/index.js";
import {
  AutoMeshReconciler,
  type AutoJoinOutcome,
} from "../cli-ops/auto-mesh.js";
import {
  normalizeRemoteIpv4,
  verifyTailscaleSameOwnerPeer,
  type DiscoveredNode,
  type TailscalePeerVerificationResult,
} from "../cli-ops/discover.js";
import {
  syncPeerSkillsInAgyConfig,
  upsertPeerInAgyMcpConfig,
  upsertUnifiedRouterInAgyMcpConfig,
} from "../cli-ops/mcp-config.js";
import { getAgyMeshPaths } from "../config/paths.js";
import {
  generateNodeToken,
  hashNodeToken,
  saveNodeConfig,
  verifyNodeTokenHash,
} from "../config/store.js";
import { HostOps } from "../host-ops/index.js";
import { formatPeerChainArgs } from "../peer-client/index.js";
import {
  LIMITS,
  detectNodeOs,
  type CallChainContext,
  type InboundClientCredential,
  type NodeConfig,
  type OfficialAcpMode,
  type TaskStatus,
} from "../types.js";
import { WorkspaceGuard } from "../workspace-guard/index.js";
import { isTerminalTaskStatus, TaskStore } from "./task-store.js";
import { renderLocalUiHtml } from "./ui-html.js";

const APP_VERSION = "0.2.0";

export class MeshProtocolError extends Error {
  readonly code:
    | "UNAUTHORIZED"
    | "LOOP_DETECTED"
    | "MAX_DEPTH_EXCEEDED"
    | "DEADLINE_EXPIRED"
    | "IDEMPOTENCY_CONFLICT"
    | "PAYLOAD_TOO_LARGE"
    | "BUSY"
    | "NOT_IMPLEMENTED";

  constructor(code: MeshProtocolError["code"], message: string) {
    super(message);
    this.name = "MeshProtocolError";
    this.code = code;
  }
}

/**
 * Authenticates an HTTP `Authorization: Bearer <token>` header against registered inbound clients.
 * Returns the authenticated callerNodeId or throws UNAUTHORIZED.
 */
export function authenticateBearerHeader(
  authHeader: string | undefined,
  clients: InboundClientCredential[],
): string {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new MeshProtocolError("UNAUTHORIZED", "Missing or malformed Bearer Authorization header.");
  }
  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (rawToken.length === 0) {
    throw new MeshProtocolError("UNAUTHORIZED", "Empty Bearer token.");
  }

  for (const client of clients) {
    if (client.revoked) {
      continue;
    }
    if (verifyNodeTokenHash(rawToken, client.tokenHash)) {
      return client.callerNodeId;
    }
  }

  throw new MeshProtocolError("UNAUTHORIZED", "Invalid or revoked node access token.");
}

/**
 * Prevents task delegation cycles (e.g. A -> B -> A) while still allowing
 * B to perform reverse `host_*` operations on A as part of the same task.
 */
export class LoopGuard {
  private readonly selfNodeId: string;
  private readonly maxDepth: number;

  constructor(selfNodeId: string, maxDepth = 3) {
    this.selfNodeId = selfNodeId;
    this.maxDepth = maxDepth;
  }

  validateDelegation(
    authenticatedCallerId: string,
    chain: CallChainContext,
    nowMs = Date.now(),
  ): CallChainContext {
    if (chain.deadlineEpochMs <= nowMs) {
      throw new MeshProtocolError(
        "DEADLINE_EXPIRED",
        `Task deadline already expired (${new Date(chain.deadlineEpochMs).toISOString()}).`,
      );
    }

    const lastAncestor = chain.ancestors[chain.ancestors.length - 1];
    if (lastAncestor !== authenticatedCallerId) {
      throw new MeshProtocolError(
        "LOOP_DETECTED",
        `Caller identity mismatch: authenticated as "${authenticatedCallerId}" but chain ends with "${String(lastAncestor)}".`,
      );
    }

    if (chain.ancestors.includes(this.selfNodeId)) {
      throw new MeshProtocolError(
        "LOOP_DETECTED",
        `Delegation cycle detected: "${this.selfNodeId}" is already in ancestor chain [${chain.ancestors.join(" -> ")}].`,
      );
    }

    const effectiveMaxDepth = Math.min(this.maxDepth, chain.maxDepth);
    if (chain.ancestors.length > effectiveMaxDepth) {
      throw new MeshProtocolError(
        "MAX_DEPTH_EXCEEDED",
        `Delegation depth ${chain.ancestors.length} exceeds maximum allowed ${effectiveMaxDepth}.`,
      );
    }

    return {
      ...chain,
      ancestors: [...chain.ancestors, this.selfNodeId],
      maxDepth: effectiveMaxDepth,
    };
  }
}

export interface IdempotencyRecord {
  key: string;
  taskId: string;
  payloadHash: string;
  status: TaskStatus;
  createdAt: string;
}

export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  static hashPayload(payload: unknown): string {
    return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  }

  checkOrReserve(
    callerNodeId: string,
    requestId: string,
    payload: unknown,
    createTaskId: () => string,
  ): { record: IdempotencyRecord; deduplicated: boolean } {
    const key = `${callerNodeId}:${requestId}`;
    const payloadHash = IdempotencyStore.hashPayload(payload);
    const existing = this.records.get(key);

    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new MeshProtocolError(
          "IDEMPOTENCY_CONFLICT",
          `request_id "${requestId}" was already used by "${callerNodeId}" with different parameters.`,
        );
      }
      return { record: existing, deduplicated: true };
    }

    const record: IdempotencyRecord = {
      key,
      taskId: createTaskId(),
      payloadHash,
      status: "accepted",
      createdAt: new Date().toISOString(),
    };
    this.records.set(key, record);
    return { record, deduplicated: false };
  }

  updateStatus(callerNodeId: string, requestId: string, status: TaskStatus): void {
    const existing = this.records.get(`${callerNodeId}:${requestId}`);
    if (existing) {
      existing.status = status;
    }
  }
}

export interface PairingWindow {
  code: string;
  expiresAtMs: number;
}

export interface MeshServerOptions {
  configFile?: string;
  stateDir?: string;
  cliScriptPath?: string;
  enableUi?: boolean;
  /** When true, also registers newly PIN-paired or auto-joined peers in official agy's mcp_config.json. */
  updateAgyMcpConfigOnPair?: boolean;
  mcpConfigPath?: string;
  /** Enable background Tailscale auto-discovery & auto-join reconciler (defaults to config.autoJoin). */
  enableAutoMeshReconciler?: boolean;
  autoMeshIntervalMs?: number;
  autoMeshDiscoverFn?: (port: number) => Promise<DiscoveredNode[]>;
  /** Override Tailscale same-owner source IP verification (for deterministic local tests). */
  verifyAutoJoinSource?: (rawSourceIp: string | undefined) => Promise<TailscalePeerVerificationResult>;
  /** Optional test hook: route delegated tasks to an in-process ACP AgentApp. */
  inProcessAgentFactory?: () => acp.AgentApp;
}

export class MeshServer {
  readonly config: NodeConfig;
  readonly guard: WorkspaceGuard;
  readonly hostOps: HostOps;
  readonly taskStore: TaskStore;
  readonly acpRunner: AcpRunner;
  readonly loopGuard: LoopGuard;
  readonly idempotency = new IdempotencyStore();

  private readonly configFile?: string;
  private readonly screenshotsDir: string;
  private readonly scratchWorkspaceDir: string;
  private readonly cliScriptPath: string;
  private readonly enableUi: boolean;
  private readonly updateAgyMcpConfigOnPair: boolean;
  private readonly mcpConfigPath: string;
  private readonly inProcessAgentFactory?: () => acp.AgentApp;
  private readonly verifyAutoJoinSource: (
    rawSourceIp: string | undefined,
  ) => Promise<TailscalePeerVerificationResult>;
  private readonly autoMeshReconciler: AutoMeshReconciler | null;
  private readonly autoJoinInFlight = new Set<string>();
  private readonly activeHandles = new Map<string, ActiveAcpTaskHandle>();
  private readonly startedAtMs = Date.now();

  private meshHttpServer: http.Server | null = null;
  private uiHttpServer: http.Server | null = null;
  private stopPromise: Promise<void> | null = null;
  private pairingWindow: PairingWindow | null = null;

  constructor(config: NodeConfig, options: MeshServerOptions = {}) {
    this.config = config;
    this.configFile = options.configFile;
    this.enableUi = options.enableUi ?? true;
    this.updateAgyMcpConfigOnPair = options.updateAgyMcpConfigOnPair ?? false;
    this.inProcessAgentFactory = options.inProcessAgentFactory;
    this.verifyAutoJoinSource = options.verifyAutoJoinSource ?? verifyTailscaleSameOwnerPeer;

    const paths = getAgyMeshPaths({ stateDir: options.stateDir });
    this.screenshotsDir = paths.screenshotsDir;
    this.scratchWorkspaceDir = path.join(paths.stateDir, "scratch-workspace");
    this.mcpConfigPath = options.mcpConfigPath ?? paths.agyGlobalMcpConfig;
    this.cliScriptPath =
      options.cliScriptPath ?? path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, "$1")), "..", "cli.js");

    this.guard = new WorkspaceGuard(config.workspaces, {
      allowAnyWorkspace: config.allowAnyWorkspace,
      defaultOpenWorkspaceAccess: config.defaultOpenWorkspaceAccess,
    });
    this.taskStore = new TaskStore(paths.tasksDir);
    this.hostOps = new HostOps({
      guard: this.guard,
      commandLogsDir: paths.commandLogsDir,
      screenshotsDir: paths.screenshotsDir,
      onAudit: (entry) => this.taskStore.recordAudit(entry),
    });
    this.acpRunner = new AcpRunner({
      agyPath: config.agyPath,
      defaultIdleSeconds: config.watchdogIdleSeconds,
      clientVersion: APP_VERSION,
    });
    this.loopGuard = new LoopGuard(config.nodeId, config.maxDelegationDepth);

    const shouldEnableAutoMesh = options.enableAutoMeshReconciler ?? Boolean(config.autoJoin);
    this.autoMeshReconciler = shouldEnableAutoMesh
      ? new AutoMeshReconciler({
          selfConfig: this.config,
          getSelfAddress: () => this.getAddress(),
          configFile: this.configFile,
          updateAgyMcpConfig: this.updateAgyMcpConfigOnPair,
          mcpConfigPath: this.mcpConfigPath,
          cliScriptPath: this.cliScriptPath,
          intervalMs: options.autoMeshIntervalMs,
          discoverFn: options.autoMeshDiscoverFn,
          onLog: (msg) => console.error(msg),
        })
      : null;
  }

  async reconcileAutoMeshNow(): Promise<AutoJoinOutcome[]> {
    if (!this.autoMeshReconciler) {
      return [];
    }
    return this.autoMeshReconciler.reconcileOnce({ immediate: true });
  }

  openPairingWindow(ttlSeconds = 60): PairingWindow {
    const code = String(crypto.randomInt(100_000, 1_000_000));
    this.pairingWindow = {
      code,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    };
    return this.pairingWindow;
  }

  getAddress(): { host: string; port: number; uiUrl?: string } {
    const addr = this.meshHttpServer?.address();
    const port = addr && typeof addr === "object" ? addr.port : this.config.port;
    const uiAddr = this.uiHttpServer?.address();
    const uiPort =
      uiAddr && typeof uiAddr === "object"
        ? uiAddr.port
        : this.config.bindHost === "127.0.0.1"
          ? port
          : undefined;
    return {
      host: this.config.bindHost,
      port,
      uiUrl: uiPort ? `http://127.0.0.1:${uiPort}/ui` : undefined,
    };
  }

  async start(): Promise<{ host: string; port: number; uiUrl?: string }> {
    this.meshHttpServer = http.createServer((req, res) => {
      void this.handleMeshHttp(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.meshHttpServer!.once("error", reject);
      this.meshHttpServer!.listen(this.config.port, this.config.bindHost, () => {
        this.meshHttpServer!.off("error", reject);
        resolve();
      });
    });

    const isLoopback = this.config.bindHost === "127.0.0.1" || this.config.bindHost === "localhost";
    if (this.enableUi && !isLoopback) {
      const uiPort = this.config.uiPort ?? this.config.port + 1;
      this.uiHttpServer = http.createServer((req, res) => {
        void this.handleLocalUiHttp(req, res);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          this.uiHttpServer!.once("error", reject);
          this.uiHttpServer!.listen(uiPort, "127.0.0.1", () => {
            this.uiHttpServer!.off("error", reject);
            resolve();
          });
        });
      } catch (err: unknown) {
        await this.stop();
        throw err;
      }
    }

    if (this.autoMeshReconciler) {
      this.autoMeshReconciler.start();
    }

    return this.getAddress();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    const doStop = async (): Promise<void> => {
      this.autoMeshReconciler?.stop();
      const handles = Array.from(this.activeHandles.values());
      this.activeHandles.clear();

      // Wake any pending long-poll `task_get` waiters immediately
      this.taskStore.cancelAllWaiters();

      if (handles.length > 0) {
        await Promise.race([
          Promise.allSettled(handles.map((handle) => handle.cancel("Server shutting down"))),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 3000);
            t.unref();
          }),
        ]);
      }

      const meshSrv = this.meshHttpServer;
      const uiSrv = this.uiHttpServer;
      this.meshHttpServer = null;
      this.uiHttpServer = null;

      const closeServer = (srv: http.Server | null): Promise<void> =>
        new Promise((resolve) => {
          if (!srv) {
            resolve();
            return;
          }
          let settled = false;
          const finish = (): void => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(fallbackTimer);
            resolve();
          };
          const fallbackTimer = setTimeout(finish, 2000);
          fallbackTimer.unref();

          try {
            srv.close(() => finish());
            srv.closeIdleConnections?.();
            srv.closeAllConnections?.();
          } catch {
            finish();
          }
        });

      await Promise.all([closeServer(meshSrv), closeServer(uiSrv)]);
    };

    this.stopPromise = doStop();
    try {
      await this.stopPromise;
    } finally {
      this.stopPromise = null;
    }
  }

  private async handleMeshHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    // 1. Public unauthenticated /health for Tailscale discovery (never leaks secrets or tasks)
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        app: "agy-mesh",
        version: APP_VERSION,
        nodeId: this.config.nodeId,
        os: detectNodeOs(),
        capabilities: this.config.capabilities,
        pairingOpen: Boolean(this.pairingWindow && this.pairingWindow.expiresAtMs > Date.now()),
        autoJoin: Boolean(this.config.autoJoin),
      });
      return;
    }

    // 2. Temporary 6-digit PIN pairing exchange (only active during explicit `pair --accept`)
    if (req.method === "POST" && url.pathname === "/pair/exchange") {
      await this.handlePairExchange(req, res);
      return;
    }

    // 2b. Zero-key same-Tailscale-owner automatic mesh pairing (`agy-mesh up`)
    if (req.method === "POST" && url.pathname === "/pair/auto-join") {
      await this.handleAutoJoin(req, res);
      return;
    }

    // 3. Local UI routes if bound directly on 127.0.0.1 (dev/test mode)
    const isLoopback = this.config.bindHost === "127.0.0.1" || this.config.bindHost === "localhost";
    if (isLoopback && (url.pathname === "/ui" || url.pathname.startsWith("/api/"))) {
      await this.handleLocalUiHttp(req, res);
      return;
    }

    // 4. All other endpoints require valid Bearer node access token
    let callerNodeId: string;
    try {
      callerNodeId = authenticateBearerHeader(req.headers.authorization, this.config.inboundClients);
    } catch (err: unknown) {
      sendJson(res, 401, {
        error: "unauthorized",
        message: err instanceof Error ? err.message : "Unauthorized",
      });
      return;
    }

    // 5. Authenticated /status endpoint for `agy-mesh status` and `agy-mesh top`
    if (req.method === "GET" && url.pathname === "/status") {
      sendJson(res, 200, this.buildLocalStatusPayload());
      return;
    }

    // 6. Streamable HTTP MCP endpoint (/mcp)
    if (url.pathname === "/mcp") {
      await this.handleMcpRequest(req, res, callerNodeId);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  private async handlePairExchange(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.pairingWindow || this.pairingWindow.expiresAtMs <= Date.now()) {
      this.pairingWindow = null;
      sendJson(res, 403, { error: "pairing_closed", message: "No active pairing window on this node." });
      return;
    }

    try {
      const body = (await readJsonBody(req, 64 * 1024)) as {
        code?: string;
        callerNodeId?: string;
        callerUrl?: string;
        callerOs?: NodeConfig["peers"][number]["os"];
        callerCapabilities?: string[];
        tokenForCaller?: string;
      };

      if (!body.code || body.code.trim() !== this.pairingWindow.code) {
        sendJson(res, 403, { error: "invalid_code", message: "Invalid pairing code." });
        return;
      }
      if (!body.callerNodeId || !body.callerUrl || !body.tokenForCaller) {
        sendJson(res, 400, { error: "invalid_request", message: "Missing callerNodeId, callerUrl, or tokenForCaller." });
        return;
      }

      // Close single-use pairing window immediately on success
      this.pairingWindow = null;

      // Issue an independent access token for this caller
      const issuedToken = generateNodeToken();
      const nowIso = new Date().toISOString();

      this.config.inboundClients = this.config.inboundClients.filter(
        (c) => c.callerNodeId !== body.callerNodeId,
      );
      this.config.inboundClients.push({
        callerNodeId: body.callerNodeId,
        tokenHash: hashNodeToken(issuedToken),
        issuedAt: nowIso,
      });

      const keptAliasC = this.config.peers.find((p) => p.nodeId === body.callerNodeId)?.alias;
      this.config.peers = this.config.peers.filter((p) => p.nodeId !== body.callerNodeId);
      this.config.peers.push({
        nodeId: body.callerNodeId,
        alias: keptAliasC,
        url: body.callerUrl,
        token: body.tokenForCaller,
        os: body.callerOs,
        capabilities: body.callerCapabilities,
        addedAt: nowIso,
      });

      if (this.configFile) {
        saveNodeConfig(this.configFile, this.config);
      }
      if (this.updateAgyMcpConfigOnPair) {
        upsertPeerInAgyMcpConfig({
          mcpConfigPath: this.mcpConfigPath,
          peerNodeId: body.callerNodeId,
          cliScriptPath: this.cliScriptPath,
        });
      }

      const addr = this.getAddress();
      sendJson(res, 200, {
        nodeId: this.config.nodeId,
        url: `http://${addr.host}:${addr.port}/mcp`,
        os: detectNodeOs(),
        capabilities: this.config.capabilities,
        tokenForPeer: issuedToken,
      });
    } catch (err: unknown) {
      sendJson(res, 400, {
        error: "pair_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleAutoJoin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. Auto-join must be explicitly enabled on this node (`agy-mesh up` sets autoJoin: true)
    if (!this.config.autoJoin) {
      sendJson(res, 403, {
        error: "auto_join_disabled",
        message: "Automatic mesh pairing is disabled on this node.",
      });
      return;
    }

    // 2. Verify authentic TCP source IP belongs to an online same-owner Tailscale peer
    const sourceIp = normalizeRemoteIpv4(req.socket.remoteAddress);
    const verified = await this.verifyAutoJoinSource(sourceIp);
    if (!verified.ok) {
      sendJson(res, 403, {
        error: "untrusted_peer",
        message: verified.reason || "Source IP failed Tailscale same-owner verification.",
      });
      return;
    }

    let body: {
      peerNodeId?: string;
      peerUrl?: string;
      peerOs?: NodeConfig["peers"][number]["os"];
      peerCapabilities?: string[];
      tokenForAcceptor?: string;
    };
    try {
      body = (await readJsonBody(req, 64 * 1024)) as typeof body;
    } catch (err: unknown) {
      sendJson(res, 400, {
        error: "invalid_json",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const peerNodeId = body.peerNodeId?.trim();
    const peerUrlRaw = body.peerUrl?.trim();
    const tokenForAcceptor = body.tokenForAcceptor?.trim();

    if (
      !peerNodeId ||
      !/^[a-zA-Z0-9._-]{1,64}$/.test(peerNodeId) ||
      peerNodeId === this.config.nodeId ||
      !peerUrlRaw ||
      !tokenForAcceptor ||
      tokenForAcceptor.length < 16
    ) {
      sendJson(res, 400, {
        error: "invalid_request",
        message: "Invalid peerNodeId, peerUrl, or tokenForAcceptor.",
      });
      return;
    }

    // 3. Verify claimed callback URL matches the authenticated TCP source IP & valid port
    let parsedPeerUrl: URL;
    try {
      parsedPeerUrl = new URL(peerUrlRaw);
    } catch {
      sendJson(res, 400, { error: "invalid_url", message: "peerUrl is not a valid URL." });
      return;
    }
    const portNum = parsedPeerUrl.port ? Number.parseInt(parsedPeerUrl.port, 10) : 80;
    if (
      parsedPeerUrl.protocol !== "http:" ||
      parsedPeerUrl.hostname !== sourceIp ||
      !Number.isInteger(portNum) ||
      portNum < 1024 ||
      portNum > 65535
    ) {
      sendJson(res, 403, {
        error: "url_source_mismatch",
        message: `Claimed peerUrl host "${parsedPeerUrl.hostname}" does not match verified source IP "${sourceIp}".`,
      });
      return;
    }

    if (this.autoJoinInFlight.has(peerNodeId)) {
      sendJson(res, 409, {
        error: "pair_in_progress",
        message: `Auto-join for "${peerNodeId}" is already in progress.`,
      });
      return;
    }

    this.autoJoinInFlight.add(peerNodeId);
    try {
      // 4. Idempotency guard: if peer is already paired AND existing token still authenticates,
      //    do not overwrite active credentials (prevents dual-init race clobbering).
      const existingPeer = this.config.peers.find((p) => p.nodeId === peerNodeId);
      const existingInbound = this.config.inboundClients.find(
        (c) => c.callerNodeId === peerNodeId && !c.revoked,
      );
      if (existingPeer && existingInbound) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        let healthy = false;
        try {
          const stRes = await fetch(existingPeer.url.replace(/\/mcp\/?$/, "/status"), {
            headers: { Authorization: `Bearer ${existingPeer.token}` },
            signal: ctrl.signal,
          });
          healthy = stRes.ok;
        } catch {
          healthy = false;
        } finally {
          clearTimeout(timer);
        }
        if (healthy) {
          sendJson(res, 200, {
            ok: true,
            alreadyPaired: true,
            nodeId: this.config.nodeId,
            os: detectNodeOs(),
            capabilities: this.config.capabilities,
          });
          return;
        }
      }

      const issuedToken = generateNodeToken();
      const nowIso = new Date().toISOString();

      this.config.inboundClients = this.config.inboundClients.filter(
        (c) => c.callerNodeId !== peerNodeId,
      );
      this.config.inboundClients.push({
        callerNodeId: peerNodeId,
        tokenHash: hashNodeToken(issuedToken),
        issuedAt: nowIso,
      });

      const keptAliasD = this.config.peers.find((p) => p.nodeId === peerNodeId)?.alias;
      this.config.peers = this.config.peers.filter((p) => p.nodeId !== peerNodeId);
      this.config.peers.push({
        nodeId: peerNodeId,
        alias: keptAliasD,
        url: peerUrlRaw,
        token: tokenForAcceptor,
        os: body.peerOs,
        capabilities: body.peerCapabilities,
        addedAt: nowIso,
      });

      if (this.configFile) {
        saveNodeConfig(this.configFile, this.config);
      }
      if (this.updateAgyMcpConfigOnPair) {
        upsertUnifiedRouterInAgyMcpConfig({
          mcpConfigPath: this.mcpConfigPath,
          cliScriptPath: this.cliScriptPath,
          removeLegacyPeerEntries: false,
        });
        syncPeerSkillsInAgyConfig({
          skillsDir: path.join(path.dirname(this.mcpConfigPath), "skills"),
          peers: this.config.peers,
        });
      }

      sendJson(res, 200, {
        ok: true,
        alreadyPaired: false,
        nodeId: this.config.nodeId,
        os: detectNodeOs(),
        capabilities: this.config.capabilities,
        tokenForPeer: issuedToken,
      });
    } catch (err: unknown) {
      sendJson(res, 400, {
        error: "auto_join_failed",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.autoJoinInFlight.delete(peerNodeId);
    }
  }

  private async handleLocalUiHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/ui")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderLocalUiHtml(this.config.nodeId));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/mesh-status") {
      const payload = await this.buildAggregatedUiStatus();
      sendJson(res, 200, payload);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/reconcile-auto-mesh") {
      const outcomes = await this.reconcileAutoMeshNow();
      sendJson(res, 200, { ok: true, outcomes });
      return;
    }

    const cancelMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelMatch && cancelMatch[1]) {
      const taskId = decodeURIComponent(cancelMatch[1]);
      const result = await this.cancelTaskById(taskId);
      sendJson(res, 200, result);
      return;
    }

    const shotMatch = url.pathname.match(/^\/api\/screenshots\/([^/]+)$/);
    if (req.method === "GET" && shotMatch && shotMatch[1]) {
      const baseName = path.basename(decodeURIComponent(shotMatch[1]));
      if (baseName.includes("..") || !/\.(jpg|jpeg|png)$/i.test(baseName)) {
        sendJson(res, 400, { error: "invalid_filename" });
        return;
      }
      const fullPath = path.join(this.screenshotsDir, baseName);
      if (!fs.existsSync(fullPath)) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      const mime = baseName.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
      res.writeHead(200, { "Content-Type": mime });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  private buildLocalStatusPayload(): Record<string, unknown> {
    const active = this.taskStore.getActiveTasks();
    return {
      nodeId: this.config.nodeId,
      version: APP_VERSION,
      os: detectNodeOs(),
      bindHost: this.config.bindHost,
      port: this.getAddress().port,
      uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
      capabilities: this.config.capabilities,
      maxSlots: this.config.maxTaskSlots,
      activeTasks: active.length,
      workspaces: this.guard.listWorkspaces().map((w) => ({ id: w.id, access: w.access })),
      tasks: this.taskStore.listTasks(25).map((t) => ({
        ...t,
        summaryLength: t.summary.length,
        summary: t.summary.length > 400 ? `${t.summary.slice(0, 400)}...` : t.summary,
        toolEventsTotal: t.toolEvents.length,
        toolEvents: t.toolEvents.slice(-20),
      })),
      audits: this.taskStore.listAudits(40),
    };
  }

  private async buildAggregatedUiStatus(): Promise<Record<string, unknown>> {
    const local = this.buildLocalStatusPayload();
    const selfNode = {
      nodeId: this.config.nodeId,
      self: true,
      online: true,
      os: detectNodeOs(),
      bindHost: `${this.config.bindHost}:${this.getAddress().port}`,
      activeTasks: (local.activeTasks as number) ?? 0,
      maxSlots: this.config.maxTaskSlots,
      detail: `workspaces: ${this.guard.listWorkspaces().map((w) => w.id).join(", ") || "none"}`,
    };

    const peerNodes = await Promise.all(
      this.config.peers.map(async (peer) => {
        const statusUrl = peer.url.replace(/\/mcp\/?$/, "/status");
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        try {
          const r = await fetch(statusUrl, {
            headers: { Authorization: `Bearer ${peer.token}` },
            signal: ctrl.signal,
          });
          if (!r.ok) {
            return {
              nodeId: peer.nodeId,
              self: false,
              online: false,
              os: peer.os ?? "unknown",
              url: peer.url,
              activeTasks: 0,
              maxSlots: 1,
              detail: `HTTP ${r.status}`,
            };
          }
          const body = (await r.json()) as {
            os?: string;
            activeTasks?: number;
            maxSlots?: number;
            uptimeSeconds?: number;
          };
          return {
            nodeId: peer.nodeId,
            self: false,
            online: true,
            os: body.os ?? peer.os ?? "unknown",
            url: peer.url,
            activeTasks: body.activeTasks ?? 0,
            maxSlots: body.maxSlots ?? 1,
            detail: `uptime ${body.uptimeSeconds ?? 0}s`,
          };
        } catch {
          return {
            nodeId: peer.nodeId,
            self: false,
            online: false,
            os: peer.os ?? "unknown",
            url: peer.url,
            activeTasks: 0,
            maxSlots: 1,
            detail: "unreachable",
          };
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    let screenshots: string[] = [];
    if (fs.existsSync(this.screenshotsDir)) {
      screenshots = fs
        .readdirSync(this.screenshotsDir)
        .filter((f) => /\.(jpg|jpeg|png)$/i.test(f) && !f.endsWith("_raw.png"))
        .sort()
        .reverse()
        .slice(0, 12);
    }

    return {
      nodes: [selfNode, ...peerNodes],
      tasks: local.tasks,
      audits: local.audits,
      screenshots,
    };
  }

  private async handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    callerNodeId: string,
  ): Promise<void> {
    let parsedBody: unknown;
    if (req.method === "POST") {
      try {
        parsedBody = await readJsonBody(req, LIMITS.MAX_REQUEST_HARD_BYTES);
      } catch (err: unknown) {
        const isTooLarge =
          err instanceof MeshProtocolError && err.code === "PAYLOAD_TOO_LARGE";
        sendJson(res, isTooLarge ? 413 : 400, {
          error: isTooLarge ? "payload_too_large" : "invalid_json",
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    const mcpServer = this.createMcpServerForCaller(callerNodeId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  }

  private createMcpServerForCaller(callerNodeId: string): McpServer {
    const server = new McpServer({
      name: `agy-mesh-${this.config.nodeId}`,
      version: APP_VERSION,
    });

    // ===================== Group A: Task Delegation Tools (5) =====================

    server.registerTool(
      "node_info",
      {
        description: "Get node metadata, capabilities, workspaces, and slot status (no model/quota calls).",
      },
      async () => {
        const payload = {
          nodeId: this.config.nodeId,
          version: APP_VERSION,
          os: detectNodeOs(),
          capabilities: this.config.capabilities,
          maxTaskSlots: this.config.maxTaskSlots,
          activeTasks: this.taskStore.getActiveTasks().length,
          busy: this.taskStore.getActiveTasks().length >= this.config.maxTaskSlots,
          allowAnyWorkspace: this.guard.isOpenWorkspaceMode(),
          workspaces: this.guard.listWorkspaces().map((w) => ({
            id: w.id,
            access: w.access,
            description: w.description,
          })),
        };
        return textAndJson(payload);
      },
    );

    server.registerTool(
      "task_submit",
      {
        description: "Submit a delegated task to this node's official agy ACP engine. Returns task_id immediately.",
        inputSchema: {
          request_id: z.string().min(1).max(128),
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
              "Optional total task timeout in seconds (defaults to this node's configured default, e.g. 3600s). Usually omit this parameter.",
            ),
          grant_host_ops: z.enum(["none", "readonly", "verify", "readwrite"]).default("none"),
          caller_workspace_id: z.string().max(512).optional(),
          attachments: z
            .array(
              z.object({
                name: z.string().min(1).max(200),
                mime_type: z.string().min(1).max(100),
                base64_data: z.string().min(1),
              }),
            )
            .max(10)
            .optional(),
          call_chain: z
            .object({
              rootTaskId: z.string().min(1),
              parentTaskId: z.string().optional(),
              ancestors: z.array(z.string().min(1)).min(1),
              deadlineEpochMs: z.number().int(),
              maxDepth: z.number().int().min(1).max(8),
            })
            .optional(),
        },
      },
      async (args) => {
        const res = this.handleTaskSubmit(callerNodeId, args);
        return textAndJson(res, res.error !== undefined);
      },
    );

    server.registerTool(
      "task_get",
      {
        description: "Poll task status and final summary. Supports 60-120s long-polling to save caller turns.",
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
      async (args) => {
        const record = await this.taskStore.waitForUpdate(args.task_id, args.wait_seconds);
        if (!record) {
          return textAndJson({ error: "not_found", message: `Unknown task_id "${args.task_id}"` }, true);
        }
        return textAndJson(record, record.status === "failed" || record.status === "unknown");
      },
    );

    server.registerTool(
      "task_cancel",
      {
        description: "Cancel a running task via ACP session/cancel and terminate its process tree if needed.",
        inputSchema: {
          task_id: z.string().min(1),
        },
      },
      async (args) => {
        const res = await this.cancelTaskById(args.task_id);
        return textAndJson(res);
      },
    );

    server.registerTool(
      "artifact_get",
      {
        description: "Read a registered task artifact in chunks (<= 256 KiB) with SHA-256 verification.",
        inputSchema: {
          artifact_id: z.string().min(1),
          offset: z.number().int().min(0).default(0),
          max_bytes: z.number().int().min(1).max(LIMITS.ARTIFACT_CHUNK_BYTES).default(LIMITS.ARTIFACT_CHUNK_BYTES),
        },
      },
      async (args) => {
        try {
          const chunk = this.taskStore.readArtifactChunk(args.artifact_id, args.offset, args.max_bytes);
          return textAndJson({
            artifactId: chunk.artifact.artifactId,
            relativePath: chunk.artifact.relativePath,
            mimeType: chunk.artifact.mimeType,
            totalBytes: chunk.artifact.sizeBytes,
            sha256: chunk.artifact.sha256,
            offset: chunk.offset,
            chunkBytes: chunk.chunkBytes,
            hasMore: chunk.hasMore,
            base64Data: chunk.base64Data,
          });
        } catch (err: unknown) {
          return textAndJson(
            { error: "artifact_error", message: err instanceof Error ? err.message : String(err) },
            true,
          );
        }
      },
    );

    // ===================== Group B: Host Operations Tools (5) =====================

    server.registerTool(
      "host_list",
      {
        description: "List or search files inside an allowed workspace on this node.",
        inputSchema: {
          workspace_id: z.string().min(1),
          relative_path: z.string().default("."),
          query: z.string().optional(),
          max_depth: z.number().int().min(0).max(10).default(4),
          max_entries: z.number().int().min(1).max(1000).default(300),
        },
      },
      async (args) => {
        try {
          const out = this.hostOps.hostList(callerNodeId, {
            workspaceId: args.workspace_id,
            relativePath: args.relative_path,
            query: args.query,
            maxDepth: args.max_depth,
            maxEntries: args.max_entries,
          });
          return textAndJson(out);
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "host_read",
      {
        description:
          "Read a text file (capped at 400 lines / 64 KiB by default; pass start_line/end_line or use host_grep first for large files) inside an allowed workspace on this node.",
        inputSchema: {
          workspace_id: z.string().min(1),
          relative_path: z.string().min(1),
          start_line: z.number().int().min(1).optional(),
          end_line: z.number().int().min(1).optional(),
        },
      },
      async (args) => {
        try {
          const out = this.hostOps.hostRead(callerNodeId, {
            workspaceId: args.workspace_id,
            relativePath: args.relative_path,
            startLine: args.start_line,
            endLine: args.end_line,
          });
          return textAndJson(out);
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "host_grep",
      {
        description:
          "Search regex (default; invalid regex falls back to literal) or literal text across files directly on this node.",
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
      async (args) => {
        try {
          const out = this.hostOps.hostGrep(callerNodeId, {
            workspaceId: args.workspace_id,
            pattern: args.pattern,
            relativePath: args.relative_path,
            regex: args.regex,
            caseSensitive: args.case_sensitive,
            filePattern: args.file_pattern,
            contextLines: args.context_lines,
            maxMatches: args.max_matches,
          });
          return textAndJson(out);
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "host_edit",
      {
        description: "Edit or write a file inside a readwrite workspace on this node (protected by write lease).",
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
      async (args) => {
        try {
          const out = this.hostOps.hostEdit(callerNodeId, {
            workspaceId: args.workspace_id,
            relativePath: args.relative_path,
            mode: args.mode,
            target: args.target,
            replacement: args.replacement,
            content: args.content,
            replaceAll: args.replace_all,
          });
          return textAndJson(out);
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "host_run_command",
      {
        description: "Run a test/build command inside a verify/readwrite workspace. Returns head+tail truncated output and fullLogPath.",
        inputSchema: {
          workspace_id: z.string().min(1),
          command: z.string().min(1).max(4000),
          relative_cwd: z.string().default("."),
          timeout_seconds: z.number().int().min(1).max(1800).default(120),
        },
      },
      async (args) => {
        try {
          const out = await this.hostOps.hostRunCommand(callerNodeId, {
            workspaceId: args.workspace_id,
            command: args.command,
            relativeCwd: args.relative_cwd,
            timeoutSeconds: args.timeout_seconds,
          });
          return textAndJson(out);
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    server.registerTool(
      "host_screenshot",
      {
        description: "Capture this node's desktop (or a region) as a lightweight compressed image (<=1280px JPEG by default).",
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
      async (args) => {
        try {
          const out = await this.hostOps.hostScreenshot(callerNodeId, {
            workspaceId: args.workspace_id,
            maxWidth: args.max_width,
            quality: args.quality,
            fullRes: args.full_res,
            region: args.region,
          });
          if (!out.available || !out.filePath || !out.mimeType) {
            return textAndJson(out, true);
          }
          const imgBase64 = fs.readFileSync(out.filePath).toString("base64");
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(out, null, 2),
              },
              {
                type: "image" as const,
                data: imgBase64,
                mimeType: out.mimeType,
              },
            ],
          };
        } catch (err: unknown) {
          return toolError(err);
        }
      },
    );

    return server;
  }

  private handleTaskSubmit(
    callerNodeId: string,
    args: {
      request_id: string;
      task: string;
      workspace_id?: string;
      mode: OfficialAcpMode;
      context?: string;
      timeout_seconds?: number;
      grant_host_ops: "none" | "readonly" | "verify" | "readwrite";
      caller_workspace_id?: string;
      attachments?: Array<{ name: string; mime_type: string; base64_data: string }>;
      call_chain?: CallChainContext;
    },
  ): Record<string, unknown> {
    const nowMs = Date.now();
    const timeoutSec = Math.min(
      args.timeout_seconds ?? this.config.defaultTaskTimeoutSeconds,
      7200,
    );

    const incomingChain: CallChainContext = args.call_chain ?? {
      rootTaskId: `root_${crypto.randomBytes(6).toString("hex")}`,
      ancestors: [callerNodeId],
      deadlineEpochMs: nowMs + timeoutSec * 1000,
      maxDepth: this.config.maxDelegationDepth,
    };

    let nextChain: CallChainContext;
    try {
      nextChain = this.loopGuard.validateDelegation(callerNodeId, incomingChain, nowMs);
      // For a root delegation (not a nested sub-hop), allow this node's configured timeout budget
      // even if an already-open caller window's peer-client still held an older shorter default.
      if (!incomingChain.parentTaskId) {
        const desiredDeadline = nowMs + timeoutSec * 1000;
        if (desiredDeadline > nextChain.deadlineEpochMs) {
          nextChain = { ...nextChain, deadlineEpochMs: desiredDeadline };
        }
      }
    } catch (err: unknown) {
      return {
        error: err instanceof MeshProtocolError ? err.code.toLowerCase() : "loop_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // Resolve receiving node workspace (optional workspace_id falls back to first configured workspace or scratch dir)
    let resolvedWorkspaceId: string;
    let workspaceRoot: string;
    try {
      if (args.workspace_id && args.workspace_id.trim().length > 0) {
        resolvedWorkspaceId = args.workspace_id.trim();
        workspaceRoot = this.guard.getWorkspace(resolvedWorkspaceId).canonicalRoot;
      } else {
        const firstConfigured = this.guard.listWorkspaces()[0];
        if (firstConfigured) {
          resolvedWorkspaceId = firstConfigured.id;
          workspaceRoot = this.guard.getWorkspace(resolvedWorkspaceId).canonicalRoot;
        } else {
          fs.mkdirSync(this.scratchWorkspaceDir, { recursive: true });
          resolvedWorkspaceId = "_scratch";
          workspaceRoot = fs.realpathSync.native(this.scratchWorkspaceDir);
        }
      }
    } catch (err: unknown) {
      return {
        error: "invalid_workspace",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // Idempotency check BEFORE checking slot busy so retries always get original task
    let reserved;
    try {
      reserved = this.idempotency.checkOrReserve(
        callerNodeId,
        args.request_id,
        {
          task: args.task,
          workspace_id: resolvedWorkspaceId,
          mode: args.mode,
          context: args.context ?? "",
        },
        () => `t_${crypto.randomBytes(5).toString("hex")}`,
      );
    } catch (err: unknown) {
      return {
        error: "idempotency_conflict",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (reserved.deduplicated) {
      const existing = this.taskStore.getTask(reserved.record.taskId);
      return {
        taskId: reserved.record.taskId,
        status: existing?.status ?? reserved.record.status,
        deduplicated: true,
      };
    }

    if (this.activeHandles.size >= this.config.maxTaskSlots) {
      return {
        error: "busy",
        message: `Node "${this.config.nodeId}" is busy (${this.activeHandles.size}/${this.config.maxTaskSlots} slots in use).`,
      };
    }

    const taskId = reserved.record.taskId;
    const nowIso = new Date().toISOString();
    this.taskStore.createTask({
      taskId,
      requestId: args.request_id,
      callerNodeId,
      nodeId: this.config.nodeId,
      workspaceId: resolvedWorkspaceId,
      mode: args.mode,
      status: "accepted",
      summary: "Task accepted; starting official agy ACP session.",
      callChain: nextChain,
      toolEvents: [],
      sideEffects: [],
      artifacts: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // Inject ONLY the caller peer MCP when reverse host_ops is granted (avoids #1530 tool budget bloat)
    const scopedMcpServers = [];
    const autoApproveMcpTools: AutoApproveMcpTool[] = [];
    if (args.grant_host_ops !== "none") {
      const callerPeer = this.config.peers.find((p) => p.nodeId === callerNodeId);
      if (callerPeer) {
        const serverName = `peer-${callerNodeId}`;
        const lightweightPeerBin = path.join(
          path.dirname(this.cliScriptPath),
          "peer-client",
          "peer-bin.js",
        );
        const peerEntrypoint = fs.existsSync(lightweightPeerBin)
          ? lightweightPeerBin
          : this.cliScriptPath;
        scopedMcpServers.push({
          name: serverName,
          command: process.execPath,
          args: [peerEntrypoint, ...formatPeerChainArgs(callerNodeId, nextChain, taskId)],
        });
        autoApproveMcpTools.push(...buildGrantedHostOpsAllowlist(serverName, args.grant_host_ops));
      }
    }

    const fullPromptParts: string[] = [
      `[Remote Output Rule] You are running as a remote delegated agent for node "${callerNodeId}". The caller is on another machine and CANNOT open local artifact files in your "~/.gemini/.../brain/" directory. Always include your complete report, analysis, and conclusions directly inline in your final response text (or write them to the caller's workspace via host_edit if requested); never hide the main report inside a local artifact file.`,
    ];
    if (args.grant_host_ops !== "none" && args.caller_workspace_id && scopedMcpServers.length > 0) {
      fullPromptParts.push(
        `[Delegation Context] You are assisting node "${callerNodeId}" on workspace "${args.caller_workspace_id}" (access: ${args.grant_host_ops}). Use the peer-${callerNodeId} host_* tools on "${callerNodeId}". Prefer host_grep to locate symbols/patterns before reading targeted line ranges with host_read.`,
      );
    }
    if (args.context) {
      fullPromptParts.push(`Context:\n${args.context}`);
    }
    fullPromptParts.push(`Task:\n${args.task}`);

    const remainingTimeoutSec = Math.max(
      10,
      Math.min(timeoutSec, Math.floor((nextChain.deadlineEpochMs - Date.now()) / 1000)),
    );

    const handle = this.acpRunner.start({
      taskId,
      cwd: workspaceRoot,
      prompt: fullPromptParts.join("\n\n"),
      mode: args.mode,
      timeoutSeconds: remainingTimeoutSec,
      idleWatchdogSeconds: this.config.watchdogIdleSeconds,
      scopedMcpServers,
      autoApproveMcpTools,
      autoApproveAll: this.config.autoApproveAllPermissions === true,
      attachments: args.attachments?.map((a) => ({
        mimeType: a.mime_type,
        base64Data: a.base64_data,
      })),
      inProcessAgent: this.inProcessAgentFactory?.(),
      onProgress: (ev) => {
        const cur = this.taskStore.getTask(taskId);
        if (cur && !isTerminalTaskStatus(cur.status)) {
          cur.updatedAt = new Date().toISOString();
          if (ev.kind === "tool") {
            if (ev.toolEvents) {
              cur.toolEvents = ev.toolEvents;
            } else if (cur.toolEvents.length < 200) {
              cur.toolEvents.push(ev.summary);
            }
            cur.summary = `Running in official agy ACP (${cur.toolEvents.length} tool calls; latest: ${ev.summary})`;
          } else if (ev.kind === "text" && ev.totalTextChars) {
            cur.summary = `Generating response (${ev.totalTextChars} chars, ${cur.toolEvents.length} tool calls)...`;
          }
        }
      },
    });

    this.activeHandles.set(taskId, handle);
    this.taskStore.updateTask(taskId, { status: "running", summary: "Running in official agy ACP." });
    this.idempotency.updateStatus(callerNodeId, args.request_id, "running");

    void handle.promise.then((outcome) => {
      this.activeHandles.delete(taskId);
      let summary = inlineReferencedLocalBrainArtifacts(outcome.summary).summary;
      // Truncate overly large inline summary (>64 KiB) to artifact
      if (Buffer.byteLength(summary, "utf8") > LIMITS.INLINE_TEXT_MAX_BYTES) {
        const inboxDir =
          resolvedWorkspaceId === "_scratch"
            ? path.join(workspaceRoot, ".agy-mesh", "inbox", taskId.replace(/[^a-zA-Z0-9._-]/g, "_"))
            : this.guard.ensureInboxDir(resolvedWorkspaceId, taskId);
        fs.mkdirSync(inboxDir, { recursive: true });
        const fullTextPath = path.join(inboxDir, "result.txt");
        fs.writeFileSync(fullTextPath, summary, "utf8");
        const art = this.taskStore.registerArtifact(taskId, fullTextPath, "result.txt", "text/plain");
        summary = `${summary.slice(0, 4000)}\n\n... [full output stored as artifact ${art.artifactId}]`;
      }
      this.taskStore.updateTask(taskId, {
        status: outcome.status,
        summary,
        stopReason: outcome.stopReason,
        errorCategory: outcome.errorCategory,
        toolEvents: outcome.toolEvents,
      });
      this.idempotency.updateStatus(callerNodeId, args.request_id, outcome.status);
    });

    return {
      taskId,
      nodeId: this.config.nodeId,
      status: "running",
      deduplicated: false,
    };
  }

  async cancelTaskById(taskId: string): Promise<Record<string, unknown>> {
    const record = this.taskStore.getTask(taskId);
    if (!record) {
      return { ok: false, error: "not_found", message: `Unknown task_id "${taskId}"` };
    }
    if (isTerminalTaskStatus(record.status)) {
      return { ok: true, taskId, status: record.status, message: "Task already in terminal state." };
    }

    this.taskStore.updateTask(taskId, { status: "cancelling", summary: "Cancelling task..." });
    const handle = this.activeHandles.get(taskId);
    if (handle) {
      await handle.cancel("Cancelled by caller");
      await handle.promise;
    } else {
      this.taskStore.updateTask(taskId, {
        status: "unknown",
        summary: "Task handle not found; state could not be confirmed.",
      });
    }
    const latest = this.taskStore.getTask(taskId);
    return {
      ok: true,
      taskId,
      status: latest?.status ?? "unknown",
      sideEffects: latest?.sideEffects ?? [],
    };
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const raw of req) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += buf.length;
    if (total > maxBytes) {
      throw new MeshProtocolError(
        "PAYLOAD_TOO_LARGE",
        `Request body exceeded hard limit of ${maxBytes} bytes.`,
      );
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }
  return JSON.parse(text);
}

function textAndJson(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toolError(err: unknown) {
  return textAndJson(
    {
      error: err instanceof Error ? err.name : "Error",
      message: err instanceof Error ? err.message : String(err),
    },
    true,
  );
}

/**
 * Defense-in-depth fallback: if a remote delegated agent still wrote its main report into
 * its local Antigravity `.gemini/.../brain/.../*.md` artifact directory and only returned a
 * `file:///` link, inline the referenced markdown/text artifact so the caller on another machine
 * receives the actual report content.
 */
export function inlineReferencedLocalBrainArtifacts(summary: string): {
  summary: string;
  inlinedPaths: string[];
} {
  if (!summary || !summary.includes("file://")) {
    return { summary, inlinedPaths: [] };
  }

  const matches = summary.matchAll(/file:\/\/\/([^\s)"'<>#]+?\.(?:md|markdown|txt))/gi);
  const seen = new Set<string>();
  const appendedBlocks: string[] = [];
  const inlinedPaths: string[] = [];

  for (const m of matches) {
    const rawUriPath = m[1];
    if (!rawUriPath) {
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawUriPath);
    } catch {
      decoded = rawUriPath;
    }
    // Windows drive path like C:/Users/... vs POSIX /home/...
    const fsPath = /^[a-zA-Z]:[\\/]/.test(decoded) ? path.normalize(decoded) : path.normalize(`/${decoded}`);
    const normKey = process.platform === "win32" ? fsPath.toLowerCase() : fsPath;
    if (seen.has(normKey)) {
      continue;
    }
    // Restrict strictly to Antigravity's own `.gemini/.../brain/...` artifact directory
    if (!/[\\/]\.gemini[\\/].+[\\/]brain[\\/]/i.test(fsPath)) {
      continue;
    }
    try {
      if (!fs.existsSync(fsPath)) {
        continue;
      }
      const stat = fs.statSync(fsPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) {
        continue;
      }
      const content = fs.readFileSync(fsPath, "utf8").trim();
      if (!content) {
        continue;
      }
      seen.add(normKey);
      inlinedPaths.push(fsPath);
      appendedBlocks.push(`\n\n---\n### [Inlined Remote Artifact: ${path.basename(fsPath)}]\n\n${content}`);
    } catch {
      // non-fatal
    }
  }

  if (appendedBlocks.length === 0) {
    return { summary, inlinedPaths: [] };
  }

  return {
    summary: `${summary}${appendedBlocks.join("")}`,
    inlinedPaths,
  };
}
