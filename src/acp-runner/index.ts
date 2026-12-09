import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  LIMITS,
  OFFICIAL_ACP_MODES,
  type ErrorCategory,
  type OfficialAcpMode,
  type TaskStatus,
} from "../types.js";
import { killProcessTree, type KillResult } from "../host-ops/process-tree.js";

export class AcpRunnerError extends Error {
  readonly code: "INVALID_MODE" | "INVALID_BINARY" | "IMAGE_UNSUPPORTED" | "NOT_IMPLEMENTED";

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
 * Passively detects official Antigravity/Google quota-exhaustion termination messages that
 * `agy acp` sometimes emits as ordinary assistant text with `stopReason: "end_turn"`.
 * Never performs any active quota probing; uses tight patterns + length guards to avoid
 * false positives on normal reports that merely mention the word "quota".
 */
export function detectTerminalQuotaError(text: string): { isQuotaError: boolean; resetIn?: string } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { isQuotaError: false };
  }
  const tail = trimmed.length > 800 ? trimmed.slice(-800) : trimmed;
  const strongPattern =
    /individual quota reached|please upgrade your subscription to increase your limits|you have exceeded your quota|usage limit reached|model quota exhausted/i;
  const shortOnlyPattern =
    trimmed.length <= 400 && /quota\s+(exhausted|exceeded|reached)|rate\s*limit\s+exceeded/i.test(trimmed);

  if (!strongPattern.test(tail) && !shortOnlyPattern) {
    return { isQuotaError: false };
  }
  const resetMatch = tail.match(/resets in\s+([0-9]+(?:\s*[dhms])+[^\n.,;]*)/i);
  return {
    isQuotaError: true,
    resetIn: resetMatch?.[1]?.trim(),
  };
}

/**
 * Classifies official ACP / CLI errors without masking account suspension as ordinary quota exhaustion.
 */
export function classifyAcpError(message: string): ErrorCategory {
  const lower = message.toLowerCase();
  if (
    lower.includes("suspended") ||
    lower.includes("account disabled") ||
    lower.includes("terms of service") ||
    lower.includes("policy violation")
  ) {
    return "account_suspended";
  }
  if (
    lower.includes("verify your") ||
    lower.includes("verification required") ||
    lower.includes("captcha")
  ) {
    return "needs_verification";
  }
  if (
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("429") ||
    lower.includes("resource_exhausted") ||
    lower.includes("usage limit")
  ) {
    return "quota_exhausted";
  }
  if (
    lower.includes("unauthenticated") ||
    lower.includes("not logged in") ||
    lower.includes("login required") ||
    lower.includes("auth expired") ||
    lower.includes("401")
  ) {
    return "auth_expired";
  }
  if (lower.includes("permission") || lower.includes("approval")) {
    return "permission_denied";
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return "timeout";
  }
  if (
    lower.includes("econnrefused") ||
    lower.includes("enotfound") ||
    lower.includes("network") ||
    lower.includes("socket")
  ) {
    return "network_error";
  }
  return "unknown_error";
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
  private suspended = false;

  constructor(idleTimeoutMs: number, onIdleTimeout: () => void) {
    this.idleTimeoutMs = idleTimeoutMs;
    this.onIdleTimeout = onIdleTimeout;
  }

  start(): void {
    this.suspended = false;
    this.reset();
  }

  touch(): void {
    if (!this.fired && !this.suspended) {
      this.reset();
    }
  }

  /**
   * Temporarily pauses idle timeout firing (e.g., while an in-progress tool call or a `schedule`
   * timer wait is active). The outer total task timeout still enforces the hard upper bound.
   */
  suspend(): void {
    if (this.fired || this.suspended) {
      return;
    }
    this.suspended = true;
    this.stop();
  }

  resume(): void {
    if (this.fired || !this.suspended) {
      return;
    }
    this.suspended = false;
    this.reset();
  }

  isSuspended(): boolean {
    return this.suspended;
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

export interface AcpScopedMcpServer {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AutoApproveMcpTool {
  serverName: string;
  toolName: string;
}

/**
 * Computes the exact least-privilege reverse host-ops MCP tool allowlist for a delegated task
 * based on the caller's explicit `grant_host_ops` grant. Never auto-approves `task_submit`,
 * `task_cancel`, or arbitrary shell tools.
 */
export function buildGrantedHostOpsAllowlist(
  serverName: string,
  grantHostOps: "none" | "readonly" | "verify" | "readwrite",
): AutoApproveMcpTool[] {
  if (grantHostOps === "none") {
    return [];
  }
  const tools = ["node_info", "host_list", "host_read", "host_grep", "host_screenshot"];
  if (grantHostOps === "verify" || grantHostOps === "readwrite") {
    tools.push("host_run_command");
  }
  if (grantHostOps === "readwrite") {
    tools.push("host_edit");
  }
  return tools.map((toolName) => ({ serverName, toolName }));
}

export function isPermissionTitleAutoApproved(
  title: string | undefined | null,
  allowlist: AutoApproveMcpTool[] | undefined,
): boolean {
  if (!title || !allowlist || allowlist.length === 0) {
    return false;
  }
  const candidate = title.trim().replace(/^Run\s+/i, "").trim();
  for (const entry of allowlist) {
    const exactMcp = `mcp_${entry.serverName}_${entry.toolName}`;
    const underscoredServer = entry.serverName.replace(/[^a-zA-Z0-9_]/g, "_");
    const altMcp = `mcp_${underscoredServer}_${entry.toolName}`;
    const slashForm = `${entry.serverName}/${entry.toolName}`;
    if (candidate === exactMcp || candidate === altMcp || candidate === slashForm) {
      return true;
    }
  }
  return false;
}

export interface AcpRunRequest {
  taskId: string;
  cwd: string;
  prompt: string;
  mode: OfficialAcpMode;
  timeoutSeconds: number;
  idleWatchdogSeconds?: number;
  /** Extra grace seconds granted once when total timeout fires while agent is actively streaming final text (defaults to 30s when timeoutSeconds >= 10). */
  writingGraceSeconds?: number;
  sandbox?: boolean;
  /** Only inject the peer MCP needed for this task (avoids ForceAllToolsEager #1530 eviction). */
  scopedMcpServers?: AcpScopedMcpServer[];
  /** Strict allowlist of caller-granted reverse host-ops MCP tools eligible for allow_once auto-approval. */
  autoApproveMcpTools?: AutoApproveMcpTool[];
  /** Opt-in: approve every permission prompt with allow_once (trusted/test machines only). */
  autoApproveAll?: boolean;
  attachments?: Array<{
    mimeType: string;
    base64Data: string;
  }>;
  /** Optional progress callback for status/TUI/UI streaming (never includes agent_thought_chunk). */
  onProgress?: (event: {
    kind: "text" | "tool";
    summary: string;
    totalTextChars?: number;
    toolEvents?: string[];
  }) => void;
  /** Internal test hook: connect directly to an in-process ACP AgentApp without spawning a subprocess. */
  inProcessAgent?: acp.AgentApp;
}

export interface AcpRunOutcome {
  taskId: string;
  status: Extract<TaskStatus, "completed" | "failed" | "needs_approval" | "cancelled" | "timed_out">;
  summary: string;
  stopReason?: string;
  errorCategory?: ErrorCategory;
  toolEvents: string[];
  stderrTail?: string;
  sessionId?: string;
}

export interface ActiveAcpTaskHandle {
  taskId: string;
  pid?: number;
  promise: Promise<AcpRunOutcome>;
  cancel: (reason?: string) => Promise<void>;
}

export class AcpRunner {
  private readonly agyPath: string;
  private readonly defaultIdleSeconds: number;
  private readonly clientVersion: string;

  constructor(options: { agyPath: string; defaultIdleSeconds?: number; clientVersion?: string }) {
    this.agyPath = options.agyPath;
    this.defaultIdleSeconds = options.defaultIdleSeconds ?? LIMITS.DEFAULT_WATCHDOG_IDLE_SECONDS;
    this.clientVersion = options.clientVersion ?? "0.2.0";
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

  /**
   * Starts an isolated one-task-one-session official `agy acp` execution and returns a live handle
   * supporting cooperative `session/cancel` + hard process-tree termination.
   */
  start(request: AcpRunRequest): ActiveAcpTaskHandle {
    const validatedMode = assertOfficialAcpMode(request.mode);
    const directBin = request.inProcessAgent ? null : assertDirectAgyBinary(this.agyPath);

    let child: ChildProcess | null = null;
    let connection: acp.ClientConnection | null = null;
    let activeSessionId: string | undefined;
    let cancelRequested = false;
    let timedOutReason: string | null = null;
    let needsApprovalReason: string | null = null;
    let cleanedUp = false;

    const stderrRing = new StderrRingBuffer(32 * 1024);
    const answerChunks: string[] = [];
    let answerCharCount = 0;
    let lastTextChunkAtMs = 0;
    let lastToolEventAtMs = 0;
    let graceTimer: NodeJS.Timeout | null = null;
    const toolEvents: string[] = [];
    const toolEventIdxByCallId = new Map<string, number>();
    const activeToolCalls = new Set<string>();
    let waitingOnSchedule = false;

    const cleanupSubprocess = async (): Promise<void> => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      try {
        connection?.close();
      } catch {
        // ignore close errors
      }
      if (child?.pid) {
        await killProcessTree(child.pid, 1500);
      }
    };

    const triggerCancel = async (reason?: string): Promise<void> => {
      if (cancelRequested) {
        return;
      }
      cancelRequested = true;
      if (reason && !timedOutReason) {
        // keep caller cancel distinct from timeout unless timeout set it
      }
      if (connection && activeSessionId) {
        try {
          await connection.agent.notify(acp.methods.agent.session.cancel, {
            sessionId: activeSessionId,
          });
        } catch {
          // ignore notification error if pipe already closing
        }
      }
      // Give cooperative cancel a brief grace period before closing & killing the tree
      await new Promise((r) => setTimeout(r, 800));
      await cleanupSubprocess();
    };

    const idleSeconds = request.idleWatchdogSeconds ?? this.defaultIdleSeconds;
    const watchdog = new ActivityWatchdog(idleSeconds * 1000, () => {
      timedOutReason = `ACP stream idle watchdog fired after ${idleSeconds}s without updates.`;
      void triggerCancel(timedOutReason);
    });

    const writingGraceSeconds =
      request.writingGraceSeconds ?? (request.timeoutSeconds >= 10 ? 30 : 0);

    const totalTimer = setTimeout(() => {
      const now = Date.now();
      const activelyWritingFinalText =
        writingGraceSeconds > 0 &&
        lastTextChunkAtMs > 0 &&
        now - lastTextChunkAtMs <= 5000 &&
        lastTextChunkAtMs >= lastToolEventAtMs;

      if (activelyWritingFinalText) {
        graceTimer = setTimeout(() => {
          timedOutReason = `Task exceeded total timeout budget of ${request.timeoutSeconds}s (+${writingGraceSeconds}s writing grace).`;
          void triggerCancel(timedOutReason);
        }, writingGraceSeconds * 1000);
        return;
      }

      timedOutReason = `Task exceeded total timeout budget of ${request.timeoutSeconds}s.`;
      void triggerCancel(timedOutReason);
    }, request.timeoutSeconds * 1000);

    const runPromise = (async (): Promise<AcpRunOutcome> => {
      try {
        const clientApp = acp
          .client({ name: "agy-mesh" })
          .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
            watchdog.touch();
            const title = ctx.params.toolCall?.title || "unspecified tool operation";
            if (
              request.autoApproveAll ||
              isPermissionTitleAutoApproved(title, request.autoApproveMcpTools)
            ) {
              const allowOption =
                ctx.params.options?.find((opt) => opt.kind === "allow_once") ??
                ctx.params.options?.find((opt) => opt.kind === "allow_always");
              if (allowOption) {
                return {
                  outcome: {
                    outcome: "selected",
                    optionId: allowOption.optionId,
                  },
                };
              }
            }
            needsApprovalReason = `Unapproved operation requested by agent: ${title}`;
            // Per design section 6.4: never block indefinitely on an invisible terminal prompt.
            // Cancel the permission prompt so the turn terminates cleanly with `needs_approval`.
            return {
              outcome: {
                outcome: "cancelled",
              },
            };
          })
          .onNotification(acp.methods.client.session.update, (ctx) => {
            watchdog.touch();
            const update = ctx.params.update;
            if (!update || typeof update !== "object") {
              return;
            }
            const kind = (update as { sessionUpdate?: string }).sessionUpdate;
            // Strictly ignore `agent_thought_chunk`: never store or forward raw reasoning.
            if (kind === "agent_thought_chunk") {
              return;
            }
            if (kind === "agent_message_chunk") {
              const content = (update as { content?: { type?: string; text?: string } }).content;
              if (content?.type === "text" && typeof content.text === "string") {
                lastTextChunkAtMs = Date.now();
                answerChunks.push(content.text);
                answerCharCount += content.text.length;
                request.onProgress?.({
                  kind: "text",
                  summary: content.text.slice(0, 120),
                  totalTextChars: answerCharCount,
                });
              }
            } else if (kind === "tool_call" || kind === "tool_call_update") {
              lastToolEventAtMs = Date.now();
              const toolCallId = (update as { toolCallId?: string }).toolCallId;
              const title =
                (update as { title?: string; toolCallId?: string }).title ||
                toolCallId ||
                kind;
              const status = (update as { status?: string }).status ?? "";
              const label = status ? `${title} (${status})` : title;
              if (toolCallId && toolEventIdxByCallId.has(toolCallId)) {
                toolEvents[toolEventIdxByCallId.get(toolCallId)!] = label;
              } else if (toolEvents.length < 200) {
                const idx = toolEvents.length;
                toolEvents.push(label);
                if (toolCallId) {
                  toolEventIdxByCallId.set(toolCallId, idx);
                }
              }

              const callKey = toolCallId || title;
              const normalizedStatus = status.toLowerCase();
              const isTerminalTool =
                normalizedStatus === "completed" ||
                normalizedStatus === "failed" ||
                normalizedStatus === "cancelled";
              const isScheduleTool = /\bschedule\b/i.test(title);

              if (isTerminalTool) {
                activeToolCalls.delete(callKey);
                if (isScheduleTool && normalizedStatus === "completed") {
                  waitingOnSchedule = true;
                }
              } else {
                activeToolCalls.add(callKey);
                if (!isScheduleTool) {
                  waitingOnSchedule = false;
                }
              }

              if (activeToolCalls.size > 0 || waitingOnSchedule) {
                watchdog.suspend();
              } else {
                watchdog.resume();
              }

              request.onProgress?.({
                kind: "tool",
                summary: label,
                toolEvents: toolEvents.slice(),
              });
            }
          });

        if (request.inProcessAgent) {
          connection = clientApp.connect(request.inProcessAgent);
        } else {
          const spawnArgs = ["acp", "--stdio"];
          if (request.sandbox) {
            spawnArgs.push("--sandbox");
          }
          child = spawn(directBin!, spawnArgs, {
            cwd: path.resolve(request.cwd),
            shell: false,
            detached: process.platform !== "win32",
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
            env: {
              ...process.env,
              PYTHONUTF8: "1",
              PYTHONIOENCODING: "utf-8",
            },
          });

          child.stderr?.on("data", (chunk: Buffer) => {
            stderrRing.push(chunk);
          });

          if (!child.stdin || !child.stdout) {
            throw new Error("Failed to open stdio pipes for agy acp subprocess.");
          }

          const webStdin = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
          const webStdout = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
          const stream = acp.ndJsonStream(webStdin, webStdout);
          connection = clientApp.connect(stream);
        }

        watchdog.start();

        // 1. Initialize handshake
        const initRes = await connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientInfo: {
            name: "agy-mesh",
            version: this.clientVersion,
          },
          clientCapabilities: {},
        });
        watchdog.touch();

        // 2. Verify image capability before sending image blocks
        const hasImages = Boolean(request.attachments && request.attachments.length > 0);
        if (hasImages && !initRes.agentCapabilities?.promptCapabilities?.image) {
          throw new AcpRunnerError(
            "IMAGE_UNSUPPORTED",
            "Target agy acp agent did not advertise promptCapabilities.image during initialize.",
          );
        }

        // 3. Create session with scoped MCP servers (never dump all peers at once, avoids #1530)
        const mcpServers: acp.McpServer[] = (request.scopedMcpServers ?? []).map((s) => ({
          name: s.name,
          command: s.command,
          args: s.args,
          env: s.env ?? [],
        }));

        const sessionRes = await connection.agent.request(acp.methods.agent.session.new, {
          cwd: path.resolve(request.cwd),
          mcpServers,
        });
        activeSessionId = sessionRes.sessionId;
        watchdog.touch();

        // 4. Optional mode setup ONLY if advertised (never hardcode yolo, never set_config_option mid-turn)
        if (validatedMode !== "default" && sessionRes.modes?.availableModes) {
          const matchingMode = sessionRes.modes.availableModes.find(
            (m) => m.id === validatedMode,
          );
          if (matchingMode) {
            await connection.agent.request(acp.methods.agent.session.setMode, {
              sessionId: activeSessionId,
              modeId: matchingMode.id,
            });
          }
        }

        // 5. Build prompt blocks
        const promptBlocks: acp.ContentBlock[] = [{ type: "text", text: request.prompt }];
        if (request.attachments) {
          for (const att of request.attachments) {
            promptBlocks.push({
              type: "image",
              mimeType: att.mimeType,
              data: att.base64Data,
            });
          }
        }

        // 6. Send prompt turn
        const promptRes = await connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: activeSessionId,
          prompt: promptBlocks,
        });

        const textOut = answerChunks.join("").trim();
        const stderrTail = stderrRing.toString().trim() || undefined;
        const formatPartialSummary = (reason: string): string => {
          const parts: string[] = [reason];
          if (toolEvents.length > 0) {
            parts.push(`Completed ${toolEvents.length} tool call(s); latest: ${toolEvents.slice(-5).join(" | ")}`);
          }
          if (textOut) {
            parts.push(`Partial output before stop:\n\n${textOut}`);
          }
          return parts.join("\n\n");
        };

        if (needsApprovalReason) {
          return {
            taskId: request.taskId,
            status: "needs_approval",
            summary: needsApprovalReason,
            stopReason: promptRes.stopReason,
            errorCategory: "permission_denied",
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }

        if (timedOutReason) {
          return {
            taskId: request.taskId,
            status: "timed_out",
            summary: formatPartialSummary(timedOutReason),
            stopReason: promptRes.stopReason,
            errorCategory: "timeout",
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }

        if (cancelRequested || promptRes.stopReason === "cancelled") {
          return {
            taskId: request.taskId,
            status: "cancelled",
            summary: textOut ? formatPartialSummary("Task cancelled.") : "Task cancelled.",
            stopReason: promptRes.stopReason,
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }

        if (promptRes.stopReason === "end_turn") {
          const quotaCheck = detectTerminalQuotaError(textOut);
          if (quotaCheck.isQuotaError) {
            return {
              taskId: request.taskId,
              status: "failed",
              summary: textOut,
              stopReason: promptRes.stopReason,
              errorCategory: "quota_exhausted",
              toolEvents,
              stderrTail,
              sessionId: activeSessionId,
            };
          }
          return {
            taskId: request.taskId,
            status: "completed",
            summary: textOut || "(completed with empty text response)",
            stopReason: promptRes.stopReason,
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }

        return {
          taskId: request.taskId,
          status: "failed",
          summary: textOut || `ACP prompt terminated with stopReason="${promptRes.stopReason}".`,
          stopReason: promptRes.stopReason,
          errorCategory: "unknown_error",
          toolEvents,
          stderrTail,
          sessionId: activeSessionId,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const stderrTail = stderrRing.toString().trim() || undefined;
        const partialText = answerChunks.join("").trim();
        const formatCatchSummary = (reason: string): string => {
          const parts: string[] = [reason];
          if (toolEvents.length > 0) {
            parts.push(`Completed ${toolEvents.length} tool call(s); latest: ${toolEvents.slice(-5).join(" | ")}`);
          }
          if (partialText) {
            parts.push(`Partial output before stop:\n\n${partialText}`);
          }
          return parts.join("\n\n");
        };

        if (needsApprovalReason) {
          return {
            taskId: request.taskId,
            status: "needs_approval",
            summary: needsApprovalReason,
            errorCategory: "permission_denied",
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }
        if (timedOutReason) {
          return {
            taskId: request.taskId,
            status: "timed_out",
            summary: formatCatchSummary(timedOutReason),
            errorCategory: "timeout",
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }
        if (cancelRequested) {
          return {
            taskId: request.taskId,
            status: "cancelled",
            summary: partialText ? formatCatchSummary("Task cancelled.") : "Task cancelled.",
            toolEvents,
            stderrTail,
            sessionId: activeSessionId,
          };
        }

        const combinedDiag = stderrTail ? `${msg}\n${stderrTail}` : msg;
        return {
          taskId: request.taskId,
          status: "failed",
          summary: msg,
          errorCategory: classifyAcpError(combinedDiag),
          toolEvents,
          stderrTail,
          sessionId: activeSessionId,
        };
      } finally {
        clearTimeout(totalTimer);
        if (graceTimer) {
          clearTimeout(graceTimer);
        }
        watchdog.stop();
        await cleanupSubprocess();
      }
    })();

    return {
      taskId: request.taskId,
      get pid() {
        return child?.pid;
      },
      promise: runPromise,
      cancel: triggerCancel,
    };
  }

  async run(request: AcpRunRequest): Promise<AcpRunOutcome> {
    return this.start(request).promise;
  }
}
