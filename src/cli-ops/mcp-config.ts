import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "../types.js";

export interface AgyMcpConfigFile {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Safely adds or updates a `peer-<nodeId>` entry in official agy's `mcp_config.json`.
 * Always writes a `.bak` backup before modifying and preserves all existing MCP server entries.
 */
export function upsertPeerInAgyMcpConfig(params: {
  mcpConfigPath: string;
  peerNodeId: string;
  cliScriptPath: string;
  nodeExecutable?: string;
}): { mcpConfigPath: string; backupPath?: string; entryName: string } {
  const dir = path.dirname(params.mcpConfigPath);
  fs.mkdirSync(dir, { recursive: true });

  let existing: AgyMcpConfigFile = {};
  let backupPath: string | undefined;

  if (fs.existsSync(params.mcpConfigPath)) {
    const raw = fs.readFileSync(params.mcpConfigPath, "utf8");
    backupPath = `${params.mcpConfigPath}.bak`;
    fs.copyFileSync(params.mcpConfigPath, backupPath);
    if (raw.trim().length > 0) {
      existing = JSON.parse(raw) as AgyMcpConfigFile;
    }
  }

  const servers =
    existing.mcpServers && typeof existing.mcpServers === "object"
      ? { ...existing.mcpServers }
      : {};

  const entryName = `peer-${params.peerNodeId}`;
  servers[entryName] = {
    command: params.nodeExecutable ?? process.execPath,
    args: [path.resolve(params.cliScriptPath), "peer", "--peer", params.peerNodeId],
    timeoutSeconds: LIMITS.PEER_MCP_TIMEOUT_SECONDS,
  };

  const next: AgyMcpConfigFile = {
    ...existing,
    mcpServers: servers,
  };

  const tmpPath = `${params.mcpConfigPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, params.mcpConfigPath);

  return { mcpConfigPath: params.mcpConfigPath, backupPath, entryName };
}

export function removePeerFromAgyMcpConfig(params: {
  mcpConfigPath: string;
  peerNodeId: string;
}): boolean {
  if (!fs.existsSync(params.mcpConfigPath)) {
    return false;
  }
  const raw = fs.readFileSync(params.mcpConfigPath, "utf8");
  if (raw.trim().length === 0) {
    return false;
  }
  const existing = JSON.parse(raw) as AgyMcpConfigFile;
  const entryName = `peer-${params.peerNodeId}`;
  if (!existing.mcpServers || !(entryName in existing.mcpServers)) {
    return false;
  }

  fs.copyFileSync(params.mcpConfigPath, `${params.mcpConfigPath}.bak`);
  delete existing.mcpServers[entryName];

  const tmpPath = `${params.mcpConfigPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, params.mcpConfigPath);
  return true;
}
