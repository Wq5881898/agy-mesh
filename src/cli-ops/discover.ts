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
}

export interface DiscoveredNode extends TailscalePeerInfo {
  port: number;
  meshDetected: boolean;
  meshNodeId?: string;
  meshVersion?: string;
  capabilities?: string[];
  error?: string;
}

interface RawTailscaleNode {
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  OS?: string;
  Online?: boolean;
}

interface RawTailscaleStatus {
  Self?: RawTailscaleNode;
  Peer?: Record<string, RawTailscaleNode>;
}

export async function listTailscaleNodes(): Promise<TailscalePeerInfo[]> {
  const { stdout } = await execFileAsync("tailscale", ["status", "--json"], {
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });

  const data = JSON.parse(stdout) as RawTailscaleStatus;
  const nodes: TailscalePeerInfo[] = [];

  const pushNode = (raw: RawTailscaleNode | undefined, self: boolean): void => {
    if (!raw) {
      return;
    }
    const ipv4 = (raw.TailscaleIPs ?? []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
    if (!ipv4) {
      return;
    }
    nodes.push({
      hostName: raw.HostName || ipv4,
      dnsName: (raw.DNSName || "").replace(/\.$/, ""),
      ipv4,
      os: raw.OS || "unknown",
      online: self ? true : Boolean(raw.Online),
      self,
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
