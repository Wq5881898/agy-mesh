import fs from "node:fs";
import path from "node:path";
import { LIMITS, type PeerDefinition } from "../types.js";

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

export const MANAGED_PEER_SKILL_MARKER = "<!-- agy-mesh:managed-peer-skill -->";

export function renderPeerSkillMarkdown(cliScriptPath?: string): string {
  const watchCmd = cliScriptPath
    ? `node "${path.resolve(cliScriptPath)}" watch`
    : "agy-mesh watch";
  return `---
name: peer
description: >-
  List live agy-mesh nodes (instant via hook) or delegate tasks to a remote machine.
  Type \`/peer-\` and use Up/Down + Tab to autocomplete a specific node (e.g. \`/peer-linux-box\`).
---

${MANAGED_PEER_SKILL_MARKER}
# agy-mesh Remote Peer Delegation (\`/peer\`)

## Non-Negotiable Safety & Routing Rules
- **NEVER silently substitute another node.** Every \`nodeId\` is a distinct machine with its own OS and tools. If the user asks for a specific \`nodeId\`, you MUST target that exact \`peer\`. If it is missing, offline, or MCP tools are unavailable in the current session, **STOP and report clearly** — never silently reroute to another peer.
- **NEVER guess peer names from memory.**
- **Short aliases**: \`mesh_peers\` may list an \`alias\` per node (e.g. \`qc\` for node \`qcalg\`). When the user says "send it to qc", map the alias to that node and pass either the alias or the full \`nodeId\` as \`peer\`; both resolve to the same machine. If the name matches no nodeId or alias, ask — never guess.
- **Hand off the WHOLE block, then stay lean.** Once a task is delegated, do NOT redo, duplicate, or interleave the same read/run/edit work locally. Write a self-contained brief (goal, acceptance criteria, what to report), submit once, wait once (via \`watch\`), then read only the final summary. Do not poll in tight loops or re-read large logs the peer already summarized; ask the peer for a concise report (status, changed files, test results) instead.

## Workflow

1. **Fast Path (Target Already Validated)**:
   - If the user already named a specific valid peer (e.g. \`/peer <nodeId> <task>\` or via \`[agy-mesh peer-hook]\`), call \`agy-mesh/task_submit\` directly with \`peer: "<exact nodeId>"\` in **one turn** (the router strictly validates \`peer\` against live \`config.json\` and rejects unknown peers with \`unknown_peer\`).
2. **Interactive Selection When Target Is Omitted**:
   - If live peers were not already injected by \`peer-hook\`, call \`agy-mesh/mesh_peers\`.
   - Use \`ask_question\` to let the user choose from the real online peers (showing \`nodeId\`, \`os\`, and \`IDLE\`/\`BUSY\`) before dispatching anything.
3. **Delegate With Exact Peer Parameter**:
   - Call \`agy-mesh/task_submit\` with:
     - \`peer\`: exact validated \`nodeId\`
     - \`task\`: clear task instructions
     - \`caller_workspace_id\`: current active local workspace absolute directory path (whenever the remote peer needs to read, grep, edit, or run commands on this machine's project)
     - \`grant_host_ops\`: \`"readonly"\` for reviews/audits, \`"verify"\` for tests/probes, \`"readwrite"\` for code edits
     - \`mode\`: \`"plan"\` for read-only analysis, \`"accept-edits"\` for implementation
     - **Omit \`timeout_seconds\`** unless the user explicitly requested a custom limit (peers default to \`3600s\` + 30s finish-writing grace period).
4. **Wait & Alert Without Blind Timers**:
   - For short tasks (<2 min), poll \`agy-mesh/task_get\` with the same \`peer\` and \`task_id\` until terminal status.
   - For long tasks, **DO NOT sleep on a long \`schedule\` timer** (which would miss early \`quota_exhausted\` or failure stops). Instead, launch \`${watchCmd} --peer <nodeId> --task <taskId>\` as a background \`run_command\` task (5-minute passive long-poll, 0 tokens, wakes you within <1s on completion or \`[ALERT: QUOTA_EXHAUSTED]\`) and end your turn to wait for its completion notification.
   - Once woken up, call \`agy-mesh/task_get(peer, task_id, wait_seconds=0)\` once to retrieve the full output (and auto-unplug any JIT SSH tunnel), then report the target \`peer\`, \`taskId\`, final status, and verified result (or alert the user immediately if \`quota_exhausted\`).
`;
}

export const PEER_SKILL_MARKDOWN = renderPeerSkillMarkdown();

/**
 * Converts a peer `nodeId` into a valid lowercase hyphenated Antigravity skill name
 * (e.g. `linux-box` -> `peer-linux-box`, `win-dev` -> `peer-win-dev`, `Mac_Studio` -> `peer-mac-studio`).
 */
export function toPeerSkillName(nodeId: string): string {
  const slug = nodeId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return `peer-${slug || "node"}`;
}

function extractHostPort(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function renderPerPeerSkillMarkdown(peer: PeerDefinition, cliScriptPath?: string): string {
  const skillName = toPeerSkillName(peer.alias ?? peer.nodeId);
  const aliasLine = peer.alias
    ? `\n  Short name "${peer.alias}" (full nodeId "${peer.nodeId}"): use this skill whenever the user says to dispatch/assign/delegate a task to "${peer.alias}" or "${peer.nodeId}".`
    : "";
  const osLabel = peer.os ?? "unknown";
  const hostPort = extractHostPort(peer.url);
  const watchCmd = cliScriptPath
    ? `node "${path.resolve(cliScriptPath)}" watch`
    : "agy-mesh watch";
  return `---
name: ${skillName}
description: >-
  [${osLabel}] Delegate a task directly to agy-mesh node "${peer.nodeId}" (${hostPort}).
  Hard-locks peer="${peer.nodeId}" with zero cross-node fallback.${aliasLine}
---

${MANAGED_PEER_SKILL_MARKER}
# Direct Delegation to \`${peer.nodeId}\` (\`/${skillName}\`)

- **Hard-locked target**: \`peer="${peer.nodeId}"\` (OS: \`${osLabel}\`, endpoint: \`${hostPort}\`).
- **NEVER substitute another node.** If \`agy-mesh\` MCP is unavailable or \`${peer.nodeId}\` returns an error / is offline, STOP and report clearly.
- **Hand off the WHOLE block, then stay lean**: do NOT redo or interleave the same read/run/edit work locally after delegating. Write a self-contained brief (goal, acceptance criteria, ask for a concise final report), submit once, wait once, read only the final summary.
- **1-turn dispatch**: Call \`agy-mesh/task_submit\` directly with \`peer: "${peer.nodeId}"\` (no redundant pre-flight \`mesh_peers\` call needed).
  - Include \`caller_workspace_id\` (current local workspace absolute path) whenever \`${peer.nodeId}\` needs to inspect or edit files here.
  - Choose \`grant_host_ops\` (\`"readonly"\` / \`"verify"\` / \`"readwrite"\`) and \`mode\` (\`"plan"\` / \`"accept-edits"\`) to match the user's request.
  - **Omit \`timeout_seconds\`** unless the user explicitly requested a custom limit.
- For short tasks, poll \`agy-mesh/task_get\` with \`peer: "${peer.nodeId}"\` until terminal status. For long tasks (>2 min), **DO NOT sleep on a long \`schedule\` timer**; run \`${watchCmd} --peer ${peer.nodeId} --task <taskId>\` in the background (5-min passive long-poll, <1s instant wakeup on completion or \`quota_exhausted\`), then call \`agy-mesh/task_get(peer="${peer.nodeId}", task_id="<taskId>", wait_seconds=0)\` once woken up and report concisely.
`;
}

function writeFileIfChanged(filePath: string, content: string): boolean {
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  if (existing === content) {
    return false;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
  return true;
}

/**
 * Installs or updates the global `/peer` skill at `~/.gemini/config/skills/peer/SKILL.md`.
 * Does NOT modify `~/.gemini/config/GEMINI.md`.
 */
export function installPeerSkillInAgyConfig(
  skillsDir: string,
  cliScriptPath?: string,
): {
  skillFile: string;
  changed: boolean;
} {
  const skillFile = path.join(skillsDir, "peer", "SKILL.md");
  const changed = writeFileIfChanged(skillFile, renderPeerSkillMarkdown(cliScriptPath));
  return { skillFile, changed };
}

/**
 * Synchronizes the global `/peer` skill AND per-peer `/peer-<nodeId>` Tab-completable skills
 * in `~/.gemini/config/skills/` from the live `peers` list.
 *
 * - Enables native zero-LLM Up/Down + Tab completion in official `agy` TUI when typing `/peer`.
 * - Prunes ONLY stale skills previously generated by agy-mesh (identified by `MANAGED_PEER_SKILL_MARKER`);
 *   never touches user-authored skills or `GEMINI.md`.
 */
export function syncPeerSkillsInAgyConfig(params: {
  skillsDir: string;
  peers: PeerDefinition[];
  cliScriptPath?: string;
}): {
  baseSkillFile: string;
  peerSkills: Array<{ nodeId: string; skillName: string; skillFile: string }>;
  removedSkills: string[];
  changed: boolean;
} {
  fs.mkdirSync(params.skillsDir, { recursive: true });
  const baseRes = installPeerSkillInAgyConfig(params.skillsDir, params.cliScriptPath);
  let changed = baseRes.changed;

  const desiredSkillNames = new Set<string>();
  const peerSkills: Array<{ nodeId: string; skillName: string; skillFile: string }> = [];

  for (const peer of params.peers) {
    const skillName = toPeerSkillName(peer.alias ?? peer.nodeId);
    desiredSkillNames.add(skillName);
    const skillFile = path.join(params.skillsDir, skillName, "SKILL.md");
    const content = renderPerPeerSkillMarkdown(peer, params.cliScriptPath);
    if (writeFileIfChanged(skillFile, content)) {
      changed = true;
    }
    peerSkills.push({ nodeId: peer.nodeId, skillName, skillFile });
  }

  const removedSkills: string[] = [];
  for (const entry of fs.readdirSync(params.skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("peer-")) {
      continue;
    }
    if (desiredSkillNames.has(entry.name)) {
      continue;
    }
    const candidateFile = path.join(params.skillsDir, entry.name, "SKILL.md");
    if (!fs.existsSync(candidateFile)) {
      continue;
    }
    const raw = fs.readFileSync(candidateFile, "utf8");
    if (raw.includes(MANAGED_PEER_SKILL_MARKER)) {
      fs.rmSync(path.join(params.skillsDir, entry.name), { recursive: true, force: true });
      removedSkills.push(entry.name);
      changed = true;
    }
  }

  return {
    baseSkillFile: baseRes.skillFile,
    peerSkills,
    removedSkills,
    changed,
  };
}

export function buildPeerHookCommand(params: {
  cliScriptPath: string;
  nodeExecutable?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = params.platform ?? process.platform;
  const nodeExe = params.nodeExecutable ?? process.execPath;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  // Point directly to the lightweight zero-dependency hook entrypoint (~40ms startup)
  // rather than the full CLI bundle so normal chat turns experience negligible overhead.
  const cliDir = pathMod.dirname(
    platform === "win32" ? path.win32.resolve(params.cliScriptPath) : path.posix.resolve(params.cliScriptPath),
  );
  const hookBinPath = pathMod.join(cliDir, "cli-ops", "peer-hook-bin.js");

  if (platform === "win32") {
    // Prefix with `call ` so `cmd /c` never triggers quote-stripping when both paths contain quotes/spaces.
    const safeNode = nodeExe.replace(/"/g, "");
    const safeHookBin = hookBinPath.replace(/"/g, "");
    return `call "${safeNode}" "${safeHookBin}"`;
  }

  const shQuote = (v: string): string => `'${v.replace(/'/g, "'\\''")}'`;
  return `${shQuote(nodeExe)} ${shQuote(hookBinPath)}`;
}

/**
 * Registers the `agy-mesh-peer` PreInvocation lifecycle hook in `~/.gemini/config/hooks.json`.
 * Preserves all unrelated user hooks; no-op when already up to date.
 */
export function upsertPeerHookInAgyConfig(params: {
  hooksFile: string;
  cliScriptPath: string;
  nodeExecutable?: string;
  platform?: NodeJS.Platform;
}): {
  hooksFile: string;
  command: string;
  changed: boolean;
} {
  fs.mkdirSync(path.dirname(params.hooksFile), { recursive: true });

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(params.hooksFile)) {
    const raw = fs.readFileSync(params.hooksFile, "utf8");
    if (raw.trim().length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = { ...(parsed as Record<string, unknown>) };
      }
    }
  }

  const command = buildPeerHookCommand({
    cliScriptPath: params.cliScriptPath,
    nodeExecutable: params.nodeExecutable,
    platform: params.platform,
  });

  const next = {
    ...existing,
    "agy-mesh-peer": {
      PreInvocation: [
        {
          type: "command",
          command,
          timeout: 10,
        },
      ],
    },
  };

  const nextSerialized = `${JSON.stringify(next, null, 2)}\n`;
  const prevSerialized = fs.existsSync(params.hooksFile)
    ? fs.readFileSync(params.hooksFile, "utf8")
    : "";

  if (prevSerialized === nextSerialized) {
    return { hooksFile: params.hooksFile, command, changed: false };
  }

  if (fs.existsSync(params.hooksFile)) {
    fs.copyFileSync(params.hooksFile, `${params.hooksFile}.bak`);
  }
  const tmpPath = `${params.hooksFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, nextSerialized, "utf8");
  fs.renameSync(tmpPath, params.hooksFile);
  return { hooksFile: params.hooksFile, command, changed: true };
}
