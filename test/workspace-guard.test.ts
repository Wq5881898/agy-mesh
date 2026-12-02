import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { WorkspaceGuard, WorkspaceGuardError } from "../src/workspace-guard/index.js";

describe("WorkspaceGuard", () => {
  let tmpBase: string;
  let wsDir: string;
  let outsideDir: string;

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-wg-"));
    wsDir = path.join(tmpBase, "project");
    outsideDir = path.join(tmpBase, "secret");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "src", "app.ts"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(outsideDir, "private.txt"), "top-secret\n", "utf8");
  });

  after(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("allows valid relative paths and rejects traversal / absolute paths", () => {
    const guard = new WorkspaceGuard([{ id: "proj", path: wsDir, access: "readwrite" }]);

    const ok = guard.resolvePath("proj", "src/app.ts", { mustExist: true });
    assert.equal(ok.relativePath, "src/app.ts");
    assert.ok(fs.existsSync(ok.absolutePath));

    assert.throws(
      () => guard.resolvePath("proj", "../secret/private.txt"),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "PATH_OUTSIDE_WORKSPACE",
    );

    assert.throws(
      () => guard.resolvePath("proj", path.join(outsideDir, "private.txt")),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "PATH_OUTSIDE_WORKSPACE",
    );

    assert.throws(
      () => guard.resolvePath("proj", "src/\0bad.ts"),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "INVALID_PATH",
    );
  });

  it("blocks symlink / Windows junction escaping outside the workspace root", () => {
    const linkPath = path.join(wsDir, "escape-link");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(outsideDir, linkPath, linkType);

    const guard = new WorkspaceGuard([{ id: "proj", path: wsDir, access: "readwrite" }]);

    assert.throws(
      () => guard.resolvePath("proj", "escape-link/private.txt", { mustExist: true }),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "SYMLINK_ESCAPE",
    );

    assert.throws(
      () => guard.resolvePath("proj", "escape-link/new-file.txt"),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "SYMLINK_ESCAPE",
    );
  });

  it("enforces readonly / verify / readwrite access levels", () => {
    const guard = new WorkspaceGuard([
      { id: "ro", path: wsDir, access: "readonly" },
      { id: "vf", path: wsDir, access: "verify" },
      { id: "rw", path: wsDir, access: "readwrite" },
    ]);

    guard.assertAccess("ro", "read");
    assert.throws(() => guard.assertAccess("ro", "verify"), WorkspaceGuardError);
    assert.throws(() => guard.assertAccess("ro", "write"), WorkspaceGuardError);

    guard.assertAccess("vf", "read");
    guard.assertAccess("vf", "verify");
    assert.throws(() => guard.assertAccess("vf", "write"), WorkspaceGuardError);

    guard.assertAccess("rw", "write");
  });

  it("enforces single-writer lease with expiry and release", () => {
    const guard = new WorkspaceGuard([{ id: "proj", path: wsDir, access: "readwrite" }]);
    const t0 = 1_000_000;

    guard.acquireWriteLease("proj", "node-b", 60_000, t0);
    guard.assertWriteLease("proj", "node-b", t0 + 1000);

    assert.throws(
      () => guard.acquireWriteLease("proj", "node-c", 60_000, t0 + 1000),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "WRITE_LEASE_CONFLICT",
    );

    assert.equal(guard.releaseWriteLease("proj", "node-c"), false);
    assert.equal(guard.releaseWriteLease("proj", "node-b"), true);

    guard.acquireWriteLease("proj", "node-c", 5_000, t0 + 2000);
    // After expiry, another holder can take the lease
    guard.acquireWriteLease("proj", "node-d", 5_000, t0 + 10_000);
    assert.equal(guard.getActiveLease("proj", t0 + 11_000)?.holderId, "node-d");
  });

  it("creates task inbox directories inside the workspace", () => {
    const guard = new WorkspaceGuard([{ id: "proj", path: wsDir, access: "readwrite" }]);
    const inbox = guard.ensureInboxDir("proj", "task-001");
    assert.ok(fs.existsSync(inbox));
    assert.ok(inbox.includes(".agy-mesh"));
  });

  it("supports opt-in allowAnyWorkspace mode while preserving path traversal and write-lease guards", () => {
    const adhocDir = path.join(tmpBase, "project with spaces");
    fs.mkdirSync(adhocDir, { recursive: true });
    fs.writeFileSync(path.join(adhocDir, "notes.txt"), "hello", "utf8");

    // Default strict mode rejects unregistered absolute paths
    const strictGuard = new WorkspaceGuard([]);
    assert.throws(
      () => strictGuard.getWorkspace(adhocDir),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "WORKSPACE_NOT_FOUND",
    );

    // Opt-in open mode accepts existing absolute directory paths directly
    const openGuard = new WorkspaceGuard([], {
      allowAnyWorkspace: true,
      defaultOpenWorkspaceAccess: "readwrite",
    });
    const resolved = openGuard.resolvePath(adhocDir, "notes.txt", { mustExist: true });
    assert.equal(resolved.relativePath, "notes.txt");

    // Traversal outside the ad-hoc directory is still blocked
    assert.throws(
      () => openGuard.resolvePath(adhocDir, "../outside/secret.txt"),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "PATH_OUTSIDE_WORKSPACE",
    );

    // Write leases normalize by canonical path across different path spellings
    const slashVariant = adhocDir.split(path.sep).join("/");
    openGuard.acquireWriteLease(adhocDir, "peer-a", 60_000, 1_000);
    assert.throws(
      () => openGuard.acquireWriteLease(slashVariant, "peer-b", 60_000, 2_000),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "WRITE_LEASE_CONFLICT",
    );
  });
});
