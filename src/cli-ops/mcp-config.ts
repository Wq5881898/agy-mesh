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

/**
 * Registers the single permanent unified dynamic router MCP (`agy-mesh`) in official agy's
 * `mcp_config.json`. Because this server reloads `config.json` live on every call, adding new
 * machines to the mesh NEVER requires modifying `mcp_config.json` or restarting open agy windows.
 */
export function upsertUnifiedRouterInAgyMcpConfig(params: {
  mcpConfigPath: string;
  cliScriptPath: string;
  nodeExecutable?: string;
  removeLegacyPeerEntries?: boolean;
}): {
  mcpConfigPath: string;
  changed: boolean;
  removedLegacyEntries: string[];
} {
  const dir = path.dirname(params.mcpConfigPath);
  fs.mkdirSync(dir, { recursive: true });

  let existing: AgyMcpConfigFile = {};
  if (fs.existsSync(params.mcpConfigPath)) {
    const raw = fs.readFileSync(params.mcpConfigPath, "utf8");
    if (raw.trim().length > 0) {
      existing = JSON.parse(raw) as AgyMcpConfigFile;
    }
  }

  const prevServers =
    existing.mcpServers && typeof existing.mcpServers === "object"
      ? { ...(existing.mcpServers as Record<string, unknown>) }
      : {};
  const nextServers: Record<string, unknown> = { ...prevServers };

  const removedLegacyEntries: string[] = [];
  if (params.removeLegacyPeerEntries ?? true) {
    for (const [name, entry] of Object.entries(nextServers)) {
      if (!name.startsWith("peer-") || !entry || typeof entry !== "object") {
        continue;
      }
      const args = (entry as { args?: unknown }).args;
      const isAgyMeshLegacyPeer =
        Array.isArray(args) &&
        args.some((a) => typeof a === "string" && a.includes("agy-mesh")) &&
        args.includes("peer") &&
        args.includes("--peer");
      if (isAgyMeshLegacyPeer) {
        delete nextServers[name];
        removedLegacyEntries.push(name);
      }
    }
  }

  const desiredEntry = {
    command: params.nodeExecutable ?? process.execPath,
    args: [path.resolve(params.cliScriptPath), "router"],
    timeoutSeconds: LIMITS.PEER_MCP_TIMEOUT_SECONDS,
  };
  nextServers["agy-mesh"] = desiredEntry;

  const nextSerialized = `${JSON.stringify({ ...existing, mcpServers: nextServers }, null, 2)}\n`;
  const prevSerialized = fs.existsSync(params.mcpConfigPath)
    ? fs.readFileSync(params.mcpConfigPath, "utf8")
    : "";

  if (prevSerialized === nextSerialized) {
    return { mcpConfigPath: params.mcpConfigPath, changed: false, removedLegacyEntries: [] };
  }

  if (fs.existsSync(params.mcpConfigPath)) {
    fs.copyFileSync(params.mcpConfigPath, `${params.mcpConfigPath}.bak`);
  }
  const tmpPath = `${params.mcpConfigPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, nextSerialized, "utf8");
  fs.renameSync(tmpPath, params.mcpConfigPath);

  return { mcpConfigPath: params.mcpConfigPath, changed: true, removedLegacyEntries };
}

export const PEER_SKILL_MARKDOWN = `---
name: peer
description: >-
  Select and delegate tasks to remote machines in the agy-mesh Tailscale network.
  Use when the user invokes \`/peer\`, \`/peer <nodeId> ...\`, or asks to run work,
  inspect files, or execute commands on a remote mesh machine. Validates target
  nodes live via agy-mesh/mesh_peers and prevents accidental cross-node misrouting.
---

# agy-mesh Remote Peer Delegation (\`/peer\`)

## Non-Negotiable Safety & Routing Rules
- **NEVER silently substitute another node.** Every \`nodeId\` is a distinct machine with its own OS and tools. If the user asks for \`218\`, you MUST target \`peer="218"\`. If \`218\` is missing, offline, or MCP tools are unavailable in the current session, **STOP and report clearly** — never silently reroute to another peer.
- **NEVER guess peer names from memory.** Always inspect live peers via \`agy-mesh/mesh_peers\` first.

## Workflow

1. **Discover & Validate Live Peers**:
   - Call \`agy-mesh/mesh_peers\` (reads live \`config.json\` from disk — newly joined nodes appear immediately without restarting this window).
   - If \`agy-mesh\` MCP tools are not mounted in this session, stop and tell the user to open a fresh \`agy\` window (do not silently fall back to another node).

2. **Interactive Selection When Target Is Omitted or Invalid**:
   - If the user invoked \`/peer\` without naming a node, or named a peer that does NOT exactly match any \`nodeId\` returned by \`mesh_peers\`:
     - Use \`ask_question\` (when available) or present a clear selectable list of the real online peers (showing \`nodeId\`, \`os\`, and \`IDLE\`/\`BUSY\`) so the user can choose a validated target before dispatching anything.
   - If the user named an exact valid peer that is currently \`online: false\` (offline) or \`busy: true\`, inform the user of its live status and ask whether to wait or pick another online peer.

3. **Delegate With Exact Peer Parameter**:
   - Call \`agy-mesh/task_submit\` with:
     - \`peer\`: exact validated \`nodeId\` from \`mesh_peers\`
     - \`task\`: clear task instructions
     - \`caller_workspace_id\`: current active local workspace absolute directory path (whenever the remote peer needs to read, grep, edit, or run commands on this machine's project)
     - \`grant_host_ops\`: \`"readonly"\` for reviews/audits, \`"verify"\` for tests/probes, \`"readwrite"\` for code edits
     - \`mode\`: \`"plan"\` for read-only analysis, \`"accept-edits"\` for implementation
     - **Omit \`timeout_seconds\`** unless the user explicitly requested a custom limit (peers default to \`3600s\` + 30s finish-writing grace period).

4. **Poll & Report Concisely**:
   - Poll \`agy-mesh/task_get\` with the same \`peer\` and \`task_id\` until a terminal status (\`completed\`, \`failed\`, \`timed_out\`, \`needs_approval\`, \`cancelled\`).
   - Report the target \`peer\`, \`taskId\`, final status, and verified result.
`;

/**
 * Installs or updates the global `/peer` skill at `~/.gemini/config/skills/peer/SKILL.md`.
 * Does NOT modify `~/.gemini/config/GEMINI.md`.
 */
export function installPeerSkillInAgyConfig(skillsDir: string): {
  skillFile: string;
  changed: boolean;
} {
  const peerSkillDir = path.join(skillsDir, "peer");
  fs.mkdirSync(peerSkillDir, { recursive: true });
  const skillFile = path.join(peerSkillDir, "SKILL.md");

  const existing = fs.existsSync(skillFile) ? fs.readFileSync(skillFile, "utf8") : "";
  if (existing === PEER_SKILL_MARKDOWN) {
    return { skillFile, changed: false };
  }
  const tmpPath = `${skillFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, PEER_SKILL_MARKDOWN, "utf8");
  fs.renameSync(tmpPath, skillFile);
  return { skillFile, changed: true };
}
