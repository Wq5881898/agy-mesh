import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface TailscalePeerInfo {
  hostName: string;
  dnsName: string;
  ipv4: string;
  os: string;
  online: boolean;
  self: boolean;
  userId?: number;
  sameOwner: boolean;
  shareeNode: boolean;
}

export interface DiscoveredNode extends TailscalePeerInfo {
  port: number;
  meshDetected: boolean;
  meshNodeId?: string;
  meshVersion?: string;
  capabilities?: string[];
  autoJoin?: boolean;
  error?: string;
}

interface RawTailscaleNode {
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  OS?: string;
  Online?: boolean;
  UserID?: number;
  ShareeNode?: boolean;
}

interface RawTailscaleStatus {
  Self?: RawTailscaleNode;
  Peer?: Record<string, RawTailscaleNode>;
}

export function normalizeRemoteIpv4(rawAddr: string | undefined): string {
  if (!rawAddr) {
    return "";
  }
  const trimmed = rawAddr.trim();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice("::ffff:".length);
  }
  return trimmed;
}

export function isTailscaleCgnatIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const nums = parts.map((p) => Number.parseInt(p, 10));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  // 100.64.0.0/10 => 100.64.0.0 - 100.127.255.255
  return nums[0] === 100 && nums[1]! >= 64 && nums[1]! <= 127;
}

export async function listTailscaleNodes(): Promise<TailscalePeerInfo[]> {
  const { stdout } = await execFileAsync("tailscale", ["status", "--json"], {
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });

  const data = JSON.parse(stdout) as RawTailscaleStatus;
  const selfUserId = typeof data.Self?.UserID === "number" ? data.Self.UserID : undefined;
  const nodes: TailscalePeerInfo[] = [];

  const pushNode = (raw: RawTailscaleNode | undefined, self: boolean): void => {
    if (!raw) {
      return;
    }
    const ipv4 = (raw.TailscaleIPs ?? []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
    if (!ipv4) {
      return;
    }
    const userId = typeof raw.UserID === "number" ? raw.UserID : undefined;
    const shareeNode = Boolean(raw.ShareeNode);
    const sameOwner = self
      ? true
      : selfUserId !== undefined && userId !== undefined && userId === selfUserId && !shareeNode;
    nodes.push({
      hostName: raw.HostName || ipv4,
      dnsName: (raw.DNSName || "").replace(/\.$/, ""),
      ipv4,
      os: raw.OS || "unknown",
      online: self ? true : Boolean(raw.Online),
      self,
      userId,
      sameOwner,
      shareeNode,
    });
  };

  pushNode(data.Self, true);
  if (data.Peer) {
    for (const peer of Object.values(data.Peer)) {
      pushNode(peer, false);
    }
  }

  return nodes;
}

let cachedTailscaleNodes: { fetchedAtMs: number; nodes: TailscalePeerInfo[] } | null = null;
const TAILSCALE_CACHE_TTL_MS = 15_000;

export async function listTailscaleNodesCached(forceRefresh = false): Promise<TailscalePeerInfo[]> {
  const now = Date.now();
  if (!forceRefresh && cachedTailscaleNodes && now - cachedTailscaleNodes.fetchedAtMs < TAILSCALE_CACHE_TTL_MS) {
    return cachedTailscaleNodes.nodes;
  }
  const nodes = await listTailscaleNodes();
  cachedTailscaleNodes = { fetchedAtMs: now, nodes };
  return nodes;
}

export interface TailscalePeerVerificationResult {
  ok: boolean;
  reason?: string;
  peer?: TailscalePeerInfo;
}

/**
 * Verifies that an incoming TCP socket source IP belongs to an online Tailscale peer owned
 * by the exact same Tailscale account (`peer.UserID === Self.UserID` and not a shared external node).
 */
export async function verifyTailscaleSameOwnerPeer(
  rawSourceIp: string | undefined,
): Promise<TailscalePeerVerificationResult> {
  const ip = normalizeRemoteIpv4(rawSourceIp);
  if (!isTailscaleCgnatIpv4(ip)) {
    return {
      ok: false,
      reason: `Source IP "${ip || "unknown"}" is not a Tailscale CGNAT (100.64.0.0/10) address.`,
    };
  }

  const checkAgainst = (nodes: TailscalePeerInfo[]): TailscalePeerVerificationResult => {
    const match = nodes.find((n) => !n.self && n.ipv4 === ip);
    if (!match) {
      return { ok: false, reason: `Source IP "${ip}" is not a known peer in local tailscale status.` };
    }
    if (!match.online) {
      return { ok: false, reason: `Peer "${match.hostName}" (${ip}) is marked offline in Tailscale.` };
    }
    if (match.shareeNode || !match.sameOwner) {
      return {
        ok: false,
        reason: `Peer "${match.hostName}" (${ip}) does not belong to the same Tailscale owner account.`,
      };
    }
    return { ok: true, peer: match };
  };

  try {
    const cached = await listTailscaleNodesCached(false);
    const firstTry = checkAgainst(cached);
    if (firstTry.ok) {
      return firstTry;
    }
    // Refresh once on miss so newly joined Tailscale nodes are picked up immediately
    const fresh = await listTailscaleNodesCached(true);
    return checkAgainst(fresh);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `Failed to query local tailscale status: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function probeNodeHealth(
  node: TailscalePeerInfo,
  port: number,
  timeoutMs = 1500,
): Promise<DiscoveredNode> {
  if (!node.online) {
    return { ...node, port, meshDetected: false, error: "tailscale offline" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${node.ipv4}:${port}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ...node, port, meshDetected: false, error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      app?: string;
      nodeId?: string;
      version?: string;
      capabilities?: string[];
      autoJoin?: boolean;
    };
    if (body.app !== "agy-mesh") {
      return { ...node, port, meshDetected: false, error: "not an agy-mesh endpoint" };
    }
    return {
      ...node,
      port,
      meshDetected: true,
      meshNodeId: body.nodeId,
      meshVersion: body.version,
      capabilities: body.capabilities,
      autoJoin: Boolean(body.autoJoin),
    };
  } catch (err: unknown) {
    const name = err instanceof Error ? err.name : "";
    const reason =
      name === "AbortError"
        ? "timeout"
        : name === "TypeError"
          ? "not running"
          : name || "unreachable";
    return {
      ...node,
      port,
      meshDetected: false,
      error: reason,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverTailscaleMeshNodes(port = 8765): Promise<DiscoveredNode[]> {
  const peers = await listTailscaleNodes();
  return Promise.all(peers.map((p) => probeNodeHealth(p, port)));
}

export function formatDiscoveredTable(nodes: DiscoveredNode[]): string {
  const header = `${"HOST".padEnd(16)} ${"OS".padEnd(10)} ${"TAILSCALE IP".padEnd(16)} ${"TS".padEnd(8)} ${"AGY-MESH"}`;
  const lines = [header, "-".repeat(76)];
  for (const n of nodes) {
    const tag = n.self ? `${n.hostName}*` : n.hostName;
    const tsState = n.online ? "ONLINE" : "OFFLINE";
    const meshState = n.meshDetected
      ? `UP (${n.meshNodeId ?? "unknown"} v${n.meshVersion ?? "?"})`
      : `- (${n.error ?? "not running"})`;
    lines.push(
      `${tag.slice(0, 15).padEnd(16)} ${n.os.slice(0, 9).padEnd(10)} ${n.ipv4.padEnd(16)} ${tsState.padEnd(8)} ${meshState}`,
    );
  }
  return lines.join("\n");
}
