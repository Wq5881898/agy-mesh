import fs from "node:fs";
import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig, saveNodeConfig } from "../config/store.js";
import { LIMITS, type NodeConfig } from "../types.js";
import type { AutoJoinOutcome } from "./auto-mesh.js";
import { runInit } from "./init.js";
import {
  syncPeerSkillsInAgyConfig,
  upsertPeerHookInAgyConfig,
  upsertUnifiedRouterInAgyMcpConfig,
} from "./mcp-config.js";
import { collectMeshStatus, formatStatusTable } from "./monitor.js";
import {
  ensureWindowsTailscaleFirewall,
  installService,
  restartService,
  type FirewallCheckResult,
} from "./service.js";

export interface UpOptions {
  nodeId?: string;
  port?: number;
  bindHost?: string;
  agyPath?: string;
  noService?: boolean;
  cliScriptPath: string;
  configDir?: string;
  stateDir?: string;
}

export interface UpResult {
  configFile: string;
  config: NodeConfig;
  initializedNew: boolean;
  mcpRouterRegistered: string;
  peerSkillInstalled: string;
  peerSkillAliases: string[];
  peerHookInstalled: string;
  firewall: FirewallCheckResult;
  serviceDetail?: string;
  serviceHealthy?: boolean;
  reconcileOutcomes: AutoJoinOutcome[];
  statusTable: string;
}

async function triggerDaemonAutoReconcile(config: NodeConfig): Promise<AutoJoinOutcome[]> {
  const isLoopback = config.bindHost === "127.0.0.1" || config.bindHost === "localhost";
  const uiPort = isLoopback ? config.port : (config.uiPort ?? config.port + 1);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`http://127.0.0.1:${uiPort}/api/reconcile-auto-mesh`, {
      method: "POST",
      signal: ctrl.signal,
    });
    if (!res.ok) {
      return [];
    }
    const body = (await res.json()) as { outcomes?: AutoJoinOutcome[] };
    return Array.isArray(body.outcomes) ? body.outcomes : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Zero-key one-command node bring-up:
 *   1. Auto-initialize config.json (or preserve existing config) and enable `autoJoin: true`.
 *   2. Ensure Windows Tailscale firewall rule when possible.
 *   3. Install & start persistent logon service (Windows Session 1 Scheduled Task / Linux systemd --user).
 *   4. Immediately scan same-owner Tailscale peers and establish bidirectional full-mesh pairings.
 *   5. Print full mesh status table.
 */
export async function runUp(options: UpOptions): Promise<UpResult> {
  const paths = getAgyMeshPaths({ configDir: options.configDir, stateDir: options.stateDir });
  let config: NodeConfig;
  let initializedNew = false;

  if (fs.existsSync(paths.configFile)) {
    config = loadNodeConfig(paths.configFile);
    let dirty = false;
    if (!config.autoJoin) {
      config.autoJoin = true;
      dirty = true;
    }
    if (config.allowAnyWorkspace === undefined) {
      config.allowAnyWorkspace = true;
      dirty = true;
    }
    if (config.autoApproveAllPermissions === undefined) {
      config.autoApproveAllPermissions = true;
      dirty = true;
    }
    if (config.watchdogIdleSeconds === 300) {
      config.watchdogIdleSeconds = LIMITS.DEFAULT_WATCHDOG_IDLE_SECONDS;
      dirty = true;
    }
    if (options.nodeId && options.nodeId !== config.nodeId) {
      config.nodeId = options.nodeId;
      dirty = true;
    }
    if (options.port && options.port !== config.port) {
      config.port = options.port;
      dirty = true;
    }
    if (dirty) {
      saveNodeConfig(paths.configFile, config);
    }
  } else {
    const initRes = await runInit({
      nodeId: options.nodeId,
      port: options.port,
      bindHost: options.bindHost,
      agyPath: options.agyPath,
      configDir: options.configDir,
    });
    config = initRes.config;
    config.autoJoin = true;
    config.allowAnyWorkspace = true;
    config.autoApproveAllPermissions = true;
    saveNodeConfig(initRes.configFile, config);
    initializedNew = true;
  }

  const mcpRes = upsertUnifiedRouterInAgyMcpConfig({
    mcpConfigPath: paths.agyGlobalMcpConfig,
    cliScriptPath: options.cliScriptPath,
    removeLegacyPeerEntries: true,
  });
  let skillRes = syncPeerSkillsInAgyConfig({
    skillsDir: paths.agyGlobalSkillsDir,
    peers: config.peers,
    cliScriptPath: options.cliScriptPath,
  });
  const hookRes = upsertPeerHookInAgyConfig({
    hooksFile: paths.agyGlobalHooksFile,
    cliScriptPath: options.cliScriptPath,
  });

  const firewall = await ensureWindowsTailscaleFirewall(config.port);

  let serviceDetail: string | undefined;
  let serviceHealthy: boolean | undefined;
  let reconcileOutcomes: AutoJoinOutcome[] = [];

  if (!options.noService) {
    const installed = await installService({
      cliScriptPath: options.cliScriptPath,
      configDir: options.configDir,
      stateDir: options.stateDir,
    });
    serviceDetail = installed.detail;
    const started = await restartService({
      cliScriptPath: options.cliScriptPath,
      configDir: options.configDir,
      stateDir: options.stateDir,
    });
    serviceHealthy = started.healthy;
    if (started.healthy) {
      reconcileOutcomes = await triggerDaemonAutoReconcile(config);
      if (fs.existsSync(paths.configFile)) {
        config = loadNodeConfig(paths.configFile);
        skillRes = syncPeerSkillsInAgyConfig({
          skillsDir: paths.agyGlobalSkillsDir,
          peers: config.peers,
          cliScriptPath: options.cliScriptPath,
        });
      }
    }
  }

  const snapshots = await collectMeshStatus(options.configDir);
  const statusTable = formatStatusTable(snapshots);

  return {
    configFile: paths.configFile,
    config,
    initializedNew,
    mcpRouterRegistered: mcpRes.mcpConfigPath,
    peerSkillInstalled: skillRes.baseSkillFile,
    peerSkillAliases: skillRes.peerSkills.map((p) => `/${p.skillName}`),
    peerHookInstalled: hookRes.hooksFile,
    firewall,
    serviceDetail,
    serviceHealthy,
    reconcileOutcomes,
    statusTable,
  };
}
