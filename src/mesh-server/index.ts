import crypto from "node:crypto";
import { verifyNodeTokenHash } from "../config/store.js";
import type {
  CallChainContext,
  InboundClientCredential,
  NodeConfig,
  TaskStatus,
} from "../types.js";

export class MeshProtocolError extends Error {
  readonly code:
    | "UNAUTHORIZED"
    | "LOOP_DETECTED"
    | "MAX_DEPTH_EXCEEDED"
    | "DEADLINE_EXPIRED"
    | "IDEMPOTENCY_CONFLICT"
    | "NOT_IMPLEMENTED";

  constructor(code: MeshProtocolError["code"], message: string) {
    super(message);
    this.name = "MeshProtocolError";
    this.code = code;
  }
}

/**
 * Authenticates an HTTP `Authorization: Bearer <token>` header against registered inbound clients.
 * Returns the authenticated callerNodeId or throws UNAUTHORIZED.
 */
export function authenticateBearerHeader(
  authHeader: string | undefined,
  clients: InboundClientCredential[],
): string {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new MeshProtocolError("UNAUTHORIZED", "Missing or malformed Bearer Authorization header.");
  }
  const rawToken = authHeader.slice("Bearer ".length).trim();
  if (rawToken.length === 0) {
    throw new MeshProtocolError("UNAUTHORIZED", "Empty Bearer token.");
  }

  for (const client of clients) {
    if (client.revoked) {
      continue;
    }
    if (verifyNodeTokenHash(rawToken, client.tokenHash)) {
      return client.callerNodeId;
    }
  }

  throw new MeshProtocolError("UNAUTHORIZED", "Invalid or revoked node access token.");
}

/**
 * Prevents task delegation cycles (e.g. A -> B -> A) while still allowing
 * B to perform reverse `host_*` operations on A as part of the same task.
 */
export class LoopGuard {
  private readonly selfNodeId: string;
  private readonly maxDepth: number;

  constructor(selfNodeId: string, maxDepth = 3) {
    this.selfNodeId = selfNodeId;
    this.maxDepth = maxDepth;
  }

  validateDelegation(
    authenticatedCallerId: string,
    chain: CallChainContext,
    nowMs = Date.now(),
  ): CallChainContext {
    if (chain.deadlineEpochMs <= nowMs) {
      throw new MeshProtocolError(
        "DEADLINE_EXPIRED",
        `Task deadline already expired (${new Date(chain.deadlineEpochMs).toISOString()}).`,
      );
    }

    const lastAncestor = chain.ancestors[chain.ancestors.length - 1];
    if (lastAncestor !== authenticatedCallerId) {
      throw new MeshProtocolError(
        "LOOP_DETECTED",
        `Caller identity mismatch: authenticated as "${authenticatedCallerId}" but chain ends with "${String(lastAncestor)}".`,
      );
    }

    if (chain.ancestors.includes(this.selfNodeId)) {
      throw new MeshProtocolError(
        "LOOP_DETECTED",
        `Delegation cycle detected: "${this.selfNodeId}" is already in ancestor chain [${chain.ancestors.join(" -> ")}].`,
      );
    }

    const effectiveMaxDepth = Math.min(this.maxDepth, chain.maxDepth);
    if (chain.ancestors.length > effectiveMaxDepth) {
      throw new MeshProtocolError(
        "MAX_DEPTH_EXCEEDED",
        `Delegation depth ${chain.ancestors.length} exceeds maximum allowed ${effectiveMaxDepth}.`,
      );
    }

    return {
      ...chain,
      ancestors: [...chain.ancestors, this.selfNodeId],
      maxDepth: effectiveMaxDepth,
    };
  }
}

export interface IdempotencyRecord {
  key: string;
  taskId: string;
  payloadHash: string;
  status: TaskStatus;
  createdAt: string;
}

export class IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  static hashPayload(payload: unknown): string {
    return crypto.createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
  }

  checkOrReserve(
    callerNodeId: string,
    requestId: string,
    payload: unknown,
    createTaskId: () => string,
  ): { record: IdempotencyRecord; deduplicated: boolean } {
    const key = `${callerNodeId}:${requestId}`;
    const payloadHash = IdempotencyStore.hashPayload(payload);
    const existing = this.records.get(key);

    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new MeshProtocolError(
          "IDEMPOTENCY_CONFLICT",
          `request_id "${requestId}" was already used by "${callerNodeId}" with different parameters.`,
        );
      }
      return { record: existing, deduplicated: true };
    }

    const record: IdempotencyRecord = {
      key,
      taskId: createTaskId(),
      payloadHash,
      status: "accepted",
      createdAt: new Date().toISOString(),
    };
    this.records.set(key, record);
    return { record, deduplicated: false };
  }

  updateStatus(callerNodeId: string, requestId: string, status: TaskStatus): void {
    const existing = this.records.get(`${callerNodeId}:${requestId}`);
    if (existing) {
      existing.status = status;
    }
  }
}

export class MeshServer {
  readonly config: NodeConfig;

  constructor(config: NodeConfig) {
    this.config = config;
  }

  async start(): Promise<void> {
    throw new MeshProtocolError(
      "NOT_IMPLEMENTED",
      "MeshServer Streamable HTTP MCP + /health + /status + /ui is scheduled for Stage 2.",
    );
  }
}
