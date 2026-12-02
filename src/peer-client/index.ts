import crypto from "node:crypto";
import type { CallChainContext } from "../types.js";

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
  const defaultDeadline = nowMs + (args.defaultTimeoutSeconds ?? 900) * 1000;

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
