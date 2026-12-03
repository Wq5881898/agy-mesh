#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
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
import { getAgyMeshPaths } from "./config/paths.js";
import { loadNodeConfig } from "./config/store.js";
import { MeshServer } from "./mesh-server/index.js";
import { startPeerStdioProxy } from "./peer-client/index.js";
import type { WorkspaceDefinition } from "./types.js";

const VERSION = "0.2.0";
const THIS_CLI_PATH = fileURLToPath(import.meta.url);

function printHelp(): void {
  console.log(`agy-mesh v${VERSION} — Bidirectional thin MCP/ACP mesh for official agy over Tailscale

Usage:
  agy-mesh <command> [options]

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
  peer --peer <node-id> [--root-task <id> --parent-task <id> --ancestors <a,b> --deadline <ms>]
      Run stdio MCP client bridge (invoked automatically by official agy)
  status
      Print 1-second online/busy snapshot of local node and all paired peers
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

    // 4. Import manual pairing string
    if (sub === "add") {
      const pairStr = args[2];
      if (!pairStr) {
        throw new Error("Usage: agy-mesh pair add <agy-pair-v1:...>");
      }
      const res = addPeerFromPairingString({
        pairingString: pairStr,
        cliScriptPath: path.resolve(THIS_CLI_PATH),
        skipMcpConfig: args.includes("--no-mcp-config"),
      });
      console.log(`Added peer "${res.peerNodeId}" (${res.peerUrl})`);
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

  if (cmd === "status") {
    const snapshots = await collectMeshStatus();
    console.log(formatStatusTable(snapshots));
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
