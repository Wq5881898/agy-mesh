import fs from "node:fs";
import path from "node:path";
import type { WorkspaceAccess, WorkspaceDefinition } from "../types.js";

export type RequiredOperation = "read" | "verify" | "write";

const ACCESS_RANK: Record<WorkspaceAccess, number> = {
  readonly: 1,
  verify: 2,
  readwrite: 3,
};

const OPERATION_REQUIRED_RANK: Record<RequiredOperation, number> = {
  read: 1,
  verify: 2,
  write: 3,
};

export interface WriteLease {
  workspaceId: string;
  holderId: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export class WorkspaceGuardError extends Error {
  readonly code:
    | "WORKSPACE_NOT_FOUND"
    | "PATH_OUTSIDE_WORKSPACE"
    | "SYMLINK_ESCAPE"
    | "INVALID_PATH"
    | "ACCESS_DENIED"
    | "WRITE_LEASE_CONFLICT";

  constructor(
    code: WorkspaceGuardError["code"],
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceGuardError";
    this.code = code;
  }
}

export interface WorkspaceGuardOptions {
  /** When true, any existing absolute directory path is accepted as a workspace_id without pre-registration. */
  allowAnyWorkspace?: boolean;
  /** Access level for ad-hoc directories when allowAnyWorkspace is true (default: "readwrite"). */
  defaultOpenWorkspaceAccess?: WorkspaceAccess;
}

export class WorkspaceGuard {
  private readonly workspaces = new Map<string, WorkspaceDefinition & { canonicalRoot: string }>();
  private readonly leases = new Map<string, WriteLease>();
  private readonly allowAnyWorkspace: boolean;
  private readonly defaultOpenWorkspaceAccess: WorkspaceAccess;

  constructor(definitions: WorkspaceDefinition[], options: WorkspaceGuardOptions = {}) {
    this.allowAnyWorkspace = options.allowAnyWorkspace ?? false;
    this.defaultOpenWorkspaceAccess = options.defaultOpenWorkspaceAccess ?? "readwrite";
    for (const def of definitions) {
      this.register(def);
    }
  }

  isOpenWorkspaceMode(): boolean {
    return this.allowAnyWorkspace;
  }

  register(def: WorkspaceDefinition): void {
    const resolved = path.resolve(def.path);
    if (!fs.existsSync(resolved)) {
      throw new WorkspaceGuardError(
        "WORKSPACE_NOT_FOUND",
        `Workspace "${def.id}" path does not exist: ${resolved}`,
      );
    }
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new WorkspaceGuardError(
        "WORKSPACE_NOT_FOUND",
        `Workspace "${def.id}" path is not a directory: ${resolved}`,
      );
    }
    const canonicalRoot = fs.realpathSync.native(resolved);
    this.workspaces.set(def.id, { ...def, path: resolved, canonicalRoot });
  }

  listWorkspaces(): WorkspaceDefinition[] {
    return Array.from(this.workspaces.values()).map(({ canonicalRoot: _c, ...rest }) => rest);
  }

  getWorkspace(workspaceId: string): WorkspaceDefinition & { canonicalRoot: string } {
    const ws = this.workspaces.get(workspaceId);
    if (ws) {
      return ws;
    }

    if (this.allowAnyWorkspace) {
      const trimmed = typeof workspaceId === "string" ? workspaceId.trim() : "";
      if (trimmed.length === 0 || trimmed.includes("\0")) {
        throw new WorkspaceGuardError("INVALID_PATH", "Invalid workspace path.");
      }
      const looksAbsolute = path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);
      if (!looksAbsolute) {
        throw new WorkspaceGuardError(
          "WORKSPACE_NOT_FOUND",
          `Unknown workspace_id "${workspaceId}". Pass a registered workspace ID or an absolute directory path.`,
        );
      }
      const resolved = path.resolve(trimmed);
      if (!fs.existsSync(resolved)) {
        throw new WorkspaceGuardError(
          "WORKSPACE_NOT_FOUND",
          `Workspace directory does not exist: ${resolved}`,
        );
      }
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        throw new WorkspaceGuardError(
          "WORKSPACE_NOT_FOUND",
          `Workspace path is not a directory: ${resolved}`,
        );
      }
      const canonicalRoot = fs.realpathSync.native(resolved);
      return {
        id: workspaceId,
        path: resolved,
        canonicalRoot,
        access: this.defaultOpenWorkspaceAccess,
      };
    }

    throw new WorkspaceGuardError(
      "WORKSPACE_NOT_FOUND",
      `Unknown workspace_id: "${workspaceId}"`,
    );
  }

  private getLeaseKey(workspaceId: string): string {
    const ws = this.getWorkspace(workspaceId);
    return process.platform === "win32" ? ws.canonicalRoot.toLowerCase() : ws.canonicalRoot;
  }

  assertAccess(workspaceId: string, operation: RequiredOperation): void {
    const ws = this.getWorkspace(workspaceId);
    if (ACCESS_RANK[ws.access] < OPERATION_REQUIRED_RANK[operation]) {
      throw new WorkspaceGuardError(
        "ACCESS_DENIED",
        `Workspace "${workspaceId}" has access "${ws.access}", which does not permit "${operation}".`,
      );
    }
  }

  /**
   * Resolves a relative path inside a registered workspace and verifies that
   * neither lexical traversal (`..`) nor symlinks / Windows junctions escape the canonical root.
   */
  resolvePath(
    workspaceId: string,
    relativePath = ".",
    options?: { mustExist?: boolean },
  ): { absolutePath: string; relativePath: string; workspaceRoot: string } {
    const ws = this.getWorkspace(workspaceId);

    if (typeof relativePath !== "string" || relativePath.includes("\0")) {
      throw new WorkspaceGuardError("INVALID_PATH", "Path contains invalid characters.");
    }

    const trimmed = relativePath.trim();
    if (trimmed.length === 0) {
      return {
        absolutePath: ws.canonicalRoot,
        relativePath: ".",
        workspaceRoot: ws.canonicalRoot,
      };
    }

    if (path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
      throw new WorkspaceGuardError(
        "PATH_OUTSIDE_WORKSPACE",
        `Absolute paths are not allowed; pass a path relative to workspace "${workspaceId}".`,
      );
    }

    const candidate = path.resolve(ws.canonicalRoot, trimmed);
    if (!isInsideRoot(ws.canonicalRoot, candidate)) {
      throw new WorkspaceGuardError(
        "PATH_OUTSIDE_WORKSPACE",
        `Path "${relativePath}" escapes workspace "${workspaceId}".`,
      );
    }

    if (fs.existsSync(candidate)) {
      const realTarget = fs.realpathSync.native(candidate);
      if (!isInsideRoot(ws.canonicalRoot, realTarget)) {
        throw new WorkspaceGuardError(
          "SYMLINK_ESCAPE",
          `Path "${relativePath}" resolves outside workspace "${workspaceId}" via symlink or junction.`,
        );
      }
      return {
        absolutePath: realTarget,
        relativePath: toPosixRelative(ws.canonicalRoot, realTarget),
        workspaceRoot: ws.canonicalRoot,
      };
    }

    if (options?.mustExist) {
      throw new WorkspaceGuardError(
        "INVALID_PATH",
        `Path "${relativePath}" does not exist in workspace "${workspaceId}".`,
      );
    }

    // For new files/directories, walk up to the nearest existing ancestor and verify its realpath.
    const missingSegments: string[] = [];
    let probe = candidate;
    while (!fs.existsSync(probe)) {
      missingSegments.unshift(path.basename(probe));
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new WorkspaceGuardError(
          "PATH_OUTSIDE_WORKSPACE",
          `Could not resolve existing ancestor for "${relativePath}".`,
        );
      }
      probe = parent;
    }

    const realAncestor = fs.realpathSync.native(probe);
    if (!isInsideRoot(ws.canonicalRoot, realAncestor)) {
      throw new WorkspaceGuardError(
        "SYMLINK_ESCAPE",
        `Ancestor of "${relativePath}" resolves outside workspace "${workspaceId}" via symlink or junction.`,
      );
    }

    const safeTarget = path.join(realAncestor, ...missingSegments);
    if (!isInsideRoot(ws.canonicalRoot, safeTarget)) {
      throw new WorkspaceGuardError(
        "PATH_OUTSIDE_WORKSPACE",
        `Resolved path "${relativePath}" escapes workspace "${workspaceId}".`,
      );
    }

    return {
      absolutePath: safeTarget,
      relativePath: toPosixRelative(ws.canonicalRoot, safeTarget),
      workspaceRoot: ws.canonicalRoot,
    };
  }

  /**
   * Acquires or renews a single-writer lease on a workspace so two peers never stomp on the same files.
   */
  acquireWriteLease(
    workspaceId: string,
    holderId: string,
    ttlMs = 10 * 60 * 1000,
    nowMs = Date.now(),
  ): WriteLease {
    this.assertAccess(workspaceId, "write");
    const leaseKey = this.getLeaseKey(workspaceId);
    const existing = this.leases.get(leaseKey);
    if (existing && existing.expiresAtMs > nowMs && existing.holderId !== holderId) {
      throw new WorkspaceGuardError(
        "WRITE_LEASE_CONFLICT",
        `Workspace "${workspaceId}" is currently locked for writing by "${existing.holderId}" until ${new Date(existing.expiresAtMs).toISOString()}.`,
      );
    }
    const lease: WriteLease = {
      workspaceId,
      holderId,
      acquiredAtMs: existing?.holderId === holderId ? existing.acquiredAtMs : nowMs,
      expiresAtMs: nowMs + ttlMs,
    };
    this.leases.set(leaseKey, lease);
    return lease;
  }

  assertWriteLease(workspaceId: string, holderId: string, nowMs = Date.now()): void {
    this.assertAccess(workspaceId, "write");
    const leaseKey = this.getLeaseKey(workspaceId);
    const existing = this.leases.get(leaseKey);
    if (existing && existing.expiresAtMs > nowMs && existing.holderId !== holderId) {
      throw new WorkspaceGuardError(
        "WRITE_LEASE_CONFLICT",
        `Workspace "${workspaceId}" write lease is held by "${existing.holderId}".`,
      );
    }
  }

  releaseWriteLease(workspaceId: string, holderId: string): boolean {
    const leaseKey = this.getLeaseKey(workspaceId);
    const existing = this.leases.get(leaseKey);
    if (!existing || existing.holderId !== holderId) {
      return false;
    }
    this.leases.delete(leaseKey);
    return true;
  }

  getActiveLease(workspaceId: string, nowMs = Date.now()): WriteLease | null {
    const leaseKey = this.getLeaseKey(workspaceId);
    const existing = this.leases.get(leaseKey);
    if (!existing || existing.expiresAtMs <= nowMs) {
      this.leases.delete(leaseKey);
      return null;
    }
    return existing;
  }

  /**
   * Creates an inbox directory inside the workspace (.agy-mesh/inbox/<taskId>)
   * so the host's native `agy` can read artifacts without Non-Workspace File Access blocks.
   */
  ensureInboxDir(workspaceId: string, taskId: string): string {
    const safeTaskId = taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (!safeTaskId) {
      throw new WorkspaceGuardError("INVALID_PATH", "Invalid taskId for inbox directory.");
    }
    const resolved = this.resolvePath(workspaceId, path.join(".agy-mesh", "inbox", safeTaskId));
    fs.mkdirSync(resolved.absolutePath, { recursive: true });
    return resolved.absolutePath;
  }
}

function isInsideRoot(canonicalRoot: string, targetPath: string): boolean {
  const rel =
    process.platform === "win32"
      ? path.relative(canonicalRoot.toLowerCase(), targetPath.toLowerCase())
      : path.relative(canonicalRoot, targetPath);

  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (!rel) {
    return ".";
  }
  return rel.split(path.sep).join("/");
}
