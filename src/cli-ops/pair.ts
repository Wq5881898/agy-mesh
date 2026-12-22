import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { getAgyMeshPaths } from "../config/paths.js";
import {
  decodePairingString,
  encodePairingString,
  generateNodeToken,
  hashNodeToken,
  loadNodeConfig,
  saveNodeConfig,
} from "../config/store.js";
import { detectNodeOs, type NodeConfig, type PeerSshTunnelConfig } from "../types.js";
import {
  syncPeerSkillsInAgyConfig,
  upsertPeerInAgyMcpConfig,
  upsertUnifiedRouterInAgyMcpConfig,
} from "./mcp-config.js";

const execFileAsync = promisify(execFile);

/**
 * Issues an independent inbound Bearer token on THIS node for `callerNodeId`,
 * saves its SHA-256 hash in config, and returns a one-line pairing string for the caller to import.
 */
export function issuePairingForCaller(params: {
  callerNodeId: string;
  configDir?: string;
}): { pairingString: string; configFile: string; callerNodeId: string } {
  const paths = getAgyMeshPaths({ configDir: params.configDir });
  const config = loadNodeConfig(paths.configFile);
  const rawToken = generateNodeToken();

  config.inboundClients = config.inboundClients.filter(
    (c) => c.callerNodeId !== params.callerNodeId,
  );
  config.inboundClients.push({
    callerNodeId: params.callerNodeId,
    tokenHash: hashNodeToken(rawToken),
    issuedAt: new Date().toISOString(),
  });
  saveNodeConfig(paths.configFile, config);

  const pairingString = encodePairingString({
    nodeId: config.nodeId,
    url: `http://${config.bindHost}:${config.port}/mcp`,
    token: rawToken,
    os: detectNodeOs(),
    capabilities: config.capabilities,
  });

  return { pairingString, configFile: paths.configFile, callerNodeId: params.callerNodeId };
}

/**
 * Imports a one-line pairing string from a remote peer into local config AND updates agy's mcp_config.json.
 */
export function addPeerFromPairingString(params: {
  pairingString: string;
  cliScriptPath: string;
  configDir?: string;
  mcpConfigPath?: string;
  skipMcpConfig?: boolean;
  urlOverride?: string;
  sshTunnel?: PeerSshTunnelConfig;
}): {
  peerNodeId: string;
  peerUrl: string;
  configFile: string;
  mcpEntry?: string;
} {
  const payload = decodePairingString(params.pairingString);
  const paths = getAgyMeshPaths({ configDir: params.configDir });
  const config = loadNodeConfig(paths.configFile);

  if (payload.nodeId === config.nodeId) {
    throw new Error(`Cannot pair node "${config.nodeId}" with itself.`);
  }

  const finalUrl = params.urlOverride?.trim() || payload.url;
  const keptAliasA = config.peers.find((p) => p.nodeId === payload.nodeId)?.alias;
  config.peers = config.peers.filter((p) => p.nodeId !== payload.nodeId);
  config.peers.push({
    nodeId: payload.nodeId,
    alias: keptAliasA,
    url: finalUrl,
    token: payload.token,
    os: payload.os,
    capabilities: payload.capabilities,
    sshTunnel: params.sshTunnel,
    addedAt: new Date().toISOString(),
  });
  saveNodeConfig(paths.configFile, config);

  let mcpEntry: string | undefined;
  if (!params.skipMcpConfig) {
    const mcpConfigPath = params.mcpConfigPath ?? paths.agyGlobalMcpConfig;
    const updated = upsertUnifiedRouterInAgyMcpConfig({
      mcpConfigPath,
      cliScriptPath: params.cliScriptPath,
      removeLegacyPeerEntries: false,
    });
    syncPeerSkillsInAgyConfig({
      skillsDir: path.join(path.dirname(mcpConfigPath), "skills"),
      peers: config.peers,
    });
    mcpEntry = `agy-mesh -> ${updated.mcpConfigPath}`;
  }

  return {
    peerNodeId: payload.nodeId,
    peerUrl: finalUrl,
    configFile: paths.configFile,
    mcpEntry,
  };
}

/**
 * Performs 6-digit PIN bidirectional pairing with a remote node that opened `agy-mesh pair --accept`.
 */
export async function pairWithRemoteCode(params: {
  targetHost: string;
  port: number;
  code: string;
  cliScriptPath: string;
  configDir?: string;
  mcpConfigPath?: string;
  skipMcpConfig?: boolean;
}): Promise<{ peerNodeId: string; peerUrl: string; mcpEntry?: string }> {
  const paths = getAgyMeshPaths({ configDir: params.configDir });
  const config = loadNodeConfig(paths.configFile);

  // Pre-generate an independent token so the remote peer can call US back immediately (bidirectional)
  const tokenForRemoteToCallUs = generateNodeToken();

  const res = await fetch(`http://${params.targetHost}:${params.port}/pair/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: params.code.trim(),
      callerNodeId: config.nodeId,
      callerUrl: `http://${config.bindHost}:${config.port}/mcp`,
      callerOs: detectNodeOs(),
      callerCapabilities: config.capabilities,
      tokenForCaller: tokenForRemoteToCallUs,
    }),
  });

  const body = (await res.json()) as {
    nodeId?: string;
    url?: string;
    os?: NodeConfig["peers"][number]["os"];
    capabilities?: string[];
    tokenForPeer?: string;
    message?: string;
  };

  if (!res.ok || !body.nodeId || !body.url || !body.tokenForPeer) {
    throw new Error(body.message || `Pairing exchange failed with HTTP ${res.status}`);
  }

  const nowIso = new Date().toISOString();

  // Save inbound credential for remote peer
  config.inboundClients = config.inboundClients.filter((c) => c.callerNodeId !== body.nodeId);
  config.inboundClients.push({
    callerNodeId: body.nodeId,
    tokenHash: hashNodeToken(tokenForRemoteToCallUs),
    issuedAt: nowIso,
  });

  // Save outbound peer credential
  const keptAliasB = config.peers.find((p) => p.nodeId === body.nodeId)?.alias;
  config.peers = config.peers.filter((p) => p.nodeId !== body.nodeId);
  config.peers.push({
    nodeId: body.nodeId,
    alias: keptAliasB,
    url: body.url,
    token: body.tokenForPeer,
    os: body.os,
    capabilities: body.capabilities,
    addedAt: nowIso,
  });
  saveNodeConfig(paths.configFile, config);

  let mcpEntry: string | undefined;
  if (!params.skipMcpConfig) {
    const updated = upsertPeerInAgyMcpConfig({
      mcpConfigPath: params.mcpConfigPath ?? paths.agyGlobalMcpConfig,
      peerNodeId: body.nodeId,
      cliScriptPath: params.cliScriptPath,
    });
    mcpEntry = `${updated.entryName} -> ${updated.mcpConfigPath}`;
  }

  return {
    peerNodeId: body.nodeId,
    peerUrl: body.url,
    mcpEntry,
  };
}

/**
 * One-command bidirectional pairing over an existing SSH alias (e.g. `agy-mesh pair --ssh node-b`).
 * Uses the user's existing SSH transport without reading or copying any SSH private keys.
 */
export async function pairOverSsh(params: {
  sshHost: string;
  remoteAgyMeshCmd?: string;
  cliScriptPath: string;
  configDir?: string;
  mcpConfigPath?: string;
}): Promise<{ remoteNodeId: string; remoteUrl: string; mcpEntry?: string }> {
  const paths = getAgyMeshPaths({ configDir: params.configDir });
  const localConfig = loadNodeConfig(paths.configFile);
  const remoteBin = params.remoteAgyMeshCmd || "agy-mesh";

  // 1. Ask remote node to issue a pairing string specifically for localConfig.nodeId
  const { stdout: remoteOut } = await execFileAsync(
    "ssh",
    [params.sshHost, remoteBin, "pair", "create", "--for", localConfig.nodeId, "--raw"],
    { timeout: 20_000, windowsHide: true },
  );
  const remotePairString = remoteOut
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("agy-pair-v1:"));

  if (!remotePairString) {
    throw new Error(
      `Remote host "${params.sshHost}" did not return an agy-pair-v1 string. Ensure agy-mesh is installed and initialized there.`,
    );
  }

  const remotePayload = decodePairingString(remotePairString);

  // 2. Import remote peer locally
  const localAdded = addPeerFromPairingString({
    pairingString: remotePairString,
    cliScriptPath: params.cliScriptPath,
    configDir: params.configDir,
    mcpConfigPath: params.mcpConfigPath,
  });

  // 3. Issue a pairing string on local node for the remote node, and register it remotely
  const localIssued = issuePairingForCaller({
    callerNodeId: remotePayload.nodeId,
    configDir: params.configDir,
  });

  await execFileAsync(
    "ssh",
    [params.sshHost, remoteBin, "pair", "add", localIssued.pairingString],
    { timeout: 20_000, windowsHide: true },
  );

  return {
    remoteNodeId: localAdded.peerNodeId,
    remoteUrl: localAdded.peerUrl,
    mcpEntry: localAdded.mcpEntry,
  };
}
