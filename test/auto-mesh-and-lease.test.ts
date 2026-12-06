import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  isTailscaleCgnatIpv4,
  normalizeRemoteIpv4,
  type DiscoveredNode,
} from "../src/cli-ops/discover.js";
import {
  buildPeerHookCommand,
  installPeerSkillInAgyConfig,
  syncPeerSkillsInAgyConfig,
  toPeerSkillName,
  upsertPeerHookInAgyConfig,
  upsertUnifiedRouterInAgyMcpConfig,
} from "../src/cli-ops/mcp-config.js";
import { addPeerFromPairingString, issuePairingForCaller } from "../src/cli-ops/pair.js";
import { handlePeerPreInvocationHook } from "../src/cli-ops/peer-hook.js";
import { createDefaultConfig, loadNodeConfig, saveNodeConfig } from "../src/config/store.js";
import { HostOps } from "../src/host-ops/index.js";
import { LoopGuard, MeshProtocolError, MeshServer } from "../src/mesh-server/index.js";
import { probeLiveMeshPeers, resolvePeerStrict } from "../src/peer-client/router.js";
import { buildSshTunnelArgs, SshTunnelManager } from "../src/peer-client/ssh-tunnel.js";
import type { AuditEntry } from "../src/types.js";
import { WorkspaceGuard, WorkspaceGuardError } from "../src/workspace-guard/index.js";

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      if (!addr || typeof addr === "string") {
        s.close();
        reject(new Error("Failed to allocate port"));
        return;
      }
      const { port } = addr;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("v0.3: Zero-Key Auto-Mesh, Security Checks, 3-Node Full Mesh & Write Lease", () => {
  let tmpBase: string;

  before(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-v03-"));
  });

  after(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("validates Tailscale CGNAT 100.64.0.0/10 addresses and IPv4-mapped IPv6 normalization", () => {
    assert.equal(normalizeRemoteIpv4("::ffff:100.80.1.2"), "100.80.1.2");
    assert.equal(normalizeRemoteIpv4("127.0.0.1"), "127.0.0.1");

    assert.equal(isTailscaleCgnatIpv4("100.64.0.1"), true);
    assert.equal(isTailscaleCgnatIpv4("100.127.255.254"), true);
    assert.equal(isTailscaleCgnatIpv4("100.63.255.255"), false);
    assert.equal(isTailscaleCgnatIpv4("100.128.0.1"), false);
    assert.equal(isTailscaleCgnatIpv4("192.168.1.10"), false);
    assert.equal(isTailscaleCgnatIpv4("127.0.0.1"), false);
  });

  it("enforces autoJoin flag, same-owner verifier, and callback URL source-IP match on /pair/auto-join", async () => {
    const portClosed = await allocateFreePort();
    const cfgClosed = createDefaultConfig({
      nodeId: "node-closed",
      bindHost: "127.0.0.1",
      port: portClosed,
      agyPath: "agy",
      os: "linux",
    });
    const srvClosed = new MeshServer(cfgClosed, {
      stateDir: path.join(tmpBase, "state-closed"),
      enableUi: false,
      enableAutoMeshReconciler: false,
    });
    await srvClosed.start();

    try {
      const h = (await (await fetch(`http://127.0.0.1:${portClosed}/health`)).json()) as {
        autoJoin?: boolean;
      };
      assert.equal(h.autoJoin, false);

      const r1 = await fetch(`http://127.0.0.1:${portClosed}/pair/auto-join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          peerNodeId: "node-x",
          peerUrl: "http://127.0.0.1:9999/mcp",
          tokenForAcceptor: "am_test_token_1234567890",
        }),
      });
      assert.equal(r1.status, 403);
    } finally {
      await srvClosed.stop();
    }

    const portOpen = await allocateFreePort();
    const cfgOpen = createDefaultConfig({
      nodeId: "node-open",
      bindHost: "127.0.0.1",
      port: portOpen,
      agyPath: "agy",
      os: "linux",
    });
    cfgOpen.autoJoin = true;

    let allowSource = false;
    const srvOpen = new MeshServer(cfgOpen, {
      stateDir: path.join(tmpBase, "state-open"),
      enableUi: false,
      enableAutoMeshReconciler: false,
      verifyAutoJoinSource: async () =>
        allowSource
          ? { ok: true }
          : { ok: false, reason: "External shared Tailscale node rejected." },
    });
    await srvOpen.start();

    try {
      // Untrusted external peer rejected with 403
      const rUntrusted = await fetch(`http://127.0.0.1:${portOpen}/pair/auto-join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          peerNodeId: "node-stranger",
          peerUrl: "http://127.0.0.1:9999/mcp",
          tokenForAcceptor: "am_test_token_1234567890",
        }),
      });
      assert.equal(rUntrusted.status, 403);

      // Trusted peer claiming a spoofed callback host rejected with 403
      allowSource = true;
      const rSpoof = await fetch(`http://127.0.0.1:${portOpen}/pair/auto-join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          peerNodeId: "node-spoof",
          peerUrl: "http://100.64.0.99:8765/mcp",
          tokenForAcceptor: "am_test_token_1234567890",
        }),
      });
      assert.equal(rSpoof.status, 403);
    } finally {
      await srvOpen.stop();
    }
  });

  it("forms a decentralized 3-node full mesh (A<->B, A<->C, B<->C) via zero-key auto-join with idempotent preservation", async () => {
    const portA = await allocateFreePort();
    const portB = await allocateFreePort();
    const portC = await allocateFreePort();

    const makeNode = (nodeId: string, port: number, discoverPorts: Array<{ id: string; port: number }>) => {
      const dir = path.join(tmpBase, nodeId);
      fs.mkdirSync(dir, { recursive: true });
      const configFile = path.join(dir, "config.json");
      const mcpConfigPath = path.join(dir, "mcp_config.json");
      const cfg = createDefaultConfig({
        nodeId,
        bindHost: "127.0.0.1",
        port,
        agyPath: "agy",
        os: "linux",
      });
      cfg.autoJoin = true;
      saveNodeConfig(configFile, cfg);

      const srv = new MeshServer(cfg, {
        configFile,
        stateDir: path.join(dir, "state"),
        mcpConfigPath,
        updateAgyMcpConfigOnPair: true,
        enableUi: false,
        enableAutoMeshReconciler: true,
        autoMeshIntervalMs: 60_000,
        verifyAutoJoinSource: async () => ({ ok: true }),
        autoMeshDiscoverFn: async (): Promise<DiscoveredNode[]> =>
          discoverPorts.map((p) => ({
            hostName: p.id,
            dnsName: p.id,
            ipv4: "127.0.0.1",
            os: "linux",
            online: true,
            self: p.id === nodeId,
            userId: 1001,
            sameOwner: true,
            shareeNode: false,
            port: p.port,
            meshDetected: true,
            meshNodeId: p.id,
            meshVersion: "0.2.0",
            capabilities: ["acp", "host-ops"],
            autoJoin: true,
          })),
      });
      return { srv, cfg, mcpConfigPath };
    };

    const livePeers: Array<{ id: string; port: number }> = [];
    const nodeA = makeNode("node-a", portA, livePeers);
    const nodeB = makeNode("node-b", portB, livePeers);
    const nodeC = makeNode("node-c", portC, livePeers);

    try {
      // 1. Node A starts alone -> discovers no peers, stays discoverable
      await nodeA.srv.start();
      livePeers.push({ id: "node-a", port: portA });
      const outA = await nodeA.srv.reconcileAutoMeshNow();
      assert.equal(outA.length, 0);
      assert.equal(nodeA.cfg.peers.length, 0);

      // 2. Node B starts -> discovers A and pairs bidirectionally (A <-> B)
      await nodeB.srv.start();
      livePeers.push({ id: "node-b", port: portB });
      const outB = await nodeB.srv.reconcileAutoMeshNow();
      assert.ok(outB.some((o) => o.peerNodeId === "node-a" && o.status === "paired"));
      assert.deepEqual(nodeA.cfg.peers.map((p) => p.nodeId), ["node-b"]);
      assert.deepEqual(nodeB.cfg.peers.map((p) => p.nodeId), ["node-a"]);

      // 3. Node C starts -> discovers BOTH A and B simultaneously and pairs directly with both!
      await nodeC.srv.start();
      livePeers.push({ id: "node-c", port: portC });
      const outC = await nodeC.srv.reconcileAutoMeshNow();
      assert.ok(outC.some((o) => o.peerNodeId === "node-a" && o.status === "paired"));
      assert.ok(outC.some((o) => o.peerNodeId === "node-b" && o.status === "paired"));

      // Verify full mesh: every node has the other two in peers & mcp_config.json
      const peerIdsA = nodeA.cfg.peers.map((p) => p.nodeId).sort();
      const peerIdsB = nodeB.cfg.peers.map((p) => p.nodeId).sort();
      const peerIdsC = nodeC.cfg.peers.map((p) => p.nodeId).sort();
      assert.deepEqual(peerIdsA, ["node-b", "node-c"]);
      assert.deepEqual(peerIdsB, ["node-a", "node-c"]);
      assert.deepEqual(peerIdsC, ["node-a", "node-b"]);

      const mcpC = JSON.parse(fs.readFileSync(nodeC.mcpConfigPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok("agy-mesh" in mcpC.mcpServers);
      assert.ok(!("peer-node-a" in mcpC.mcpServers));
      assert.ok(!("peer-node-b" in mcpC.mcpServers));

      // Live router dynamically probes newly joined peers without restart
      const probed = await probeLiveMeshPeers(nodeC.cfg, true);
      assert.equal(probed.selfNodeId, "node-c");
      assert.deepEqual(probed.peers.map((p) => p.nodeId).sort(), ["node-a", "node-b"]);
      assert.ok(probed.peers.every((p) => p.online));

      // 3. Verify real authenticated /status works across all 3 pairs (including B <-> C directly!)
      const bToC = nodeB.cfg.peers.find((p) => p.nodeId === "node-c")!;
      const stBC = await fetch(`http://127.0.0.1:${portC}/status`, {
        headers: { Authorization: `Bearer ${bToC.token}` },
      });
      assert.equal(stBC.status, 200);

      // 4. Re-sending auto-join while healthy preserves existing active token (idempotent)
      const beforeTokenAForB = nodeA.cfg.peers.find((p) => p.nodeId === "node-b")!.token;
      const dupRes = await fetch(`http://127.0.0.1:${portA}/pair/auto-join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          peerNodeId: "node-b",
          peerUrl: `http://127.0.0.1:${portB}/mcp`,
          tokenForAcceptor: "am_should_not_overwrite_healthy_token",
        }),
      });
      assert.equal(dupRes.status, 200);
      const dupBody = (await dupRes.json()) as { alreadyPaired?: boolean };
      assert.equal(dupBody.alreadyPaired, true);
      assert.equal(nodeA.cfg.peers.find((p) => p.nodeId === "node-b")!.token, beforeTokenAForB);
    } finally {
      await Promise.all([nodeA.srv.stop(), nodeB.srv.stop(), nodeC.srv.stop()]);
    }
  });

  it("enforces 60s sliding single-writer lease on host_edit while allowing concurrent reads", () => {
    const wsDir = path.join(tmpBase, "shared-ws");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "app.ts"), "export const v = 1;\n", "utf8");

    const audits: AuditEntry[] = [];
    const guard = new WorkspaceGuard([{ id: "shared", path: wsDir, access: "readwrite" }]);
    const hostOps = new HostOps({
      guard,
      commandLogsDir: path.join(tmpBase, "lease-logs"),
      screenshotsDir: path.join(tmpBase, "lease-shots"),
      onAudit: (e) => audits.push(e),
    });

    // Peer B writes -> acquires 60s sliding write lease
    hostOps.hostEdit("node-b", {
      workspaceId: "shared",
      relativePath: "app.ts",
      mode: "replace",
      target: "v = 1",
      replacement: "v = 2",
    });

    // Peer B can continue writing on its own lease
    hostOps.hostEdit("node-b", {
      workspaceId: "shared",
      relativePath: "app.ts",
      mode: "replace",
      target: "v = 2",
      replacement: "v = 3",
    });

    // Peer C can read & grep concurrently without any lock conflict
    const readC = hostOps.hostRead("node-c", { workspaceId: "shared", relativePath: "app.ts" });
    assert.ok(readC.content.includes("v = 3"));
    const grepC = hostOps.hostGrep("node-c", { workspaceId: "shared", pattern: "v = 3" });
    assert.equal(grepC.matches.length, 1);

    // Peer C attempting to write the same workspace within 60s is rejected with WRITE_LEASE_CONFLICT
    assert.throws(
      () =>
        hostOps.hostEdit("node-c", {
          workspaceId: "shared",
          relativePath: "app.ts",
          mode: "write",
          content: "CLOBBERED BY C\n",
        }),
      (err: unknown) => err instanceof WorkspaceGuardError && err.code === "WRITE_LEASE_CONFLICT",
    );

    // File remains intact and denied audit is recorded
    assert.equal(fs.readFileSync(path.join(wsDir, "app.ts"), "utf8"), "export const v = 3;\n");
    assert.ok(audits.some((a) => a.callerNodeId === "node-c" && a.tool === "host_edit" && a.status === "denied"));
  });

  it("blocks 3-node delegation cycles (A -> B -> C -> A) cleanly", () => {
    const guardA = new LoopGuard("node-a", 4);
    const now = Date.now();
    assert.throws(
      () =>
        guardA.validateDelegation(
          "node-c",
          {
            rootTaskId: "root_3hop",
            parentTaskId: "t_c",
            ancestors: ["node-a", "node-b", "node-c"],
            deadlineEpochMs: now + 60_000,
            maxDepth: 4,
          },
          now,
        ),
      (err: unknown) => err instanceof MeshProtocolError && err.code === "LOOP_DETECTED",
    );
  });

  it("enforces strict peer resolution, migrates mcp_config.json to single agy-mesh router, and installs /peer skill", () => {
    const cfg = createDefaultConfig({
      nodeId: "node-a",
      bindHost: "127.0.0.1",
      port: 8765,
      agyPath: "agy",
      os: "windows",
    });
    cfg.peers.push({
      nodeId: "node-b",
      url: "http://100.64.0.11:8765/mcp",
      token: "am_valid_token_1234567890",
      os: "linux",
      addedAt: new Date().toISOString(),
    });

    const okExact = resolvePeerStrict(cfg, "node-b");
    assert.equal(okExact.ok, true);
    const okPrefixed = resolvePeerStrict(cfg, "peer-node-b");
    assert.equal(okPrefixed.ok, true);

    // Unknown peer is NEVER silently rerouted to node-b
    const unknown = resolvePeerStrict(cfg, "node-missing");
    assert.equal(unknown.ok, false);
    if (!unknown.ok) {
      assert.ok(unknown.errorText.includes("unknown_peer"));
      assert.ok(unknown.errorText.includes("node-b"));
    }

    // mcp_config migration removes legacy agy-mesh peer-* entries while keeping unrelated user MCPs
    const mcpPath = path.join(tmpBase, "router-mcp", "mcp_config.json");
    fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
    fs.writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          mcpServers: {
            "peer-node-b": {
              command: process.execPath,
              args: ["/opt/agy-mesh/dist/src/cli.js", "peer", "--peer", "node-b"],
            },
            "custom-user-mcp": {
              command: "custom-bin",
              args: ["--serve"],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const mig1 = upsertUnifiedRouterInAgyMcpConfig({
      mcpConfigPath: mcpPath,
      cliScriptPath: "/opt/agy-mesh/dist/src/cli.js",
      removeLegacyPeerEntries: true,
    });
    assert.equal(mig1.changed, true);
    assert.deepEqual(mig1.removedLegacyEntries, ["peer-node-b"]);

    const parsedMcp = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok("agy-mesh" in parsedMcp.mcpServers);
    assert.ok("custom-user-mcp" in parsedMcp.mcpServers);
    assert.ok(!("peer-node-b" in parsedMcp.mcpServers));

    // Second call is an exact zero-write no-op (no churn for agy --resume)
    const mig2 = upsertUnifiedRouterInAgyMcpConfig({
      mcpConfigPath: mcpPath,
      cliScriptPath: "/opt/agy-mesh/dist/src/cli.js",
      removeLegacyPeerEntries: true,
    });
    assert.equal(mig2.changed, false);

    // Global /peer skill installs cleanly without touching GEMINI.md
    const skillsDir = path.join(tmpBase, "router-skills");
    const sk1 = installPeerSkillInAgyConfig(skillsDir);
    assert.equal(sk1.changed, true);
    const skillText = fs.readFileSync(sk1.skillFile, "utf8");
    assert.ok(skillText.includes("name: peer"));
    assert.ok(skillText.includes("agy-mesh/mesh_peers"));
    const sk2 = installPeerSkillInAgyConfig(skillsDir);
    assert.equal(sk2.changed, false);
  });

  it("syncs per-peer Tab-completable skills, merges hooks.json safely, and handles zero-LLM PreInvocation hook", async () => {
    const skillsDir = path.join(tmpBase, "tab-skills");
    // Pre-create an unrelated user-authored skill whose name happens to start with peer-
    const customSkillDir = path.join(skillsDir, "peer-custom-user");
    fs.mkdirSync(customSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(customSkillDir, "SKILL.md"),
      "---\nname: peer-custom-user\ndescription: User skill\n---\nKeep me.\n",
      "utf8",
    );

    const peersInitial = [
      {
        nodeId: "node-alpha",
        url: "http://100.64.0.21:8765/mcp",
        token: "am_tok_alpha_1234567890",
        os: "linux" as const,
        addedAt: new Date().toISOString(),
      },
      {
        nodeId: "Win_Box",
        url: "http://100.64.0.22:8765/mcp",
        token: "am_tok_win_1234567890",
        os: "windows" as const,
        addedAt: new Date().toISOString(),
      },
    ];

    assert.equal(toPeerSkillName("Win_Box"), "peer-win-box");

    const sync1 = syncPeerSkillsInAgyConfig({ skillsDir, peers: peersInitial });
    assert.equal(sync1.changed, true);
    assert.deepEqual(
      sync1.peerSkills.map((p) => p.skillName),
      ["peer-node-alpha", "peer-win-box"],
    );
    assert.ok(fs.readFileSync(path.join(skillsDir, "peer-node-alpha", "SKILL.md"), "utf8").includes('peer="node-alpha"'));
    assert.ok(fs.readFileSync(path.join(skillsDir, "peer-win-box", "SKILL.md"), "utf8").includes('peer="Win_Box"'));

    // Removing Win_Box prunes only managed peer-win-box while keeping user-authored peer-custom-user
    const sync2 = syncPeerSkillsInAgyConfig({ skillsDir, peers: [peersInitial[0]!] });
    assert.equal(sync2.changed, true);
    assert.deepEqual(sync2.removedSkills, ["peer-win-box"]);
    assert.equal(fs.existsSync(path.join(skillsDir, "peer-win-box")), false);
    assert.equal(fs.existsSync(path.join(customSkillDir, "SKILL.md")), true);

    // hooks.json preserves existing user hooks and merges agy-mesh-peer idempotently
    const hooksFile = path.join(tmpBase, "hooks", "hooks.json");
    fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({ "user-lint": { PostToolUse: [] } }, null, 2),
      "utf8",
    );
    const hk1 = upsertPeerHookInAgyConfig({
      hooksFile,
      cliScriptPath: "/opt/agy-mesh/dist/src/cli.js",
      nodeExecutable: "/usr/bin/node",
      platform: "linux",
    });
    assert.equal(hk1.changed, true);
    const parsedHooks = JSON.parse(fs.readFileSync(hooksFile, "utf8")) as Record<string, unknown>;
    assert.ok("user-lint" in parsedHooks);
    assert.ok("agy-mesh-peer" in parsedHooks);
    const hk2 = upsertPeerHookInAgyConfig({
      hooksFile,
      cliScriptPath: "/opt/agy-mesh/dist/src/cli.js",
      nodeExecutable: "/usr/bin/node",
      platform: "linux",
    });
    assert.equal(hk2.changed, false);

    // Windows cmd /c quoting uses `call "..." "..."` pointing to zero-dep peer-hook-bin.js
    const winCmd = buildPeerHookCommand({
      cliScriptPath: "C:\\Program Files\\agy-mesh\\dist\\src\\cli.js",
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
    });
    assert.ok(winCmd.startsWith('call "C:\\Program Files\\nodejs\\node.exe" '));
    assert.ok(winCmd.endsWith('peer-hook-bin.js"'));

    // PreInvocation hook behavior (zero-LLM instant listing & validation)
    const cfgFile = path.join(tmpBase, "hook-cfg", "config.json");
    const cfg = createDefaultConfig({
      nodeId: "node-main",
      bindHost: "127.0.0.1",
      port: 8765,
      agyPath: "agy",
      os: "windows",
    });
    cfg.peers.push(...peersInitial);
    saveNodeConfig(cfgFile, cfg);

    const mockProbe = async (c: typeof cfg) =>
      c.peers.map((p) => ({
        nodeId: p.nodeId,
        os: p.os ?? "unknown",
        url: p.url,
        online: true,
        busy: false,
        activeTasks: 0,
        maxSlots: 1,
        detail: "IDLE 0/1",
      }));

    // 1. Normal user prompt -> empty pass-through
    assert.deepEqual(
      await handlePeerPreInvocationHook(
        { invocationNum: 1, lastUserInput: "fix the unit tests" },
        { configFile: cfgFile, probePeersFn: mockProbe },
      ),
      {},
    );

    // 2. Subsequent invocation in same turn -> empty pass-through (no loop)
    assert.deepEqual(
      await handlePeerPreInvocationHook(
        { invocationNum: 2, lastUserInput: "/peer" },
        { configFile: cfgFile, probePeersFn: mockProbe },
      ),
      {},
    );

    // 3. Bare `/peer` -> instant terminate with user_markdown table (0 LLM calls)
    const bareRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(bareRes.terminationBehavior, "terminate");
    const bareMd = String(bareRes.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "");
    assert.ok(bareMd.includes("/peer-node-alpha"));
    assert.ok(bareMd.includes("/peer-win-box"));

    // 4. Bare `/peer-node-alpha` -> instant status card (0 LLM calls)
    const bareAliasRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer-node-alpha" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(bareAliasRes.terminationBehavior, "terminate");
    const aliasMd = String(bareAliasRes.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown ?? "");
    assert.ok(aliasMd.includes("node-alpha"));

    // 5. Typo `/peer 999 check logs` and `/peer-999 check logs` -> instant terminate (0 LLM calls)
    const badSpaceRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer 999 check logs" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(badSpaceRes.terminationBehavior, "terminate");
    const badAliasRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer-999 check logs" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(badAliasRes.terminationBehavior, "terminate");

    // 6. Valid `/peer-win-box run build` -> passes through with strict validated peer="Win_Box"
    const validRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer-win-box run build" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(validRes.terminationBehavior, undefined);
    const validMsg = validRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(validMsg.includes('peer="Win_Box"'));

    // 7. Natural-language `/peer 帮我检查日志` -> passes through with pre-injected live peers
    const nlRes = await handlePeerPreInvocationHook(
      { invocationNum: 1, lastUserInput: "/peer 帮我检查日志" },
      { configFile: cfgFile, probePeersFn: mockProbe },
    );
    assert.equal(nlRes.terminationBehavior, undefined);
    const nlMsg = nlRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(nlMsg.includes("node-alpha") && nlMsg.includes("Win_Box"));
  });

  it("supports JIT ephemeral SSH tunnels: STANDBY when idle, auto plug-in on task, immediate unplug on terminal, and clean re-plug on recurring cron", async () => {
    const tunnelCfg = {
      sshTarget: "deploy@203.0.113.10",
      sshPort: 2222,
      localPort: 18765,
      remotePort: 8765,
      reversePort: 18766,
      idleCloseSeconds: 1,
    };

    const args = buildSshTunnelArgs(tunnelCfg, { bindHost: "100.64.0.10", port: 8765 });
    assert.ok(args.includes("ForwardAgent=no"));
    assert.ok(args.includes("ForwardX11=no"));
    assert.ok(args.includes("ExitOnForwardFailure=yes"));
    assert.ok(args.includes("127.0.0.1:18765:127.0.0.1:8765"));
    assert.ok(args.includes("127.0.0.1:18766:100.64.0.10:8765"));
    assert.equal(args[args.length - 1], "deploy@203.0.113.10");

    // 0.0.0.0 bindHost maps cleanly to 127.0.0.1 for -R target
    const argsWildcard = buildSshTunnelArgs(tunnelCfg, { bindHost: "0.0.0.0", port: 8765 });
    assert.ok(argsWildcard.includes("127.0.0.1:18766:127.0.0.1:8765"));

    let spawnCount = 0;
    let killCount = 0;
    const disconnects: string[] = [];

    const mgr = new SshTunnelManager({
      onDisconnect: (id) => disconnects.push(id),
      spawnFn: () => {
        spawnCount += 1;
        return {
          pid: 9000 + spawnCount,
          kill: () => {
            killCount += 1;
          },
          onExit: () => undefined,
        };
      },
      waitReadyFn: async () => undefined,
    });

    // Passive probe keeps tunnel unplugged (STANDBY)
    const cfg = createDefaultConfig({
      nodeId: "node-main",
      bindHost: "100.64.0.10",
      port: 8765,
      agyPath: "agy",
      os: "windows",
    });
    cfg.peers.push({
      nodeId: "vps-box",
      url: "http://127.0.0.1:18765/mcp",
      token: "am_vps_token_1234567890",
      os: "linux",
      sshTunnel: tunnelCfg,
      addedAt: new Date().toISOString(),
    });
    const probed = await probeLiveMeshPeers(cfg, true, 1000, (id) => mgr.isOpen(id));
    assert.equal(probed.peers[0]?.detail, "STANDBY (on-demand SSH)");
    assert.equal(spawnCount, 0);
    assert.equal(mgr.isOpen("vps-box"), false);

    // Cron Run #1: plug in -> mark active -> stays open -> terminal -> immediate unplug
    await mgr.ensureConnected("vps-box", tunnelCfg, { bindHost: cfg.bindHost, port: cfg.port });
    assert.equal(spawnCount, 1);
    assert.equal(mgr.isOpen("vps-box"), true);
    mgr.markTaskActive("vps-box", "t_cron_1");
    mgr.scheduleIdleCloseIfNoTasks("vps-box"); // ignored while task active
    assert.equal(mgr.isOpen("vps-box"), true);
    mgr.markTaskDone("vps-box", "t_cron_1");
    assert.equal(mgr.isOpen("vps-box"), false);
    assert.equal(killCount, 1);
    assert.deepEqual(disconnects, ["vps-box"]);

    // Cron Run #2 (20 min later): cleanly re-plugs and unplugs again
    await mgr.ensureConnected("vps-box", tunnelCfg, { bindHost: cfg.bindHost, port: cfg.port });
    assert.equal(spawnCount, 2);
    assert.equal(mgr.isOpen("vps-box"), true);
    mgr.markTaskActive("vps-box", "t_cron_2");
    mgr.markTaskDone("vps-box", "t_cron_2");
    assert.equal(mgr.isOpen("vps-box"), false);
    assert.equal(killCount, 2);
    assert.deepEqual(disconnects, ["vps-box", "vps-box"]);

    // pair add --url --ssh-tunnel syncs unified MCP router and /peer-vps-box skill
    const vpsCfgDir = path.join(tmpBase, "vps-pair-src");
    const localCfgDir = path.join(tmpBase, "vps-pair-dst");
    const mcpPath = path.join(tmpBase, "vps-pair-mcp", "mcp_config.json");
    saveNodeConfig(
      path.join(vpsCfgDir, "config.json"),
      createDefaultConfig({
        nodeId: "vps-box",
        bindHost: "127.0.0.1",
        port: 8765,
        agyPath: "agy",
        os: "linux",
      }),
    );
    saveNodeConfig(path.join(localCfgDir, "config.json"), { ...cfg, peers: [] });
    const issued = issuePairingForCaller({ callerNodeId: "node-main", configDir: vpsCfgDir });
    const added = addPeerFromPairingString({
      pairingString: issued.pairingString,
      cliScriptPath: "/opt/agy-mesh/dist/src/cli.js",
      configDir: localCfgDir,
      mcpConfigPath: mcpPath,
      urlOverride: "http://127.0.0.1:18765/mcp",
      sshTunnel: tunnelCfg,
    });
    assert.equal(added.peerNodeId, "vps-box");
    assert.equal(added.peerUrl, "http://127.0.0.1:18765/mcp");
    const reloaded = loadNodeConfig(path.join(localCfgDir, "config.json"));
    assert.equal(reloaded.peers[0]?.sshTunnel?.sshTarget, "deploy@203.0.113.10");
    assert.equal(reloaded.peers[0]?.sshTunnel?.reversePort, 18766);
    assert.equal(fs.existsSync(path.join(path.dirname(mcpPath), "skills", "peer-vps-box", "SKILL.md")), true);
  });
});
