import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { HostOps } from "../src/host-ops/index.js";
import type { AuditEntry } from "../src/types.js";
import { WorkspaceGuard } from "../src/workspace-guard/index.js";

describe("HostOps", () => {
  let tmpBase: string;
  let wsDir: string;
  let cmdLogsDir: string;
  let shotsDir: string;
  let guard: WorkspaceGuard;
  let hostOps: HostOps;
  const audits: AuditEntry[] = [];

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-hostops-"));
    wsDir = path.join(tmpBase, "repo");
    cmdLogsDir = path.join(tmpBase, "cmd-logs");
    shotsDir = path.join(tmpBase, "shots");

    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "node_modules", "ignored-pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "src", "hello.ts"),
      "line1\nexport const greeting = 'hello';\nline3\nline4\n",
      "utf8",
    );
    fs.writeFileSync(path.join(wsDir, "node_modules", "ignored-pkg", "a.js"), "x", "utf8");
    fs.writeFileSync(path.join(wsDir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    guard = new WorkspaceGuard([{ id: "repo", path: wsDir, access: "readwrite" }]);
    hostOps = new HostOps({
      guard,
      commandLogsDir: cmdLogsDir,
      screenshotsDir: shotsDir,
      onAudit: (entry) => audits.push(entry),
    });
  });

  after(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("lists files while skipping node_modules and filtering by query", () => {
    const listed = hostOps.hostList("node-b", { workspaceId: "repo" });
    const paths = listed.entries.map((e) => e.path);
    assert.ok(paths.includes("src/hello.ts"));
    assert.ok(!paths.some((p) => p.includes("node_modules")));

    const filtered = hostOps.hostList("node-b", { workspaceId: "repo", query: "hello" });
    assert.deepEqual(
      filtered.entries.map((e) => e.path),
      ["src/hello.ts"],
    );
  });

  it("reads line ranges and rejects binary files", () => {
    const read = hostOps.hostRead("node-b", {
      workspaceId: "repo",
      relativePath: "src/hello.ts",
      startLine: 2,
      endLine: 3,
    });
    assert.equal(read.content, "export const greeting = 'hello';\nline3");
    assert.equal(read.totalLines, 5);

    assert.throws(
      () => hostOps.hostRead("node-b", { workspaceId: "repo", relativePath: "bin.dat" }),
      /binary/i,
    );
  });

  it("caps default host_read line count with truncation hint and supports fast host_grep", () => {
    const bigLines = Array.from({ length: 450 }, (_, i) => `row_${i + 1}: value=${i % 7}`).join("\n");
    fs.writeFileSync(path.join(wsDir, "src", "big.txt"), bigLines, "utf8");

    const capped = hostOps.hostRead("node-b", {
      workspaceId: "repo",
      relativePath: "src/big.txt",
    });
    assert.equal(capped.endLine, 400);
    assert.equal(capped.totalLines, 450);
    assert.equal(capped.truncated, true);
    assert.ok(capped.hint && capped.hint.includes("host_grep"));

    const grep = hostOps.hostGrep("node-b", {
      workspaceId: "repo",
      pattern: "row_420",
      filePattern: ".txt",
      contextLines: 1,
    });
    assert.equal(grep.matches.length, 1);
    assert.equal(grep.matches[0]?.path, "src/big.txt");
    assert.equal(grep.matches[0]?.line, 420);
    assert.deepEqual(grep.matches[0]?.before, ["row_419: value=5"]);
    assert.deepEqual(grep.matches[0]?.after, ["row_421: value=0"]);

    const regexGrep = hostOps.hostGrep("node-b", {
      workspaceId: "repo",
      pattern: "export\\s+const\\s+greeting",
      regex: true,
    });
    assert.equal(regexGrep.matches.length, 1);
    assert.equal(regexGrep.matches[0]?.path, "src/hello.ts");

    // Default regex=true handles pipe alternation without needing explicit regex: true
    const pipeGrep = hostOps.hostGrep("node-b", {
      workspaceId: "repo",
      pattern: "row_420|greeting",
    });
    assert.equal(pipeGrep.matches.length, 2);

    // Invalid regex syntax falls back cleanly to literal matching without throwing
    fs.writeFileSync(path.join(wsDir, "src", "brackets.txt"), "marker [unclosed bracket\n", "utf8");
    const fallbackGrep = hostOps.hostGrep("node-b", {
      workspaceId: "repo",
      pattern: "[unclosed",
    });
    assert.equal(fallbackGrep.matches.length, 1);
    assert.equal(fallbackGrep.matches[0]?.path, "src/brackets.txt");
  });

  it("writes and edits files atomically and logs audit entries", () => {
    const created = hostOps.hostEdit("node-b", {
      workspaceId: "repo",
      relativePath: "src/new-mod.ts",
      mode: "write",
      content: "export const n = 10;\n",
    });
    assert.equal(created.replacements, 1);

    const edited = hostOps.hostEdit("node-b", {
      workspaceId: "repo",
      relativePath: "src/new-mod.ts",
      mode: "replace",
      target: "n = 10",
      replacement: "n = 42",
    });
    assert.equal(edited.replacements, 1);

    const content = fs.readFileSync(path.join(wsDir, "src", "new-mod.ts"), "utf8");
    assert.equal(content, "export const n = 42;\n");
    assert.ok(audits.some((a) => a.tool === "host_edit" && a.status === "ok"));
  });

  it("truncates huge command stdout into head+tail while saving full log to disk", async () => {
    const cmd = `node -e "process.stdout.write('HEAD_MARKER\\n' + 'A'.repeat(120000) + '\\nTAIL_MARKER\\n')"`;
    const res = await hostOps.hostRunCommand("node-b", {
      workspaceId: "repo",
      command: cmd,
      timeoutSeconds: 15,
      inlineEdgeBytes: 2048,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.stdoutTruncated, true);
    assert.ok(res.totalStdoutBytes > 120_000);
    assert.ok(res.stdout.includes("HEAD_MARKER"));
    assert.ok(res.stdout.includes("TAIL_MARKER"));
    assert.ok(res.stdout.includes("agy-mesh truncated"));
    assert.ok(Buffer.byteLength(res.stdout, "utf8") < 10_000);

    assert.ok(fs.existsSync(res.fullLogPath));
    const fullLog = fs.readFileSync(res.fullLogPath, "utf8");
    assert.ok(fullLog.length > 120_000);
  });

  it("terminates timed-out commands cleanly", async () => {
    const res = await hostOps.hostRunCommand("node-b", {
      workspaceId: "repo",
      command: `node -e "setTimeout(() => {}, 30000)"`,
      timeoutSeconds: 1,
    });

    assert.equal(res.timedOut, true);
    assert.ok(res.durationMs < 10_000);
  });
});
