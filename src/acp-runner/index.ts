import fs from "node:fs";
import path from "node:path";
import {
  LIMITS,
  OFFICIAL_ACP_MODES,
  type OfficialAcpMode,
  type TaskStatus,
} from "../types.js";
import { killProcessTree, type KillResult } from "../host-ops/process-tree.js";

export class AcpRunnerError extends Error {
  readonly code: "INVALID_MODE" | "INVALID_BINARY" | "NOT_IMPLEMENTED";

  constructor(code: AcpRunnerError["code"], message: string) {
    super(message);
    this.name = "AcpRunnerError";
    this.code = code;
  }
}

/**
 * Validates that a requested execution mode is an official `agy acp` mode.
 * Explicitly rejects non-standard aliases like "yolo" (see antigravity-cli / T3 Code #32925).
 */
export function assertOfficialAcpMode(mode: string): OfficialAcpMode {
  if ((OFFICIAL_ACP_MODES as readonly string[]).includes(mode)) {
    return mode as OfficialAcpMode;
  }
  throw new AcpRunnerError(
    "INVALID_MODE",
    `Unsupported ACP mode "${mode}". Allowed official modes: ${OFFICIAL_ACP_MODES.join(", ")}.`,
  );
}

/**
 * Ensures we spawn the official `agy` binary directly (shell: false), never via cmd/bat/npx wrappers
 * which cause Windows stdio buffering deadlocks and orphan child processes.
 */
export function assertDirectAgyBinary(agyPath: string): string {
  const resolved = path.resolve(agyPath);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") {
    throw new AcpRunnerError(
      "INVALID_BINARY",
      `Refusing wrapper script "${resolved}". Configure the direct agy executable binary path.`,
    );
  }
  if (!fs.existsSync(resolved)) {
    throw new AcpRunnerError(
      "INVALID_BINARY",
      `Configured agy binary does not exist: ${resolved}`,
    );
  }
  return resolved;
}

/**
 * Capped stderr ring buffer so verbose CLI diagnostics never pollute the stdout NDJSON stream
 * or cause unbounded memory growth.
 */
export class StderrRingBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  constructor(maxBytes = 32 * 1024) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | string): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    if (buf.length === 0) {
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.totalBytes -= overflow;
      }
    }
  }

  toString(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

/**
 * Activity watchdog for ACP streaming turns: resets whenever `session/update` arrives,
 * and fires `onIdleTimeout` if the stream stalls silently (e.g. issue #2095).
 */
export class ActivityWatchdog {
  private readonly idleTimeoutMs: number;
  private readonly onIdleTimeout: () => void;
  private timer: NodeJS.Timeout | null = null;
  private fired = false;

  constructor(idleTimeoutMs: number, onIdleTimeout: () => void) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.onIdleTimeout = onIdleTimeout;
  }

  start(): void {
    this.reset();
  }

  touch(): void {
    if (!this.fired) {
      this.reset();
    }
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  hasFired(): boolean {
    return this.fired;
  }

  private reset(): void {
    this.stop();
    this.timer = setTimeout(() => {
      this.fired = true;
      this.onIdleTimeout();
    }, this.idleTimeoutMs);
  }
}

export interface AcpRunRequest {
  taskId: string;
  cwd: string;
  prompt: string;
  mode: OfficialAcpMode;
  timeoutSeconds: number;
  idleWatchdogSeconds?: number;
  /** Only inject the peer MCP needed for this task (avoids ForceAllToolsEager #1530 eviction). */
  scopedMcpServers?: Array<{
    name: string;
    command: string;
    args: string[];
  }>;
  attachments?: Array<{
    mimeType: string;
    base64Data: string;
  }>;
}

export interface AcpRunOutcome {
  taskId: string;
  status: Extract<TaskStatus, "completed" | "failed" | "needs_approval" | "cancelled" | "timed_out">;
  summary: string;
  stopReason?: string;
  stderrTail?: string;
}

export class AcpRunner {
  private readonly agyPath: string;
  private readonly defaultIdleSeconds: number;

  constructor(options: { agyPath: string; defaultIdleSeconds?: number }) {
    this.agyPath = options.agyPath;
    this.defaultIdleSeconds = options.defaultIdleSeconds ?? LIMITS.DEFAULT_WATCHDOG_IDLE_SECONDS;
  }

  getAgyPath(): string {
    return this.agyPath;
  }

  getDefaultIdleSeconds(): number {
    return this.defaultIdleSeconds;
  }

  async terminateTaskProcess(pid: number): Promise<KillResult> {
    return killProcessTree(pid);
  }

  async run(_request: AcpRunRequest): Promise<AcpRunOutcome> {
    assertOfficialAcpMode(_request.mode);
    assertDirectAgyBinary(this.agyPath);
    throw new AcpRunnerError(
      "NOT_IMPLEMENTED",
      "AcpRunner.run() using @agentclientprotocol/sdk is scheduled for Stage 2.",
    );
  }
}
