import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { LIMITS, type NodeConfig, type NodeOs } from "../types.js";

export const WorkspaceSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "workspace id must be alphanumeric/._-"),
  path: z.string().min(1),
  access: z.enum(["readonly", "verify", "readwrite"]).default("readwrite"),
  description: z.string().max(240).optional(),
});

export const PeerSshTunnelSchema = z.object({
  sshTarget: z.string().min(1).max(200),
  sshPort: z.number().int().min(1).max(65535).optional(),
  localPort: z.number().int().min(1024).max(65535),
  remotePort: z.number().int().min(1024).max(65535).optional(),
  reversePort: z.number().int().min(1024).max(65535).optional(),
  idleCloseSeconds: z.number().int().min(1).max(600).optional(),
});

export const PeerSchema = z.object({
  nodeId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  alias: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional(),
  url: z.string().url(),
  token: z.string().min(16),
  os: z.enum(["windows", "linux", "darwin", "other"]).optional(),
  capabilities: z.array(z.string()).optional(),
  sshTunnel: PeerSshTunnelSchema.optional(),
  addedAt: z.string(),
});

export const InboundClientSchema = z.object({
  callerNodeId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  tokenHash: z.string().min(32),
  issuedAt: z.string(),
  revoked: z.boolean().optional(),
});

export const NodeConfigSchema = z.object({
  version: z.literal(2),
  nodeId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  displayName: z.string().max(120).optional(),
  bindHost: z.string().min(1),
  port: z.number().int().min(1024).max(65535),
  uiPort: z.number().int().min(1024).max(65535).optional(),
  agyPath: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  maxTaskSlots: z.number().int().min(1).max(8).default(1),
  maxDelegationDepth: z.number().int().min(1).max(8).default(3),
  defaultTaskTimeoutSeconds: z.number().int().min(30).max(7200).default(3600),
  watchdogIdleSeconds: z
    .number()
    .int()
    .min(30)
    .max(1800)
    .default(LIMITS.DEFAULT_WATCHDOG_IDLE_SECONDS),
  allowAnyWorkspace: z.boolean().optional(),
  autoApproveAllPermissions: z.boolean().optional(),
  autoJoin: z.boolean().optional(),
  defaultOpenWorkspaceAccess: z.enum(["readonly", "verify", "readwrite"]).optional(),
  workspaces: z.array(WorkspaceSchema).default([]),
  peers: z.array(PeerSchema).default([]),
  inboundClients: z.array(InboundClientSchema).default([]),
});

export const PairingPayloadSchema = z.object({
  v: z.literal(1),
  nodeId: z.string().min(1).max(64),
  url: z.string().url(),
  token: z.string().min(16),
  os: z.enum(["windows", "linux", "darwin", "other"]).optional(),
  capabilities: z.array(z.string()).optional(),
});

export type PairingPayload = z.infer<typeof PairingPayloadSchema>;

/**
 * Generates a cryptographically random node-to-node access token (NOT a Google OAuth token).
 */
export function generateNodeToken(): string {
  return `am_${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashNodeToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function verifyNodeTokenHash(rawToken: string, expectedHexHash: string): boolean {
  const actual = Buffer.from(hashNodeToken(rawToken), "hex");
  const expected = Buffer.from(expectedHexHash, "hex");
  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

const PAIRING_PREFIX = "agy-pair-v1:";

export function encodePairingString(payload: Omit<PairingPayload, "v">): string {
  const validated = PairingPayloadSchema.parse({ v: 1, ...payload });
  const encoded = Buffer.from(JSON.stringify(validated), "utf8").toString("base64url");
  return `${PAIRING_PREFIX}${encoded}`;
}

export function decodePairingString(raw: string): PairingPayload {
  const trimmed = raw.trim();
  if (!trimmed.startsWith(PAIRING_PREFIX)) {
    throw new Error(`Invalid pairing string: must start with "${PAIRING_PREFIX}"`);
  }
  const jsonText = Buffer.from(trimmed.slice(PAIRING_PREFIX.length), "base64url").toString("utf8");
  const parsed: unknown = JSON.parse(jsonText);
  return PairingPayloadSchema.parse(parsed);
}

export function loadNodeConfig(configFile: string): NodeConfig {
  if (!fs.existsSync(configFile)) {
    throw new Error(`Node config not found at ${configFile}. Run "agy-mesh init" first.`);
  }
  const raw: unknown = JSON.parse(fs.readFileSync(configFile, "utf8"));
  return NodeConfigSchema.parse(raw) as NodeConfig;
}

export function saveNodeConfig(configFile: string, config: NodeConfig): void {
  const validated = NodeConfigSchema.parse(config);
  const dir = path.dirname(configFile);
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(configFile)) {
    const backupPath = `${configFile}.bak`;
    fs.copyFileSync(configFile, backupPath);
  }

  const tmpPath = `${configFile}.tmp.${process.pid}`;
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, configFile);
}

export function createDefaultConfig(params: {
  nodeId: string;
  bindHost: string;
  port: number;
  agyPath: string;
  os: NodeOs;
  workspaces?: NodeConfig["workspaces"];
}): NodeConfig {
  const capabilities = ["acp", "host-ops"];
  if (params.os === "windows") {
    capabilities.push("screenshot");
  }
  return {
    version: 2,
    nodeId: params.nodeId,
    bindHost: params.bindHost,
    port: params.port,
    agyPath: params.agyPath,
    capabilities,
    maxTaskSlots: 1,
    maxDelegationDepth: 3,
    defaultTaskTimeoutSeconds: 3600,
    watchdogIdleSeconds: LIMITS.DEFAULT_WATCHDOG_IDLE_SECONDS,
    workspaces: params.workspaces ?? [],
    peers: [],
    inboundClients: [],
  };
}
