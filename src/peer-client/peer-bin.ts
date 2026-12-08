#!/usr/bin/env node
/**
 * Lightweight standalone entrypoint for scoped reverse `peer-<caller>` stdio MCP servers
 * spawned by official `agy acp`.
 *
 * Avoids eagerly importing MeshServer, AcpRunner, @agentclientprotocol/sdk, HostOps, and
 * cli-ops so cold startup stays well under agy acp's ~6.5s MCP preload timeout even on
 * memory-constrained (1GB RAM + Swap) VPS nodes.
 */
import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig } from "../config/store.js";
import { startPeerStdioProxy } from "./index.js";

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const peerId = getFlagValue(args, "--peer");
  if (!peerId) {
    throw new Error("Missing required flag: --peer <node-id>");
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
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
