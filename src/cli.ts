#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setPeerAlias } from "./cli-ops/alias.js";
import { discoverTailscaleMeshNodes, formatDiscoveredTable } from "./cli-ops/discover.js";
import { formatDoctorReport, runDoctor } from "./cli-ops/doctor.js";
import { parseWorkspaceSpec, runInit } from "./cli-ops/init.js";
import { collectMeshStatus, formatStatusTable, runTopTui } from "./cli-ops/monitor.js";
import {
  addPeerFromPairingString,
  issuePairingForCaller,
  pairOverSsh,
  pairWithRemoteCode,
} from "./cli-ops/pair.js";
import { runPeerPreInvocationHookCli } from "./cli-ops/peer-hook.js";
import {
  getServiceStatus,
  installService,
  restartService,
  startService,
  stopService,
  uninstallService,
} from "./cli-ops/service.js";
import { runUp } from "./cli-ops/up.js";
import { watchRemoteTask } from "./cli-ops/watch.js";
import { getAgyMeshPaths } from "./config/paths.js";
import { loadNodeConfig } from "./config/store.js";
import { MeshServer } from "./mesh-server/index.js";
import { startPeerStdioProxy } from "./peer-client/index.js";
import { startMeshRouterStdioProxy } from "./peer-client/router.js";
import type { WorkspaceDefinition } from "./types.js";

const VERSION = "0.2.0";
const THIS_CLI_PATH = fileURLToPath(import.meta.url);

function printHelp(): void {
  console.log(`agy-mesh v${VERSION} — Bidirectional thin MCP/ACP mesh for official agy over Tailscale

Usage:
  agy-mesh <command> [options]

Quick Start (Zero-Key Full-Mesh Auto-Join):
  up     [--name <id>] [--port <n>] [--no-service]
      One-command setup: auto-init, install/start persistent logon service, and auto-pair with all same-owner Tailscale peers

Service Management (Windows Session 1 Scheduled Task / Linux systemd --user):
  service <install|start|stop|restart|status|uninstall>
      Manage persistent auto-start background agy-mesh serve

Setup & Discovery:
  doctor [--port <n>] [--capture-test]
      Run 6 environment health checks (Node, agy, agy acp, Tailscale, screenshot, port)
  init   [--name <id>] [--port <n>] [--bind <ip>] [--workspace <id>=<path>[:access]]
      Initialize local node configuration
  discover [--port <n>]
      Discover agy-mesh nodes in your Tailscale network

Pairing (all generate per-caller independent Bearer access tokens):
  pair --ssh <ssh-host> [--remote-cmd <path>]
      One-command automatic bidirectional pairing over existing SSH
  pair --accept [--ttl <seconds>]
      Start temporary 60s pairing window displaying a 6-digit one-time PIN
  pair <host-or-ip> --code <6-digits> [--port <n>]
      Complete bidirectional pairing against a node running "pair --accept"
  pair create --for <caller-node-id> [--raw]
      Issue a one-line pairing string for a specific peer
  pair add <agy-pair-v1:...>
      Import a peer's pairing string and register it in official agy mcp_config.json

Runtime & Monitoring:
  serve [--no-ui] [--accept-pair]
      Start bidirectional Streamable HTTP MCP server + /health + /status + 127.0.0.1/ui
  router
      Run unified dynamic MCP router over stdio (registered once as "agy-mesh" in mcp_config.json)
  peer-hook
      Run zero-LLM PreInvocation hook handler for instant /peer listing & validation (hooks.json)
  peer --peer <node-id> [--root-task <id> --parent-task <id> --ancestors <a,b> --deadline <ms>]
      Run single-peer stdio MCP client bridge (used for scoped reverse callbacks in ACP tasks)
  status
      Print 1-second online/busy snapshot of local node and all paired peers
  watch --peer <node-id> --task <task-id> [--wait <seconds>]
      Passive 5-minute long-poll watcher (0 tokens, <1s instant wakeup on completion or quota_exhausted alert)
  top
      Launch real-time terminal TUI monitor with live host_ops audit stream
  version
      Print version
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function getAllFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length && args[i + 1]) {
      values.push(args[i + 1]!);
    }
  }
  return values;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "version" || cmd === "-v" || cmd === "--version") {
    console.log(`agy-mesh v${VERSION}`);
    return;
  }

  if (cmd === "up") {
    const nodeId = getFlagValue(args, "--name");
    const portStr = getFlagValue(args, "--port");
    const bindHost = getFlagValue(args, "--bind");
    const agyPath = getFlagValue(args, "--agy");
    const noService = args.includes("--no-service");

    const res = await runUp({
      nodeId,
      port: portStr ? Number.parseInt(portStr, 10) : undefined,
      bindHost,
      agyPath,
      noService,
      cliScriptPath: path.resolve(THIS_CLI_PATH),
    });

    console.log(`[agy-mesh] Node "${res.config.nodeId}" is up (${res.config.bindHost}:${res.config.port})`);
    console.log(`  Config   : ${res.configFile}${res.initializedNew ? " (newly created)" : ""}`);
    console.log(`  AutoJoin : enabled (same-Tailscale-owner zero-key mesh)`);
    console.log(
      `  Policy   : allowAnyWorkspace=${Boolean(res.config.allowAnyWorkspace)}, autoApproveAllPermissions=${Boolean(res.config.autoApproveAllPermissions)}`,
    );
    console.log(`  MCP      : unified router "agy-mesh" -> ${res.mcpRouterRegistered}`);
    console.log(
      `  Skills   : /peer${res.peerSkillAliases.length > 0 ? `, ${res.peerSkillAliases.join(", ")}` : ""} -> ${res.peerSkillInstalled}`,
    );
    console.log(`  Hook     : agy-mesh-peer (PreInvocation) -> ${res.peerHookInstalled}`);
    if (res.firewall.status === "created" || res.firewall.status === "ok") {
      console.log(`  Firewall : ${res.firewall.detail}`);
    } else if (res.firewall.status === "needs_admin") {
      console.log(`  Firewall : [WARN] ${res.firewall.detail}`);
      if (res.firewall.hintCommand) {
        console.log(`             Run in elevated PowerShell: ${res.firewall.hintCommand}`);
      }
    }
    if (res.serviceDetail) {
      console.log(`  Service  : ${res.serviceDetail} (${res.serviceHealthy ? "HEALTHY" : "STARTING"})`);
    }

    const newlyPaired = res.reconcileOutcomes.filter((o) => o.status === "paired");
    if (newlyPaired.length > 0) {
      console.log("");
      for (const p of newlyPaired) {
        console.log(`  [AUTO-JOINED] "${p.peerNodeId}" (${p.targetUrl})`);
      }
    } else if (res.config.peers.length === 0) {
      console.log("");
      console.log("  No other agy-mesh nodes found online yet. Staying discoverable (autoJoin=true).");
      console.log("  Run \"agy-mesh up\" on any other machine in your Tailnet to auto-connect.");
    }

    console.log("");
    console.log(res.statusTable);
    return;
  }

  if (cmd === "service") {
    const action = args[1];
    const ctx = { cliScriptPath: path.resolve(THIS_CLI_PATH) };

    if (action === "install") {
      const r = await installService(ctx);
      console.log(r.detail);
      console.log(`  Log file: ${r.logFile}`);
      return;
    }
    if (action === "start") {
      const r = await startService(ctx);
      console.log(`Service started (${r.healthy ? "HEALTHY" : "UNHEALTHY"})${r.endpoint ? ` -> ${r.endpoint}` : ""}`);
      if (!r.healthy) {
        process.exitCode = 1;
      }
      return;
    }
    if (action === "stop") {
      await stopService(ctx);
      console.log("Service stopped.");
      return;
    }
    if (action === "restart") {
      const r = await restartService(ctx);
      console.log(`Service restarted (${r.healthy ? "HEALTHY" : "UNHEALTHY"})${r.endpoint ? ` -> ${r.endpoint}` : ""}`);
      if (!r.healthy) {
        process.exitCode = 1;
      }
      return;
    }
    if (action === "uninstall") {
      const msg = await uninstallService(ctx);
      console.log(msg);
      return;
    }
    if (action === "status" || !action) {
      const st = await getServiceStatus(ctx);
      console.log(`Platform : ${st.platform}`);
      console.log(`Installed: ${st.installed}`);
      console.log(`Running  : ${st.running}`);
      console.log(`Healthy  : ${st.healthy}`);
      if (st.pid !== undefined) {
        console.log(`PID      : ${st.pid}${st.sessionId !== undefined ? ` (Session ${st.sessionId})` : ""}`);
      }
      console.log(`Log file : ${st.logFile}`);
      console.log(`Detail   : ${st.detail}`);
      return;
    }
    throw new Error('Usage: agy-mesh service <install|start|stop|restart|status|uninstall>');
  }

  if (cmd === "doctor") {
    const portStr = getFlagValue(args, "--port");
    const port = portStr ? Number.parseInt(portStr, 10) : undefined;
    const captureTest = args.includes("--capture-test");
    const report = await runDoctor({ port, captureTest });
    console.log(formatDoctorReport(report));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "init") {
    const nodeId = getFlagValue(args, "--name");
    const portStr = getFlagValue(args, "--port");
    const bindHost = getFlagValue(args, "--bind");
    const agyPath = getFlagValue(args, "--agy");
    const wsSpecs = getAllFlagValues(args, "--workspace");
    const workspaces: WorkspaceDefinition[] = wsSpecs.map(parseWorkspaceSpec);

    const { configFile, config } = await runInit({
      nodeId,
      port: portStr ? Number.parseInt(portStr, 10) : undefined,
      bindHost,
      agyPath,
      workspaces,
    });
    console.log(`Initialized agy-mesh node "${config.nodeId}"`);
    console.log(`  Config : ${configFile}`);
    console.log(`  Bind   : ${config.bindHost}:${config.port}`);
    console.log(`  agy    : ${config.agyPath}`);
    console.log(`  Spaces : ${config.workspaces.length}`);
    return;
  }

  if (cmd === "discover") {
    const portStr = getFlagValue(args, "--port");
    const port = portStr ? Number.parseInt(portStr, 10) : 8765;
    const nodes = await discoverTailscaleMeshNodes(port);
    console.log(formatDiscoveredTable(nodes));
    return;
  }

  if (cmd === "serve") {
    const paths = getAgyMeshPaths();
    const config = loadNodeConfig(paths.configFile);
    const server = new MeshServer(config, {
      configFile: paths.configFile,
      stateDir: paths.stateDir,
      cliScriptPath: path.resolve(THIS_CLI_PATH),
      enableUi: !args.includes("--no-ui"),
      updateAgyMcpConfigOnPair: true,
    });

    const addr = await server.start();
    console.log(`[agy-mesh] Serving node "${config.nodeId}"`);
    console.log(`  MCP Endpoint : http://${addr.host}:${addr.port}/mcp`);
    console.log(`  Health Check : http://${addr.host}:${addr.port}/health`);
    if (addr.uiUrl) {
      console.log(`  Local Web UI : ${addr.uiUrl} (127.0.0.1 only)`);
    }

    if (args.includes("--accept-pair")) {
      const ttlStr = getFlagValue(args, "--ttl");
      const ttl = ttlStr ? Number.parseInt(ttlStr, 10) : 60;
      const win = server.openPairingWindow(ttl);
      console.log(`  Pairing PIN  : ${win.code} (valid for ${ttl}s)`);
    }

    let shuttingDown = false;
    const shutdown = (signal: NodeJS.Signals): void => {
      if (shuttingDown) {
        console.log(`\n[agy-mesh] Received second ${signal}; forcing immediate exit.`);
        process.exit(130);
      }
      shuttingDown = true;
      console.log("\n[agy-mesh] Shutting down...");
      const forceTimer = setTimeout(() => {
        console.error("[agy-mesh] Shutdown timed out; forcing exit.");
        process.exit(0);
      }, 5000);
      forceTimer.unref();

      void server
        .stop()
        .catch((err: unknown) => {
          console.error(
            `[agy-mesh] Error during shutdown: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return;
  }

  if (cmd === "router") {
    const paths = getAgyMeshPaths();
    await startMeshRouterStdioProxy({ configFile: paths.configFile });
    return;
  }

  if (cmd === "peer-hook") {
    const paths = getAgyMeshPaths();
    await runPeerPreInvocationHookCli(paths.configFile);
    return;
  }

  if (cmd === "peer") {
    const peerId = getFlagValue(args, "--peer");
    if (!peerId) {
      throw new Error('Missing required flag: --peer <node-id>');
    }
    const paths = getAgyMeshPaths();
    const config = loadNodeConfig(paths.configFile);
    const peer = config.peers.find((p) => p.nodeId === peerId);
    if (!peer) {
      throw new Error(`Unknown peer "${peerId}". Run "agy-mesh pair" first.`);
    }

    const rootTaskId = getFlagValue(args, "--root-task");
    const parentTaskId = getFlagValue(args, "--parent-task");
    const ancestorsStr = getFlagValue(args, "--ancestors");
    const deadlineStr = getFlagValue(args, "--deadline");
    const maxDepthStr = getFlagValue(args, "--max-depth");

    await startPeerStdioProxy({
      selfNodeId: config.nodeId,
      peer,
      chainArgs: {
        rootTaskId,
        parentTaskId,
        ancestors: ancestorsStr ? ancestorsStr.split(",").filter(Boolean) : undefined,
        deadlineEpochMs: deadlineStr ? Number.parseInt(deadlineStr, 10) : undefined,
        maxDepth: maxDepthStr ? Number.parseInt(maxDepthStr, 10) : undefined,
        defaultTimeoutSeconds: config.defaultTaskTimeoutSeconds,
      },
    });
    return;
  }

  if (cmd === "pair") {
    const sub = args[1];

    // 1. One-command SSH bidirectional pairing
    const sshHost = getFlagValue(args, "--ssh");
    if (sshHost) {
      const remoteCmd = getFlagValue(args, "--remote-cmd");
      const res = await pairOverSsh({
        sshHost,
        remoteAgyMeshCmd: remoteCmd,
        cliScriptPath: path.resolve(THIS_CLI_PATH),
      });
      console.log(`Paired bidirectionally over SSH with "${res.remoteNodeId}" (${res.remoteUrl})`);
      if (res.mcpEntry) {
        console.log(`  Registered in agy MCP config: ${res.mcpEntry}`);
      }
      return;
    }

    // 2. Temporary 6-digit PIN acceptor mode
    if (args.includes("--accept")) {
      const ttlStr = getFlagValue(args, "--ttl");
      const ttl = ttlStr ? Number.parseInt(ttlStr, 10) : 60;
      const paths = getAgyMeshPaths();
      const config = loadNodeConfig(paths.configFile);
      const server = new MeshServer(config, {
        configFile: paths.configFile,
        stateDir: paths.stateDir,
        cliScriptPath: path.resolve(THIS_CLI_PATH),
        enableUi: false,
        updateAgyMcpConfigOnPair: true,
      });
      const addr = await server.start();
      const win = server.openPairingWindow(ttl);
      console.log(`Pairing window OPEN on ${addr.host}:${addr.port} for ${ttl}s`);
      console.log(`Run on the other node:`);
      console.log(`  agy-mesh pair ${addr.host} --port ${addr.port} --code ${win.code}`);
      await new Promise((r) => setTimeout(r, (ttl + 2) * 1000));
      await server.stop();
      console.log("Pairing window closed.");
      return;
    }

    // 3. Issue manual pairing string
    if (sub === "create") {
      const callerId = getFlagValue(args, "--for");
      if (!callerId) {
        throw new Error('Usage: agy-mesh pair create --for <caller-node-id> [--raw]');
      }
      const res = issuePairingForCaller({ callerNodeId: callerId });
      if (args.includes("--raw")) {
        console.log(res.pairingString);
      } else {
        console.log(`Issued access token for "${callerId}". Run on "${callerId}":`);
        console.log(`  agy-mesh pair add ${res.pairingString}`);
      }
      return;
    }

    // 4. Import manual pairing string (with optional --url override and JIT --ssh-tunnel)
    if (sub === "add") {
      const pairStr = args[2];
      if (!pairStr) {
        throw new Error(
          "Usage: agy-mesh pair add <agy-pair-v1:...> [--url <http://...>] [--ssh-tunnel <user@host> --local-port <n> [--remote-port <n>] [--reverse-port <n>] [--ssh-port <n>]]",
        );
      }
      const urlOverride = getFlagValue(args, "--url");
      const sshTarget = getFlagValue(args, "--ssh-tunnel");
      const localPortStr = getFlagValue(args, "--local-port");
      const remotePortStr = getFlagValue(args, "--remote-port");
      const reversePortStr = getFlagValue(args, "--reverse-port");
      const sshPortStr = getFlagValue(args, "--ssh-port");

      const sshTunnel = sshTarget
        ? {
            sshTarget,
            localPort: localPortStr ? Number.parseInt(localPortStr, 10) : 18765,
            remotePort: remotePortStr ? Number.parseInt(remotePortStr, 10) : 8765,
            reversePort: reversePortStr ? Number.parseInt(reversePortStr, 10) : undefined,
            sshPort: sshPortStr ? Number.parseInt(sshPortStr, 10) : undefined,
          }
        : undefined;

      const resolvedUrl =
        urlOverride || (sshTunnel ? `http://127.0.0.1:${sshTunnel.localPort}/mcp` : undefined);

      const res = addPeerFromPairingString({
        pairingString: pairStr,
        cliScriptPath: path.resolve(THIS_CLI_PATH),
        skipMcpConfig: args.includes("--no-mcp-config"),
        urlOverride: resolvedUrl,
        sshTunnel,
      });
      console.log(`Added peer "${res.peerNodeId}" (${res.peerUrl})`);
      if (sshTunnel) {
        console.log(
          `  SSH Tunnel: JIT on-demand via ${sshTunnel.sshTarget} (-L 127.0.0.1:${sshTunnel.localPort}->${sshTunnel.remotePort ?? 8765}${sshTunnel.reversePort ? `, -R 127.0.0.1:${sshTunnel.reversePort}` : ""})`,
        );
      }
      if (res.mcpEntry) {
        console.log(`  Registered in agy MCP config: ${res.mcpEntry}`);
      }
      return;
    }

    // 5. Connect to a node running `pair --accept` with 6-digit PIN
    const code = getFlagValue(args, "--code");
    if (sub && !sub.startsWith("--") && code) {
      const portStr = getFlagValue(args, "--port");
      const port = portStr ? Number.parseInt(portStr, 10) : 8765;
      const res = await pairWithRemoteCode({
        targetHost: sub,
        port,
        code,
        cliScriptPath: path.resolve(THIS_CLI_PATH),
        skipMcpConfig: args.includes("--no-mcp-config"),
      });
      console.log(`Bidirectional PIN pairing succeeded with "${res.peerNodeId}" (${res.peerUrl})`);
      if (res.mcpEntry) {
        console.log(`  Registered in agy MCP config: ${res.mcpEntry}`);
      }
      return;
    }

    throw new Error('Invalid pair arguments. Run "agy-mesh --help" for pair usage.');
  }

  if (cmd === "alias") {
    // agy-mesh alias <peer> <short-name> | agy-mesh alias <peer> --clear
    const peerRef = args[1];
    const clear = args.includes("--clear");
    const shortName = args[2] && !args[2].startsWith("--") ? args[2] : undefined;
    if (!peerRef || (!clear && !shortName)) {
      throw new Error("Usage: agy-mesh alias <peer> <short-name> [--no-restart]  |  agy-mesh alias <peer> --clear");
    }
    const res = setPeerAlias({
      peer: peerRef,
      alias: clear ? null : shortName!,
      cliScriptPath: path.resolve(THIS_CLI_PATH),
    });
    console.log(
      res.alias
        ? `Peer "${res.nodeId}" is now also known as "${res.alias}" (skill: /peer-${res.alias.toLowerCase()}).`
        : `Alias cleared for peer "${res.nodeId}".`,
    );
    console.log(`Skills: ${res.skills.map((s) => `/${s}`).join(", ")}${res.removedSkills.length ? ` (removed: ${res.removedSkills.join(", ")})` : ""}`);
    if (!args.includes("--no-restart")) {
      const snaps = await collectMeshStatus();
      const self = snaps.find((s) => s.self);
      if (self && self.activeTasks > 0) {
        console.log(`Local daemon is busy (${self.activeTasks} active task(s)); NOT restarting. Run "agy-mesh service restart" when idle to apply the alias to the running daemon.`);
      } else {
        const r = await restartService({ cliScriptPath: path.resolve(THIS_CLI_PATH) });
        console.log(`Daemon restarted (${r.healthy ? "HEALTHY" : "UNHEALTHY"}).`);
      }
    }
    return;
  }

  if (cmd === "status") {
    const snapshots = await collectMeshStatus();
    console.log(formatStatusTable(snapshots));
    return;
  }

  if (cmd === "watch") {
    const peerId = getFlagValue(args, "--peer");
    const taskId = getFlagValue(args, "--task");
    if (!peerId || !taskId) {
      throw new Error("Usage: agy-mesh watch --peer <node-id> --task <task-id> [--wait <seconds>]");
    }
    const waitStr = getFlagValue(args, "--wait");
    const waitSeconds = waitStr ? Number.parseInt(waitStr, 10) : undefined;
    const result = await watchRemoteTask({ peerNodeId: peerId, taskId, waitSeconds });
    console.log(result.formattedMessage);
    process.exitCode = result.exitCode;
    return;
  }

  if (cmd === "top") {
    await runTopTui();
    return;
  }

  console.error(`Unknown command: "${cmd}". Run "agy-mesh --help" for usage.`);
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
