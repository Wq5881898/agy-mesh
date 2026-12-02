#!/usr/bin/env node
import { formatDiscoveredTable, discoverTailscaleMeshNodes } from "./cli-ops/discover.js";
import { formatDoctorReport, runDoctor } from "./cli-ops/doctor.js";
import { parseWorkspaceSpec, runInit } from "./cli-ops/init.js";
import type { WorkspaceDefinition } from "./types.js";

const VERSION = "0.2.0";

function printHelp(): void {
  console.log(`agy-mesh v${VERSION} — Bidirectional thin MCP/ACP mesh for official agy over Tailscale

Usage:
  agy-mesh <command> [options]

Stage 1 commands (available now):
  doctor [--port <n>] [--capture-test]   Run environment health checks (Node, agy, acp, Tailscale, screenshot, port)
  init   [--name <id>] [--port <n>] [--workspace <id>=<path>[:access]]
                                         Initialize local node configuration
  discover [--port <n>]                  Discover agy-mesh nodes in your Tailscale network
  version                                Print version

Stage 2 commands (scheduled next):
  serve                                  Start bidirectional MCP server + /health + /status + 127.0.0.1/ui
  peer --peer <id> [chain flags]         Run stdio MCP client bridge for official agy
  pair [--ssh <host> | --accept | <node> --code <6-digits>]
                                         Pair two nodes with independent Bearer access tokens
  status / top                           Monitor peer online status, active tasks, and live audit stream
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

  if (["serve", "peer", "pair", "status", "top"].includes(cmd)) {
    console.error(`Command "${cmd}" is planned for Stage 2. Run "agy-mesh doctor" or "agy-mesh --help".`);
    process.exitCode = 2;
    return;
  }

  console.error(`Unknown command: "${cmd}". Run "agy-mesh --help" for usage.`);
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
