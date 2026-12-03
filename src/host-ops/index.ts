import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LIMITS, type AuditEntry } from "../types.js";
import type { WorkspaceGuard } from "../workspace-guard/index.js";
import { killProcessTree } from "./process-tree.js";
import {
  captureScreenshot,
  type ScreenshotRegion,
  type ScreenshotResult,
} from "./screenshot.js";

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".agy-mesh",
  ".cache",
  ".venv",
  "__pycache__",
]);

export interface HostOpsOptions {
  guard: WorkspaceGuard;
  commandLogsDir: string;
  screenshotsDir: string;
  onAudit?: (entry: AuditEntry) => void;
}

export interface HostListParams {
  workspaceId: string;
  relativePath?: string;
  query?: string;
  maxDepth?: number;
  maxEntries?: number;
}

export interface HostListEntry {
  path: string;
  type: "file" | "dir";
  sizeBytes?: number;
}

export interface HostListResult {
  workspaceId: string;
  basePath: string;
  entries: HostListEntry[];
  truncated: boolean;
}

export interface HostReadParams {
  workspaceId: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
}

export interface HostReadResult {
  workspaceId: string;
  relativePath: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  content: string;
  truncated: boolean;
  hint?: string;
}

export interface HostGrepParams {
  workspaceId: string;
  pattern: string;
  relativePath?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  filePattern?: string;
  contextLines?: number;
  maxMatches?: number;
}

export interface HostGrepMatch {
  path: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
}

export interface HostGrepResult {
  workspaceId: string;
  basePath: string;
  pattern: string;
  filesSearched: number;
  matches: HostGrepMatch[];
  truncated: boolean;
}

export interface HostEditParams {
  workspaceId: string;
  relativePath: string;
  mode: "replace" | "write";
  target?: string;
  replacement?: string;
  content?: string;
  replaceAll?: boolean;
}

export interface HostEditResult {
  workspaceId: string;
  relativePath: string;
  mode: "replace" | "write";
  replacements: number;
  bytesWritten: number;
}

export interface HostRunCommandParams {
  workspaceId: string;
  command: string;
  relativeCwd?: string;
  timeoutSeconds?: number;
  inlineEdgeBytes?: number;
}

export interface HostRunCommandResult {
  workspaceId: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  totalStdoutBytes: number;
  totalStderrBytes: number;
  fullLogPath: string;
}

export interface HostScreenshotParams {
  workspaceId?: string;
  maxWidth?: number;
  quality?: number;
  fullRes?: boolean;
  region?: ScreenshotRegion;
}

export class HostOps {
  private readonly guard: WorkspaceGuard;
  private readonly commandLogsDir: string;
  private readonly screenshotsDir: string;
  private readonly onAudit?: (entry: AuditEntry) => void;

  constructor(options: HostOpsOptions) {
    this.guard = options.guard;
    this.commandLogsDir = options.commandLogsDir;
    this.screenshotsDir = options.screenshotsDir;
    this.onAudit = options.onAudit;
  }

  hostList(callerNodeId: string, params: HostListParams): HostListResult {
    const started = Date.now();
    try {
      this.guard.assertAccess(params.workspaceId, "read");
      const resolved = this.guard.resolvePath(params.workspaceId, params.relativePath ?? ".", {
        mustExist: true,
      });

      const maxDepth = params.maxDepth ?? 4;
      const maxEntries = Math.min(params.maxEntries ?? LIMITS.HOST_LIST_DEFAULT_MAX_ENTRIES, 1000);
      const needle = params.query?.trim().toLowerCase();

      const entries: HostListEntry[] = [];
      let truncated = false;

      const walk = (dirPath: string, depth: number): void => {
        if (depth > maxDepth || truncated) {
          return;
        }
        const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));

        for (const dirent of dirents) {
          if (entries.length >= maxEntries) {
            truncated = true;
            return;
          }
          if (dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(dirent.name)) {
            continue;
          }
          // Skip symlinks pointing outside workspace
          const full = path.join(dirPath, dirent.name);
          const relFromRoot = path
            .relative(resolved.workspaceRoot, full)
            .split(path.sep)
            .join("/");

          if (dirent.isSymbolicLink()) {
            try {
              this.guard.resolvePath(params.workspaceId, relFromRoot, { mustExist: true });
            } catch {
              continue;
            }
          }

          const matches = !needle || relFromRoot.toLowerCase().includes(needle);
          if (dirent.isDirectory()) {
            if (matches) {
              entries.push({ path: relFromRoot, type: "dir" });
            }
            walk(full, depth + 1);
          } else if (dirent.isFile()) {
            if (matches) {
              const stat = fs.statSync(full);
              entries.push({ path: relFromRoot, type: "file", sizeBytes: stat.size });
            }
          }
        }
      };

      const baseStat = fs.statSync(resolved.absolutePath);
      if (baseStat.isFile()) {
        entries.push({
          path: resolved.relativePath,
          type: "file",
          sizeBytes: baseStat.size,
        });
      } else {
        walk(resolved.absolutePath, 0);
      }

      const result: HostListResult = {
        workspaceId: params.workspaceId,
        basePath: resolved.relativePath,
        entries,
        truncated,
      };
      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_list",
        workspaceId: params.workspaceId,
        targetPath: resolved.relativePath,
        status: "ok",
        durationMs: Date.now() - started,
      });
      return result;
    } catch (err: unknown) {
      this.auditError(callerNodeId, "host_list", params.workspaceId, params.relativePath, started, err);
      throw err;
    }
  }

  hostRead(callerNodeId: string, params: HostReadParams): HostReadResult {
    const started = Date.now();
    try {
      this.guard.assertAccess(params.workspaceId, "read");
      const resolved = this.guard.resolvePath(params.workspaceId, params.relativePath, {
        mustExist: true,
      });

      const stat = fs.statSync(resolved.absolutePath);
      if (!stat.isFile()) {
        throw new Error(`Target path is not a file: ${params.relativePath}`);
      }

      const rawBuf = fs.readFileSync(resolved.absolutePath);
      const sampleLen = Math.min(rawBuf.length, 4096);
      for (let i = 0; i < sampleLen; i++) {
        if (rawBuf[i] === 0) {
          throw new Error(`Refusing to read binary file as text: ${params.relativePath}`);
        }
      }

      const text = rawBuf.toString("utf8");
      const lines = text.split(/\r?\n/);
      const totalLines = lines.length;
      const startLine = Math.max(1, params.startLine ?? 1);
      const defaultEnd = Math.min(totalLines, startLine + LIMITS.HOST_READ_DEFAULT_MAX_LINES - 1);
      const requestedEnd = params.endLine ? Math.min(totalLines, params.endLine) : defaultEnd;
      const endLine = Math.max(startLine, requestedEnd);

      let slice = lines.slice(startLine - 1, endLine).join("\n");
      let truncated = !params.endLine && endLine < totalLines;
      if (Buffer.byteLength(slice, "utf8") > LIMITS.HOST_READ_MAX_BYTES) {
        slice = Buffer.from(slice, "utf8")
          .subarray(0, LIMITS.HOST_READ_MAX_BYTES)
          .toString("utf8");
        truncated = true;
      }

      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_read",
        workspaceId: params.workspaceId,
        targetPath: resolved.relativePath,
        status: "ok",
        durationMs: Date.now() - started,
        bytesOut: Buffer.byteLength(slice, "utf8"),
      });

      return {
        workspaceId: params.workspaceId,
        relativePath: resolved.relativePath,
        totalLines,
        startLine,
        endLine,
        content: slice,
        truncated,
        ...(truncated
          ? {
              hint: `Truncated at line ${endLine}/${totalLines} (max ${LIMITS.HOST_READ_MAX_BYTES} bytes / ${LIMITS.HOST_READ_DEFAULT_MAX_LINES} lines). Pass start_line/end_line or use host_grep to locate specific symbols first.`,
            }
          : {}),
      };
    } catch (err: unknown) {
      this.auditError(callerNodeId, "host_read", params.workspaceId, params.relativePath, started, err);
      throw err;
    }
  }

  hostGrep(callerNodeId: string, params: HostGrepParams): HostGrepResult {
    const started = Date.now();
    try {
      this.guard.assertAccess(params.workspaceId, "read");
      if (!params.pattern || params.pattern.length === 0) {
        throw new Error("host_grep requires a non-empty pattern.");
      }

      const resolved = this.guard.resolvePath(params.workspaceId, params.relativePath ?? ".", {
        mustExist: true,
      });

      const caseSensitive = params.caseSensitive ?? false;
      const contextLines = Math.max(0, Math.min(params.contextLines ?? 0, 5));
      const maxMatches = Math.max(
        1,
        Math.min(params.maxMatches ?? LIMITS.HOST_GREP_DEFAULT_MAX_MATCHES, LIMITS.HOST_GREP_MAX_MATCHES),
      );
      const fileFilter = params.filePattern?.trim().toLowerCase();

      const useRegex = params.regex ?? true;
      let matcher: (line: string) => boolean;
      const makeLiteralMatcher = (): ((line: string) => boolean) => {
        const needle = caseSensitive ? params.pattern : params.pattern.toLowerCase();
        return (line: string) =>
          caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle);
      };
      if (useRegex) {
        try {
          const re = new RegExp(params.pattern, caseSensitive ? "" : "i");
          matcher = (line: string) => re.test(line);
        } catch {
          // Gracefully fall back to literal substring search if caller passed unescaped metacharacters
          matcher = makeLiteralMatcher();
        }
      } else {
        matcher = makeLiteralMatcher();
      }

      const matches: HostGrepMatch[] = [];
      let filesSearched = 0;
      let truncated = false;

      const clipLine = (s: string): string =>
        s.length > LIMITS.HOST_GREP_MAX_LINE_CHARS
          ? `${s.slice(0, LIMITS.HOST_GREP_MAX_LINE_CHARS)}...`
          : s;

      const searchFile = (fullPath: string, relPath: string): void => {
        if (truncated) {
          return;
        }
        if (fileFilter && !relPath.toLowerCase().includes(fileFilter)) {
          return;
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          return;
        }
        if (!stat.isFile() || stat.size === 0 || stat.size > LIMITS.HOST_GREP_MAX_FILE_BYTES) {
          return;
        }

        let buf: Buffer;
        try {
          buf = fs.readFileSync(fullPath);
        } catch {
          return;
        }
        const sampleLen = Math.min(buf.length, 4096);
        for (let i = 0; i < sampleLen; i++) {
          if (buf[i] === 0) {
            return;
          }
        }

        filesSearched++;
        const lines = buf.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx]!;
          if (matcher(line)) {
            if (matches.length >= maxMatches) {
              truncated = true;
              return;
            }
            const item: HostGrepMatch = {
              path: relPath,
              line: idx + 1,
              text: clipLine(line),
            };
            if (contextLines > 0) {
              const beforeStart = Math.max(0, idx - contextLines);
              const afterEnd = Math.min(lines.length - 1, idx + contextLines);
              if (beforeStart < idx) {
                item.before = lines.slice(beforeStart, idx).map(clipLine);
              }
              if (afterEnd > idx) {
                item.after = lines.slice(idx + 1, afterEnd + 1).map(clipLine);
              }
            }
            matches.push(item);
          }
        }
      };

      const walk = (dirPath: string): void => {
        if (truncated) {
          return;
        }
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(dirPath, { withFileTypes: true });
        } catch {
          return;
        }
        dirents.sort((a, b) => a.name.localeCompare(b.name));

        for (const dirent of dirents) {
          if (truncated) {
            return;
          }
          if (dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(dirent.name)) {
            continue;
          }
          const full = path.join(dirPath, dirent.name);
          const relFromRoot = path
            .relative(resolved.workspaceRoot, full)
            .split(path.sep)
            .join("/");

          if (dirent.isSymbolicLink()) {
            try {
              this.guard.resolvePath(params.workspaceId, relFromRoot, { mustExist: true });
            } catch {
              continue;
            }
          }

          if (dirent.isDirectory()) {
            walk(full);
          } else if (dirent.isFile()) {
            searchFile(full, relFromRoot);
          }
        }
      };

      const baseStat = fs.statSync(resolved.absolutePath);
      if (baseStat.isFile()) {
        searchFile(resolved.absolutePath, resolved.relativePath);
      } else {
        walk(resolved.absolutePath);
      }

      const result: HostGrepResult = {
        workspaceId: params.workspaceId,
        basePath: resolved.relativePath,
        pattern: params.pattern,
        filesSearched,
        matches,
        truncated,
      };
      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_grep",
        workspaceId: params.workspaceId,
        targetPath: resolved.relativePath,
        commandSummary: params.pattern.slice(0, 120),
        status: "ok",
        durationMs: Date.now() - started,
        bytesOut: Buffer.byteLength(JSON.stringify(matches), "utf8"),
      });
      return result;
    } catch (err: unknown) {
      this.auditError(callerNodeId, "host_grep", params.workspaceId, params.relativePath, started, err);
      throw err;
    }
  }

  hostEdit(callerNodeId: string, params: HostEditParams): HostEditResult {
    const started = Date.now();
    try {
      // Acquire/renew a 60s sliding single-writer lease per canonical workspace to prevent
      // concurrent multi-peer edits from silently clobbering each other's files.
      this.guard.acquireWriteLease(params.workspaceId, callerNodeId, 60_000);
      const resolved = this.guard.resolvePath(params.workspaceId, params.relativePath, {
        mustExist: params.mode === "replace",
      });

      let nextContent: string;
      let replacements = 0;

      if (params.mode === "write") {
        if (typeof params.content !== "string") {
          throw new Error('host_edit with mode "write" requires string "content".');
        }
        fs.mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
        nextContent = params.content;
        replacements = 1;
      } else {
        if (typeof params.target !== "string" || params.target.length === 0) {
          throw new Error('host_edit with mode "replace" requires non-empty "target".');
        }
        if (typeof params.replacement !== "string") {
          throw new Error('host_edit with mode "replace" requires string "replacement".');
        }
        const current = fs.readFileSync(resolved.absolutePath, "utf8");
        if (!current.includes(params.target)) {
          throw new Error(`Target text not found in ${resolved.relativePath}.`);
        }
        if (params.replaceAll) {
          const parts = current.split(params.target);
          replacements = parts.length - 1;
          nextContent = parts.join(params.replacement);
        } else {
          const idx = current.indexOf(params.target);
          nextContent =
            current.slice(0, idx) +
            params.replacement +
            current.slice(idx + params.target.length);
          replacements = 1;
        }
      }

      const tmpPath = `${resolved.absolutePath}.agymesh.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmpPath, nextContent, "utf8");
      fs.renameSync(tmpPath, resolved.absolutePath);

      const bytesWritten = Buffer.byteLength(nextContent, "utf8");
      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_edit",
        workspaceId: params.workspaceId,
        targetPath: resolved.relativePath,
        status: "ok",
        durationMs: Date.now() - started,
        bytesOut: bytesWritten,
      });

      return {
        workspaceId: params.workspaceId,
        relativePath: resolved.relativePath,
        mode: params.mode,
        replacements,
        bytesWritten,
      };
    } catch (err: unknown) {
      this.auditError(callerNodeId, "host_edit", params.workspaceId, params.relativePath, started, err);
      throw err;
    }
  }

  /**
   * Executes a test/build command inside an authorized workspace, enforces timeout + process-tree kill,
   * saves full stdout/stderr to disk, and returns head+tail truncated output (prevents agy SQLite bloat #2094).
   */
  async hostRunCommand(
    callerNodeId: string,
    params: HostRunCommandParams,
  ): Promise<HostRunCommandResult> {
    const started = Date.now();
    try {
      this.guard.assertAccess(params.workspaceId, "verify");
      const cwdResolved = this.guard.resolvePath(params.workspaceId, params.relativeCwd ?? ".", {
        mustExist: true,
      });

      const timeoutMs = Math.min(Math.max(params.timeoutSeconds ?? 120, 1), 1800) * 1000;
      const edgeBytes = Math.min(
        Math.max(params.inlineEdgeBytes ?? LIMITS.COMMAND_INLINE_EDGE_BYTES, 1024),
        64 * 1024,
      );

      fs.mkdirSync(this.commandLogsDir, { recursive: true });
      const logId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;
      const fullLogPath = path.join(this.commandLogsDir, `cmd_${logId}.log`);
      const logStream = fs.createWriteStream(fullLogPath, { encoding: "utf8" });

      const stdoutCapture = new HeadTailBuffer(edgeBytes);
      const stderrCapture = new HeadTailBuffer(edgeBytes);

      const child = spawn(params.command, {
        cwd: cwdResolved.absolutePath,
        shell: true,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
        },
      });

      logStream.write(`# command: ${params.command}\n# cwd: ${cwdResolved.absolutePath}\n# started: ${new Date().toISOString()}\n\n`);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutCapture.push(chunk);
        logStream.write(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrCapture.push(chunk);
        logStream.write(chunk);
      });

      let timedOut = false;
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => {
          timedOut = true;
          if (child.pid) {
            void killProcessTree(child.pid);
          }
        }, timeoutMs);

        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      await new Promise<void>((resolve) => {
        logStream.end(`\n# exitCode: ${String(exitCode)} timedOut: ${String(timedOut)}\n`, () => {
          resolve();
        });
      });

      const out = stdoutCapture.finalize();
      const err = stderrCapture.finalize();
      const durationMs = Date.now() - started;

      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_run_command",
        workspaceId: params.workspaceId,
        targetPath: cwdResolved.relativePath,
        commandSummary: params.command.slice(0, 120),
        status: timedOut ? "error" : "ok",
        durationMs,
        bytesOut: Buffer.byteLength(out.text, "utf8") + Buffer.byteLength(err.text, "utf8"),
      });

      return {
        workspaceId: params.workspaceId,
        exitCode,
        timedOut,
        durationMs,
        stdout: out.text,
        stderr: err.text,
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        totalStdoutBytes: out.totalBytes,
        totalStderrBytes: err.totalBytes,
        fullLogPath,
      };
    } catch (err: unknown) {
      this.auditError(
        callerNodeId,
        "host_run_command",
        params.workspaceId,
        params.relativeCwd,
        started,
        err,
      );
      throw err;
    }
  }

  async hostScreenshot(
    callerNodeId: string,
    params: HostScreenshotParams = {},
  ): Promise<ScreenshotResult> {
    const started = Date.now();
    try {
      if (params.workspaceId) {
        this.guard.assertAccess(params.workspaceId, "read");
      }
      const res = await captureScreenshot({
        outputDir: this.screenshotsDir,
        maxWidth: params.maxWidth,
        quality: params.quality,
        fullRes: params.fullRes,
        region: params.region,
      });

      this.audit({
        timestamp: new Date().toISOString(),
        callerNodeId,
        tool: "host_screenshot",
        workspaceId: params.workspaceId,
        status: res.available ? "ok" : "error",
        durationMs: Date.now() - started,
        bytesOut: res.bytes,
        error: res.reason,
      });

      return res;
    } catch (err: unknown) {
      this.auditError(callerNodeId, "host_screenshot", params.workspaceId, undefined, started, err);
      throw err;
    }
  }

  private audit(entry: AuditEntry): void {
    this.onAudit?.(entry);
  }

  private auditError(
    callerNodeId: string,
    tool: string,
    workspaceId: string | undefined,
    targetPath: string | undefined,
    started: number,
    err: unknown,
  ): void {
    const isDenied = err instanceof Error && err.name === "WorkspaceGuardError";
    this.audit({
      timestamp: new Date().toISOString(),
      callerNodeId,
      tool,
      workspaceId,
      targetPath,
      status: isDenied ? "denied" : "error",
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Keeps only the first `edgeBytes` and last `edgeBytes` of a potentially huge output stream
 * in constant bounded memory.
 */
export class HeadTailBuffer {
  private readonly edgeBytes: number;
  private headChunks: Buffer[] = [];
  private headLen = 0;
  private tailBuf = Buffer.alloc(0);
  private totalBytes = 0;

  constructor(edgeBytes: number) {
    this.edgeBytes = edgeBytes;
  }

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;

    if (this.headLen < this.edgeBytes) {
      const remaining = this.edgeBytes - this.headLen;
      if (chunk.length <= remaining) {
        this.headChunks.push(Buffer.from(chunk));
        this.headLen += chunk.length;
        return;
      }
      this.headChunks.push(Buffer.from(chunk.subarray(0, remaining)));
      this.headLen += remaining;
      const overflow = chunk.subarray(remaining);
      this.appendTail(overflow);
      return;
    }

    this.appendTail(chunk);
  }

  private appendTail(chunk: Buffer): void {
    if (chunk.length >= this.edgeBytes) {
      this.tailBuf = Buffer.from(chunk.subarray(chunk.length - this.edgeBytes));
      return;
    }
    const combined = Buffer.concat([this.tailBuf, chunk]);
    if (combined.length > this.edgeBytes) {
      this.tailBuf = combined.subarray(combined.length - this.edgeBytes);
    } else {
      this.tailBuf = combined;
    }
  }

  finalize(): { text: string; truncated: boolean; totalBytes: number } {
    const head = Buffer.concat(this.headChunks);
    if (this.totalBytes <= this.edgeBytes * 2) {
      return {
        text: Buffer.concat([head, this.tailBuf]).toString("utf8"),
        truncated: false,
        totalBytes: this.totalBytes,
      };
    }

    const omittedBytes = this.totalBytes - head.length - this.tailBuf.length;
    const text =
      `${head.toString("utf8")}\n\n` +
      `... [agy-mesh truncated ${omittedBytes} bytes; inspect fullLogPath for complete output] ...\n\n` +
      `${this.tailBuf.toString("utf8")}`;

    return {
      text,
      truncated: true,
      totalBytes: this.totalBytes,
    };
  }
}
