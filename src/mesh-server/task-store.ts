import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  LIMITS,
  type AuditEntry,
  type CallChainContext,
  type ErrorCategory,
  type OfficialAcpMode,
  type TaskStatus,
} from "../types.js";

export interface ArtifactRecord {
  artifactId: string;
  taskId: string;
  relativePath: string;
  absolutePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export interface TaskRecord {
  taskId: string;
  requestId: string;
  callerNodeId: string;
  nodeId: string;
  workspaceId: string;
  mode: OfficialAcpMode;
  status: TaskStatus;
  summary: string;
  errorCategory?: ErrorCategory;
  stopReason?: string;
  callChain: CallChainContext;
  toolEvents: string[];
  sideEffects: string[];
  artifacts: Array<{
    artifactId: string;
    relativePath: string;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
  }>;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

const TERMINAL_STATUSES = new Set<TaskStatus>([
  "completed",
  "failed",
  "needs_approval",
  "cancelled",
  "timed_out",
  "unknown",
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export class TaskStore {
  private readonly tasksDir: string;
  private readonly auditsFile: string;
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly artifacts = new Map<string, ArtifactRecord>();
  private readonly waiters = new Map<string, Set<(force?: boolean) => void>>();
  private readonly audits: AuditEntry[] = [];
  private readonly maxAudits = 500;

  constructor(tasksDir: string) {
    this.tasksDir = tasksDir;
    this.auditsFile = path.join(path.dirname(tasksDir), "audits.jsonl");
    fs.mkdirSync(this.tasksDir, { recursive: true });
    this.loadAndRecoverExistingTasks();
    this.loadRecentAudits();
  }

  private loadRecentAudits(): void {
    if (!fs.existsSync(this.auditsFile)) {
      return;
    }
    try {
      const lines = fs.readFileSync(this.auditsFile, "utf8").split(/\r?\n/).filter(Boolean);
      const recent = lines.slice(-this.maxAudits).reverse();
      for (const line of recent) {
        try {
          const parsed = JSON.parse(line) as AuditEntry;
          if (parsed && parsed.timestamp && parsed.tool) {
            this.audits.push(parsed);
          }
        } catch {
          // skip malformed audit line
        }
      }
    } catch {
      // ignore unreadable audit log
    }
  }

  private loadAndRecoverExistingTasks(): void {
    const files = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith(".json"));
    for (const file of files) {
      const fullPath = path.join(this.tasksDir, file);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, "utf8")) as TaskRecord;
        if (!parsed.taskId) {
          continue;
        }
        // Per design section 9.2: never auto-replay in-flight tasks after restart; mark unknown.
        if (!isTerminalTaskStatus(parsed.status)) {
          parsed.status = "unknown";
          parsed.summary =
            "Service restarted while task was still in progress; side effects could not be confirmed.";
          parsed.updatedAt = new Date().toISOString();
          parsed.finishedAt = parsed.updatedAt;
          this.persistTask(parsed);
        }
        this.tasks.set(parsed.taskId, parsed);
      } catch {
        // ignore corrupted legacy file
      }
    }
  }

  private persistTask(record: TaskRecord): void {
    const filePath = path.join(this.tasksDir, `${record.taskId}.json`);
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  }

  createTask(record: TaskRecord): TaskRecord {
    this.tasks.set(record.taskId, record);
    this.persistTask(record);
    return record;
  }

  getTask(taskId: string): TaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  listTasks(limit = 30): TaskRecord[] {
    return Array.from(this.tasks.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  getActiveTasks(): TaskRecord[] {
    return Array.from(this.tasks.values()).filter((t) => !isTerminalTaskStatus(t.status));
  }

  updateTask(taskId: string, patch: Partial<TaskRecord>): TaskRecord | undefined {
    const current = this.tasks.get(taskId);
    if (!current) {
      return undefined;
    }
    const next: TaskRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (isTerminalTaskStatus(next.status) && !next.finishedAt) {
      next.finishedAt = next.updatedAt;
    }
    this.tasks.set(taskId, next);
    this.persistTask(next);
    this.notifyWaiters(taskId);
    return next;
  }

  /**
   * Waits up to `waitSeconds` (capped at 120s) for a task to change state or finish.
   */
  async waitForUpdate(taskId: string, waitSeconds: number): Promise<TaskRecord | undefined> {
    const current = this.tasks.get(taskId);
    if (!current || isTerminalTaskStatus(current.status) || waitSeconds <= 0) {
      return current;
    }

    const clampedMs = Math.min(waitSeconds, LIMITS.TASK_GET_MAX_WAIT_SECONDS) * 1000;
    const prevStatus = current.status;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        this.waiters.get(taskId)?.delete(onChange);
        resolve();
      };
      const onChange = (force = false): void => {
        const latest = this.tasks.get(taskId);
        if (force || !latest || isTerminalTaskStatus(latest.status) || latest.status !== prevStatus) {
          finish();
        }
      };
      const timer = setTimeout(finish, clampedMs);
      timer.unref();
      let set = this.waiters.get(taskId);
      if (!set) {
        set = new Set();
        this.waiters.set(taskId, set);
      }
      set.add(onChange);
    });

    return this.tasks.get(taskId);
  }

  cancelAllWaiters(): void {
    for (const set of this.waiters.values()) {
      for (const fn of Array.from(set)) {
        fn(true);
      }
    }
    this.waiters.clear();
  }

  private notifyWaiters(taskId: string): void {
    const set = this.waiters.get(taskId);
    if (!set) {
      return;
    }
    for (const fn of Array.from(set)) {
      fn();
    }
  }

  registerArtifact(
    taskId: string,
    absolutePath: string,
    relativePath: string,
    mimeType: string,
  ): ArtifactRecord {
    const buf = fs.readFileSync(absolutePath);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const artifactId = `art_${crypto.randomBytes(6).toString("hex")}`;
    const record: ArtifactRecord = {
      artifactId,
      taskId,
      relativePath,
      absolutePath,
      mimeType,
      sizeBytes: buf.length,
      sha256,
      createdAt: new Date().toISOString(),
    };
    this.artifacts.set(artifactId, record);

    const task = this.tasks.get(taskId);
    if (task) {
      task.artifacts.push({
        artifactId,
        relativePath,
        mimeType,
        sizeBytes: buf.length,
        sha256,
      });
      this.persistTask(task);
    }
    return record;
  }

  readArtifactChunk(
    artifactId: string,
    offset = 0,
    maxBytes = LIMITS.ARTIFACT_CHUNK_BYTES,
  ): {
    artifact: ArtifactRecord;
    offset: number;
    chunkBytes: number;
    hasMore: boolean;
    base64Data: string;
  } {
    const art = this.artifacts.get(artifactId);
    if (!art) {
      throw new Error(`Unknown artifact_id: "${artifactId}"`);
    }
    const safeOffset = Math.max(0, Math.min(offset, art.sizeBytes));
    const safeLen = Math.min(Math.max(1, maxBytes), LIMITS.ARTIFACT_CHUNK_BYTES);
    const toRead = Math.min(safeLen, art.sizeBytes - safeOffset);

    const fd = fs.openSync(art.absolutePath, "r");
    try {
      const buf = Buffer.alloc(toRead);
      if (toRead > 0) {
        fs.readSync(fd, buf, 0, toRead, safeOffset);
      }
      return {
        artifact: art,
        offset: safeOffset,
        chunkBytes: toRead,
        hasMore: safeOffset + toRead < art.sizeBytes,
        base64Data: buf.toString("base64"),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  recordAudit(entry: AuditEntry): void {
    this.audits.unshift(entry);
    if (this.audits.length > this.maxAudits) {
      this.audits.length = this.maxAudits;
    }
    try {
      fs.appendFileSync(this.auditsFile, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // non-fatal if disk append fails
    }
  }

  listAudits(limit = 50): AuditEntry[] {
    return this.audits.slice(0, limit);
  }
}
