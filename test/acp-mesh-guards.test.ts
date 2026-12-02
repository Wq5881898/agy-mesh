import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AcpRunnerError,
  ActivityWatchdog,
  assertDirectAgyBinary,
  assertOfficialAcpMode,
  StderrRingBuffer,
} from "../src/acp-runner/index.js";
import {
  decodePairingString,
  encodePairingString,
  generateNodeToken,
  hashNodeToken,
} from "../src/config/store.js";
import {
  authenticateBearerHeader,
  IdempotencyStore,
  LoopGuard,
  MeshProtocolError,
} from "../src/mesh-server/index.js";
import { buildOutboundCallChain, formatPeerChainArgs } from "../src/peer-client/index.js";

describe("ACP & Mesh Guards", () => {
  it("accepts official ACP modes and rejects non-standard yolo", () => {
    assert.equal(assertOfficialAcpMode("default"), "default");
    assert.equal(assertOfficialAcpMode("accept-edits"), "accept-edits");
    assert.equal(assertOfficialAcpMode("plan"), "plan");

    assert.throws(
      () => assertOfficialAcpMode("yolo"),
      (err: unknown) => err instanceof AcpRunnerError && err.code === "INVALID_MODE",
    );
  });

  it("rejects Windows wrapper scripts (.cmd/.bat/.ps1) for agy binary", () => {
    assert.throws(
      () => assertDirectAgyBinary("C:\\fake\\agy.cmd"),
      (err: unknown) => err instanceof AcpRunnerError && err.code === "INVALID_BINARY",
    );
  });

  it("caps StderrRingBuffer to configured max bytes", () => {
    const ring = new StderrRingBuffer(16);
    ring.push("0123456789");
    ring.push("ABCDEFGHIJ");
    assert.equal(ring.toString().length, 16);
    assert.equal(ring.toString(), "456789ABCDEFGHIJ");
  });

  it("fires ActivityWatchdog only after idle timeout without touch()", async () => {
    let fired = false;
    const wd = new ActivityWatchdog(80, () => {
      fired = true;
    });
    wd.start();
    await new Promise((r) => setTimeout(r, 40));
    wd.touch();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(fired, false);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(fired, true);
    wd.stop();
  });

  it("authenticates Bearer tokens and blocks invalid/revoked credentials", () => {
    const tokenA = generateNodeToken();
    const tokenRevoked = generateNodeToken();
    const clients = [
      { callerNodeId: "node-a", tokenHash: hashNodeToken(tokenA), issuedAt: new Date().toISOString() },
      {
        callerNodeId: "node-old",
        tokenHash: hashNodeToken(tokenRevoked),
        issuedAt: new Date().toISOString(),
        revoked: true,
      },
    ];

    assert.equal(authenticateBearerHeader(`Bearer ${tokenA}`, clients), "node-a");

    assert.throws(
      () => authenticateBearerHeader(`Bearer ${tokenRevoked}`, clients),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "UNAUTHORIZED",
    );
    assert.throws(
      () => authenticateBearerHeader("Bearer am_wrong", clients),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "UNAUTHORIZED",
    );
    assert.throws(
      () => authenticateBearerHeader(undefined, clients),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "UNAUTHORIZED",
    );
  });

  it("enforces LoopGuard anti-cycle, depth, caller identity, and deadline", () => {
    const now = 1_700_000_000_000;
    const guardB = new LoopGuard("node-b", 3);
    const guardA = new LoopGuard("node-a", 3);

    const rootChain = buildOutboundCallChain({ selfNodeId: "node-a", defaultTimeoutSeconds: 600 }, now);
    const onB = guardB.validateDelegation("node-a", rootChain, now + 1000);
    assert.deepEqual(onB.ancestors, ["node-a", "node-b"]);

    // Cycle A -> B -> A must be rejected
    assert.throws(
      () => guardA.validateDelegation("node-b", onB, now + 2000),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "LOOP_DETECTED",
    );

    // Non-cycle A -> B -> C is allowed
    const guardC = new LoopGuard("node-c", 3);
    const onC = guardC.validateDelegation("node-b", onB, now + 2000);
    assert.deepEqual(onC.ancestors, ["node-a", "node-b", "node-c"]);

    // Spoofed caller identity is rejected
    assert.throws(
      () => guardC.validateDelegation("node-x", onB, now + 2000),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "LOOP_DETECTED",
    );

    // Explicit CLI args serialization carries chain without env vars
    const peerArgs = formatPeerChainArgs("node-c", onB, "task-123");
    assert.ok(peerArgs.includes("--ancestors"));
    assert.ok(peerArgs.includes("node-a,node-b"));
  });

  it("enforces IdempotencyStore deduplication and conflict rejection", () => {
    const store = new IdempotencyStore();
    let seq = 0;

    const first = store.checkOrReserve("node-a", "req-1", { task: "fix bug" }, () => `t_${++seq}`);
    assert.equal(first.deduplicated, false);
    assert.equal(first.record.taskId, "t_1");

    const retry = store.checkOrReserve("node-a", "req-1", { task: "fix bug" }, () => `t_${++seq}`);
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.record.taskId, "t_1");

    assert.throws(
      () => store.checkOrReserve("node-a", "req-1", { task: "different task" }, () => `t_${++seq}`),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "IDEMPOTENCY_CONFLICT",
    );
  });

  it("encodes and decodes pairing strings cleanly", () => {
    const token = generateNodeToken();
    const encoded = encodePairingString({
      nodeId: "node-ubuntu-b",
      url: "http://100.64.0.11:8765/mcp",
      token,
      os: "linux",
      capabilities: ["acp", "host-ops"],
    });
    assert.ok(encoded.startsWith("agy-pair-v1:"));

    const decoded = decodePairingString(encoded);
    assert.equal(decoded.nodeId, "node-ubuntu-b");
    assert.equal(decoded.token, token);
    assert.equal(decoded.url, "http://100.64.0.11:8765/mcp");
  });
});
