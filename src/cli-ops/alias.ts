import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig, saveNodeConfig } from "../config/store.js";
import type { NodeConfig } from "../types.js";
import { syncPeerSkillsInAgyConfig } from "./mcp-config.js";

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

export interface SetAliasResult {
  nodeId: string;
  alias?: string;
  skills: string[];
  removedSkills: string[];
}

/** Pure validation + mutation of an in-memory config (exported for tests). */
export function applyPeerAlias(config: NodeConfig, peerRef: string, alias: string | null): { nodeId: string; alias?: string } {
  const ref = peerRef.trim().toLowerCase();
  const peer = config.peers.find(
    (p) => p.nodeId.toLowerCase() === ref || p.alias?.toLowerCase() === ref,
  );
  if (!peer) {
    throw new Error(
      `Unknown peer "${peerRef}". Known: ${config.peers.map((p) => (p.alias ? `${p.nodeId} (${p.alias})` : p.nodeId)).join(", ") || "none"}`,
    );
  }
  if (alias === null) {
    delete peer.alias;
    return { nodeId: peer.nodeId };
  }
  if (!ALIAS_RE.test(alias)) {
    throw new Error(`Invalid alias "${alias}". Use 1-32 chars of letters, digits, ".", "_" or "-".`);
  }
  const lower = alias.toLowerCase();
  const clash = config.peers.find(
    (p) =>
      p !== peer &&
      (p.nodeId.toLowerCase() === lower || p.alias?.toLowerCase() === lower),
  );
  if (clash) {
    throw new Error(`Alias "${alias}" is already used by peer "${clash.nodeId}".`);
  }
  if (config.nodeId.toLowerCase() === lower) {
    throw new Error(`Alias "${alias}" equals this node's own id.`);
  }
  peer.alias = alias;
  return { nodeId: peer.nodeId, alias };
}

export function setPeerAlias(params: {
  peer: string;
  alias: string | null;
  cliScriptPath: string;
  configDir?: string;
}): SetAliasResult {
  const paths = getAgyMeshPaths({ configDir: params.configDir });
  const config = loadNodeConfig(paths.configFile);
  const applied = applyPeerAlias(config, params.peer, params.alias);
  saveNodeConfig(paths.configFile, config);
  const sync = syncPeerSkillsInAgyConfig({
    skillsDir: paths.agyGlobalSkillsDir,
    peers: config.peers,
    cliScriptPath: params.cliScriptPath,
  });
  return {
    nodeId: applied.nodeId,
    alias: applied.alias,
    skills: sync.peerSkills.map((s) => s.skillName),
    removedSkills: sync.removedSkills,
  };
}
