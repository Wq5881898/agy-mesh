import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  AcpRunner,
  buildGrantedHostOpsAllowlist,
  classifyAcpError,
  detectTerminalQuotaError,
  isPermissionTitleAutoApproved,
} from "../src/acp-runner/index.js";
import { removePeerFromAgyMcpConfig, upsertPeerInAgyMcpConfig } from "../src/cli-ops/mcp-config.js";
import { pairWithRemoteCode } from "../src/cli-ops/pair.js";
import { watchRemoteTask } from "../src/cli-ops/watch.js";
import { createDefaultConfig, loadNodeConfig, saveNodeConfig } from "../src/config/store.js";
import { inlineReferencedLocalBrainArtifacts, MeshServer } from "../src/mesh-server/index.js";
import { TaskStore } from "../src/mesh-server/task-store.js";

function createMockAcpAgent(
  behavior:
    | "ok"
    | "needs_approval"
    | "granted_mcp_tool"
    | "ungranted_mcp_tool"
    | "hang"
    | "slow_cancel"
    | "finishing_text_near_timeout"
    | "schedule_wait"
    | "long_in_progress_tool"
    | "quota_end_turn",
): acp.AgentApp {
  return acp
    .agent({ name: "mock-agy" })
    .onRequest(acp.methods.agent.initialize, async () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: { image: true },
      },
    }))
    .onRequest(acp.methods.agent.session.new, async () => ({
      sessionId: "sess_mock_1",
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept Edits" },
          { id: "plan", name: "Plan" },
        ],
      },
    }))
    .onRequest(acp.methods.agent.session.setMode, async () => ({}))
    .onNotification(acp.methods.agent.session.cancel, () => {
      // handled via signal / polling
    })
    .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
      const sid = ctx.params.sessionId;
      // Emit a thought chunk that MUST be ignored by AcpRunner
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "SECRET_INTERNAL_THOUGHT" },
        },
      });

      if (behavior === "needs_approval") {
        await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: {
            toolCallId: "tc_1",
            title: "Run destructive command",
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        return { stopReason: "cancelled" };
      }

      if (behavior === "granted_mcp_tool") {
        const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: {
            toolCallId: "tc_mcp_read",
            title: "Run mcp_peer-node-a_host_read",
          },
          options: [
            { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always_id", name: "Allow always", kind: "allow_always" },
            { optionId: "reject_id", name: "Reject", kind: "reject_once" },
          ],
        });
        const approved =
          perm.outcome.outcome === "selected" && perm.outcome.optionId === "allow_once_id";
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: approved ? "MCP_HOST_READ_APPROVED" : "DENIED" },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "ungranted_mcp_tool") {
        await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId: sid,
          toolCall: {
            toolCallId: "tc_mcp_submit",
            title: "Run mcp_peer-node-a_task_submit",
          },
          options: [
            { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_id", name: "Reject", kind: "reject_once" },
          ],
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "finishing_text_near_timeout") {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Almost done writing final report..." },
          },
        });
        await new Promise((r) => setTimeout(r, 260));
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " DONE." },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "schedule_wait") {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_sched",
            title: "Run schedule",
            status: "completed",
          },
        });
        // Stay completely silent longer than idleWatchdogSeconds (simulating 30m timer wait)
        await new Promise((r) => setTimeout(r, 320));
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "SCHEDULE_TIMER_WOKE_AND_COMPLETED" },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "long_in_progress_tool") {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_long_cmd",
            title: "MCP Tool host_run_command",
            status: "in_progress",
          },
        });
        // Stay silent while tool is actively running longer than idleWatchdogSeconds
        await new Promise((r) => setTimeout(r, 320));
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_long_cmd",
            title: "MCP Tool host_run_command",
            status: "completed",
          },
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "LONG_TOOL_COMPLETED" },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "quota_end_turn") {
        await new Promise((r) => setTimeout(r, 80));
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 94h48m50s.",
            },
          },
        });
        return { stopReason: "end_turn" };
      }

      if (behavior === "hang" || behavior === "slow_cancel") {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_step1",
            title: "Run mcp_peer-node_host_run_command",
            status: "completed",
          },
        });
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PARTIAL_PROGRESS_CHECKPOINT" },
          },
        });
        await new Promise((r) => setTimeout(r, 1500));
        return { stopReason: "cancelled" };
      }

      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_read",
          title: "host_read src/app.ts",
          status: "completed",
        },
      });

      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Fixed bug and verified tests." },
        },
      });

      return { stopReason: "end_turn" };
    });
}

describe("Stage 2: ACP Runner & Error Classification", () => {
  it("classifies quota_exhausted vs account_suspended accurately", () => {
    assert.equal(classifyAcpError("HTTP 429 quota exceeded"), "quota_exhausted");
    assert.equal(classifyAcpError("Account suspended for Terms of Service violation"), "account_suspended");
    assert.equal(classifyAcpError("Unauthenticated: login required"), "auth_expired");
    assert.equal(classifyAcpError("Verification required (CAPTCHA)"), "needs_verification");
  });

  it("streams text updates while stripping agent_thought_chunk", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const out = await runner.run({
      taskId: "t_ok",
      cwd: process.cwd(),
      prompt: "Say hello",
      mode: "accept-edits",
      timeoutSeconds: 10,
      inProcessAgent: createMockAcpAgent("ok"),
    });

    assert.equal(out.status, "completed");
    assert.equal(out.summary, "Fixed bug and verified tests.");
    assert.ok(!out.summary.includes("SECRET_INTERNAL_THOUGHT"));
    assert.ok(out.toolEvents.some((e) => e.includes("host_read")));
  });

  it("stops cleanly with needs_approval when agent requests unapproved permission", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const out = await runner.run({
      taskId: "t_perm",
      cwd: process.cwd(),
      prompt: "Do risky op",
      mode: "accept-edits",
      timeoutSeconds: 10,
      inProcessAgent: createMockAcpAgent("needs_approval"),
    });

    assert.equal(out.status, "needs_approval");
    assert.equal(out.errorCategory, "permission_denied");
    assert.ok(out.summary.includes("Run destructive command"));
  });

  it("auto-approves only explicitly granted caller reverse host_ops MCP tools", async () => {
    const readonlyAllow = buildGrantedHostOpsAllowlist("peer-node-a", "readonly");
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_read", readonlyAllow), true);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_grep", readonlyAllow), true);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_edit", readonlyAllow), false);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_run_command", readonlyAllow), false);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-other_host_read", readonlyAllow), false);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_read extra", readonlyAllow), false);

    const readwriteAllow = buildGrantedHostOpsAllowlist("peer-node-a", "readwrite");
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_edit", readwriteAllow), true);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_host_run_command", readwriteAllow), true);
    assert.equal(isPermissionTitleAutoApproved("Run mcp_peer-node-a_task_submit", readwriteAllow), false);

    const runner = new AcpRunner({ agyPath: "agy" });
    const okOut = await runner.run({
      taskId: "t_mcp_ok",
      cwd: process.cwd(),
      prompt: "Read caller file",
      mode: "accept-edits",
      timeoutSeconds: 10,
      autoApproveMcpTools: readwriteAllow,
      inProcessAgent: createMockAcpAgent("granted_mcp_tool"),
    });
    assert.equal(okOut.status, "completed");
    assert.equal(okOut.summary, "MCP_HOST_READ_APPROVED");

    const deniedOut = await runner.run({
      taskId: "t_mcp_denied",
      cwd: process.cwd(),
      prompt: "Try ungranted task_submit",
      mode: "accept-edits",
      timeoutSeconds: 10,
      autoApproveMcpTools: readwriteAllow,
      inProcessAgent: createMockAcpAgent("ungranted_mcp_tool"),
    });
    assert.equal(deniedOut.status, "needs_approval");
    assert.equal(deniedOut.errorCategory, "permission_denied");
    assert.ok(deniedOut.summary.includes("mcp_peer-node-a_task_submit"));

    const openOut = await runner.run({
      taskId: "t_auto_all",
      cwd: process.cwd(),
      prompt: "Run local shell",
      mode: "accept-edits",
      timeoutSeconds: 10,
      autoApproveAll: true,
      inProcessAgent: createMockAcpAgent("needs_approval"),
    });
    assert.notEqual(openOut.status, "needs_approval");
  });

  it("cancels an active ACP turn cleanly", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const handle = runner.start({
      taskId: "t_cancel",
      cwd: process.cwd(),
      prompt: "Wait forever",
      mode: "plan",
      timeoutSeconds: 10,
      inProcessAgent: createMockAcpAgent("slow_cancel"),
    });
    await new Promise((r) => setTimeout(r, 80));
    await handle.cancel("User requested cancel");
    const out = await handle.promise;
    assert.equal(out.status, "cancelled");
    assert.ok(out.summary.includes("PARTIAL_PROGRESS_CHECKPOINT"));
    assert.ok(out.summary.includes("Completed 1 tool call(s)"));
  });

  it("preserves partial output and tool progress when total timeout expires", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const out = await runner.run({
      taskId: "t_timeout_partial",
      cwd: process.cwd(),
      prompt: "Long run",
      mode: "accept-edits",
      timeoutSeconds: 0.25,
      inProcessAgent: createMockAcpAgent("hang"),
    });
    assert.equal(out.status, "timed_out");
    assert.equal(out.errorCategory, "timeout");
    assert.ok(out.summary.includes("PARTIAL_PROGRESS_CHECKPOINT"));
    assert.ok(out.summary.includes("Run mcp_peer-node_host_run_command (completed)"));
  });

  it("grants writing grace period when total timeout fires while agent is actively streaming final text", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const out = await runner.run({
      taskId: "t_writing_grace",
      cwd: process.cwd(),
      prompt: "Finish final words",
      mode: "accept-edits",
      timeoutSeconds: 0.12,
      writingGraceSeconds: 0.6,
      inProcessAgent: createMockAcpAgent("finishing_text_near_timeout"),
    });
    assert.equal(out.status, "completed");
    assert.equal(out.summary, "Almost done writing final report... DONE.");
  });

  it("suspends idle watchdog during schedule timer waits and long in-progress tool calls", async () => {
    const runner = new AcpRunner({ agyPath: "agy" });
    const schedOut = await runner.run({
      taskId: "t_sched_wait",
      cwd: process.cwd(),
      prompt: "Wait for scheduled timer",
      mode: "accept-edits",
      timeoutSeconds: 10,
      idleWatchdogSeconds: 0.12,
      inProcessAgent: createMockAcpAgent("schedule_wait"),
    });
    assert.equal(schedOut.status, "completed");
    assert.equal(schedOut.summary, "SCHEDULE_TIMER_WOKE_AND_COMPLETED");

    const longToolOut = await runner.run({
      taskId: "t_long_tool",
      cwd: process.cwd(),
      prompt: "Run long command",
      mode: "accept-edits",
      timeoutSeconds: 10,
      idleWatchdogSeconds: 0.12,
      inProcessAgent: createMockAcpAgent("long_in_progress_tool"),
    });
    assert.equal(longToolOut.status, "completed");
    assert.equal(longToolOut.summary, "LONG_TOOL_COMPLETED");
  });

  it("passively reclassifies end_turn quota exhaustion as failed/quota_exhausted and wakes watchRemoteTask immediately", async () => {
    const q1 = detectTerminalQuotaError(
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 94h48m50s.",
    );
    assert.equal(q1.isQuotaError, true);
    assert.equal(q1.resetIn, "94h48m50s");

    // Must NOT false-positive on ordinary long reports mentioning the word "quota"
    const normalReport = `Completed refactoring of billing module. ${"Details. ".repeat(80)} Updated quota display formatting in settings panel.`;
    assert.equal(detectTerminalQuotaError(normalReport).isQuotaError, false);

    // AcpRunner turns end_turn quota message into failed + quota_exhausted
    const runner = new AcpRunner({ agyPath: "agy" });
    const out = await runner.run({
      taskId: "t_quota_end_turn",
      cwd: process.cwd(),
      prompt: "Do work",
      mode: "accept-edits",
      timeoutSeconds: 10,
      inProcessAgent: createMockAcpAgent("quota_end_turn"),
    });
    assert.equal(out.status, "failed");
    assert.equal(out.errorCategory, "quota_exhausted");
    assert.ok(out.summary.includes("Individual quota reached"));

    // watchRemoteTask with 300s long-poll wakes up in <1s when remote hits quota_exhausted
    const allocPort = async (): Promise<number> =>
      new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once("error", reject);
        s.listen(0, "127.0.0.1", () => {
          const a = s.address();
          if (!a || typeof a === "string") {
            s.close();
            reject(new Error("no port"));
            return;
          }
          s.close(() => resolve(a.port));
        });
      });

    const tmpWatch = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-watch-"));
    let server: MeshServer | null = null;
    try {
      const port = await allocPort();
      const wsDir = path.join(tmpWatch, "ws");
      fs.mkdirSync(wsDir, { recursive: true });
      const srvCfg = createDefaultConfig({
        nodeId: "node-remote",
        bindHost: "127.0.0.1",
        port,
        agyPath: "agy",
        os: "linux",
      });
      srvCfg.workspaces.push({ id: "ws", path: wsDir, access: "readwrite" });
      server = new MeshServer(srvCfg, {
        stateDir: path.join(tmpWatch, "state-remote"),
        enableUi: false,
        inProcessAgentFactory: () => createMockAcpAgent("quota_end_turn"),
      });
      await server.start();
      const win = server.openPairingWindow(60);

      const callerCfgDir = path.join(tmpWatch, "cfg-caller");
      const callerCfg = createDefaultConfig({
        nodeId: "node-caller",
        bindHost: "127.0.0.1",
        port: await allocPort(),
        agyPath: "agy",
        os: "windows",
      });
      saveNodeConfig(path.join(callerCfgDir, "config.json"), callerCfg);
      await pairWithRemoteCode({
        targetHost: "127.0.0.1",
        port,
        code: win.code,
        cliScriptPath: process.argv[1] || "cli.js",
        configDir: callerCfgDir,
        skipMcpConfig: true,
      });

      const paired = loadNodeConfig(path.join(callerCfgDir, "config.json")).peers[0]!;
      const client = new Client({ name: "watch-test", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(paired.url), {
          requestInit: { headers: { Authorization: `Bearer ${paired.token}` } },
        }),
      );
      const subRes = await client.callTool({
        name: "task_submit",
        arguments: {
          request_id: "req_watch_quota_1",
          task: "Trigger quota",
          workspace_id: "ws",
          mode: "plan",
        },
      });
      const subText = (subRes.content as Array<{ type: string; text: string }>)[0]!.text;
      const taskId = (JSON.parse(subText) as { taskId: string }).taskId;
      await client.close();

      const t0 = Date.now();
      const watched = await watchRemoteTask({
        peerNodeId: "node-remote",
        taskId,
        waitSeconds: 300,
        configFile: path.join(callerCfgDir, "config.json"),
      });
      const elapsedMs = Date.now() - t0;
      assert.equal(watched.quotaExhausted, true);
      assert.equal(watched.status, "failed");
      assert.equal(watched.errorCategory, "quota_exhausted");
      assert.equal(watched.exitCode, 2);
      assert.ok(watched.formattedMessage.includes("[ALERT: QUOTA_EXHAUSTED]"));
      assert.ok(elapsedMs < 5000, `Expected instant wakeup <5s, got ${elapsedMs}ms`);
    } finally {
      await server?.stop().catch(() => undefined);
      fs.rmSync(tmpWatch, { recursive: true, force: true });
    }
  });
});

describe("Stage 2: MeshServer Streamable HTTP, PIN Pairing, MCP Tools & UI", () => {
  let tmpBase: string;
  let wsB: string;
  let cfgDirA: string;
  let cfgDirB: string;
  let stateDirB: string;
  let mcpConfigA: string;
  let serverB: MeshServer;
  let portB: number;

  before(async () => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mesh-s2-"));
    wsB = path.join(tmpBase, "ws-b");
    cfgDirA = path.join(tmpBase, "cfg-a");
    cfgDirB = path.join(tmpBase, "cfg-b");
    stateDirB = path.join(tmpBase, "state-b");
    mcpConfigA = path.join(tmpBase, "agy-a", "mcp_config.json");

    fs.mkdirSync(path.join(wsB, "src"), { recursive: true });
    fs.writeFileSync(path.join(wsB, "src", "demo.ts"), "export const v = 1;\n", "utf8");

    // Pre-existing MCP server on A must be preserved when pairing adds peer-node-b
    fs.mkdirSync(path.dirname(mcpConfigA), { recursive: true });
    fs.writeFileSync(
      mcpConfigA,
      JSON.stringify({ mcpServers: { "existing-tool": { command: "echo", args: ["ok"] } } }, null, 2),
      "utf8",
    );

    const configA = createDefaultConfig({
      nodeId: "node-a",
      bindHost: "127.0.0.1",
      port: 18765,
      agyPath: "agy",
      os: "windows",
      workspaces: [],
    });
    saveNodeConfig(path.join(cfgDirA, "config.json"), configA);

    const freePortB = await new Promise<number>((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const a = s.address();
        const p = a && typeof a === "object" ? a.port : 28765;
        s.close(() => resolve(p));
      });
    });

    const configB = createDefaultConfig({
      nodeId: "node-b",
      bindHost: "127.0.0.1",
      port: freePortB,
      agyPath: "agy",
      os: "linux",
      workspaces: [{ id: "demo", path: wsB, access: "readwrite" }],
    });
    saveNodeConfig(path.join(cfgDirB, "config.json"), configB);

    serverB = new MeshServer(configB, {
      configFile: path.join(cfgDirB, "config.json"),
      stateDir: stateDirB,
      enableUi: true,
      inProcessAgentFactory: () => createMockAcpAgent("ok"),
    });
    const addr = await serverB.start();
    portB = addr.port;
  });

  after(async () => {
    await serverB.stop();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it("serves public /health, rejects unauthenticated /status and /mcp, pairs via 6-digit PIN, and runs bidirectional MCP tools + /ui", async () => {
    // 1. Public /health works without auth
    const healthRes = await fetch(`http://127.0.0.1:${portB}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { app: string; nodeId: string };
    assert.equal(health.app, "agy-mesh");
    assert.equal(health.nodeId, "node-b");

    // 2. Unauthenticated /status and /mcp return 401
    const unauthStatus = await fetch(`http://127.0.0.1:${portB}/status`);
    assert.equal(unauthStatus.status, 401);
    const unauthMcp = await fetch(`http://127.0.0.1:${portB}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthMcp.status, 401);

    // 3. 6-digit PIN bidirectional pairing
    const win = serverB.openPairingWindow(30);
    const pairResult = await pairWithRemoteCode({
      targetHost: "127.0.0.1",
      port: portB,
      code: win.code,
      cliScriptPath: path.resolve("dist/src/cli.js"),
      configDir: cfgDirA,
      mcpConfigPath: mcpConfigA,
    });
    assert.equal(pairResult.peerNodeId, "node-b");

    // Verify existing MCP server on A was preserved + .bak created
    const mcpJson = JSON.parse(fs.readFileSync(mcpConfigA, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(mcpJson.mcpServers["existing-tool"]);
    assert.ok(mcpJson.mcpServers["peer-node-b"]);
    assert.ok(fs.existsSync(`${mcpConfigA}.bak`));

    // Verify helper handles 0-byte empty mcp_config.json cleanly + removePeer works
    const emptyMcpFile = path.join(tmpBase, "mcp_empty.json");
    fs.writeFileSync(emptyMcpFile, "", "utf8");
    upsertPeerInAgyMcpConfig({
      mcpConfigPath: emptyMcpFile,
      peerNodeId: "node-b",
      cliScriptPath: path.resolve("dist/src/cli.js"),
    });
    assert.equal(removePeerFromAgyMcpConfig({ mcpConfigPath: emptyMcpFile, peerNodeId: "node-b" }), true);

    // 4. Connect real MCP Streamable HTTP Client from node-a -> node-b
    const cfgA = loadNodeConfig(path.join(cfgDirA, "config.json"));
    const peerB = cfgA.peers.find((p) => p.nodeId === "node-b");
    assert.ok(peerB);

    const client = new Client({ name: "test-client-a", version: "0.2.0" });
    const transport = new StreamableHTTPClientTransport(new URL(peerB.url), {
      requestInit: {
        headers: { Authorization: `Bearer ${peerB.token}` },
      },
    });
    await client.connect(transport);

    try {
      // 4a. node_info
      const infoRes = await client.callTool({ name: "node_info", arguments: {} });
      const infoJson = JSON.parse(((infoRes.content as Array<{ text: string }>)[0])!.text) as {
        nodeId: string;
        busy: boolean;
      };
      assert.equal(infoJson.nodeId, "node-b");
      assert.equal(infoJson.busy, false);

      // 4b. host_edit + host_read + host_run_command over Streamable HTTP MCP
      const editRes = await client.callTool({
        name: "host_edit",
        arguments: {
          workspace_id: "demo",
          relative_path: "src/demo.ts",
          mode: "replace",
          target: "v = 1",
          replacement: "v = 99",
        },
      });
      assert.equal(editRes.isError, false);

      const readRes = await client.callTool({
        name: "host_read",
        arguments: { workspace_id: "demo", relative_path: "src/demo.ts" },
      });
      const readJson = JSON.parse(((readRes.content as Array<{ text: string }>)[0])!.text) as {
        content: string;
      };
      assert.ok(readJson.content.includes("v = 99"));

      // 4c. task_submit + idempotency + task_get long-poll
      const subRes = await client.callTool({
        name: "task_submit",
        arguments: {
          request_id: "req_e2e_1",
          task: "Verify mock ACP execution",
          workspace_id: "demo",
          mode: "accept-edits",
        },
      });
      const subJson = JSON.parse(((subRes.content as Array<{ text: string }>)[0])!.text) as {
        taskId: string;
        deduplicated: boolean;
      };
      assert.ok(subJson.taskId.startsWith("t_"));
      assert.equal(subJson.deduplicated, false);

      // Duplicate retry returns same taskId
      const dupRes = await client.callTool({
        name: "task_submit",
        arguments: {
          request_id: "req_e2e_1",
          task: "Verify mock ACP execution",
          workspace_id: "demo",
          mode: "accept-edits",
        },
      });
      const dupJson = JSON.parse(((dupRes.content as Array<{ text: string }>)[0])!.text) as {
        taskId: string;
        deduplicated: boolean;
      };
      assert.equal(dupJson.taskId, subJson.taskId);
      assert.equal(dupJson.deduplicated, true);

      // Poll until completed
      const getRes = await client.callTool({
        name: "task_get",
        arguments: { task_id: subJson.taskId, wait_seconds: 5 },
      });
      const taskState = JSON.parse(((getRes.content as Array<{ text: string }>)[0])!.text) as {
        status: string;
        summary: string;
      };
      assert.equal(taskState.status, "completed");
      assert.equal(taskState.summary, "Fixed bug and verified tests.");

      // 4d. Loop cycle A -> B -> A must be rejected
      const loopRes = await client.callTool({
        name: "task_submit",
        arguments: {
          request_id: "req_loop_1",
          task: "Should be blocked",
          workspace_id: "demo",
          mode: "plan",
          call_chain: {
            rootTaskId: "root_loop",
            ancestors: ["node-b", "node-a"],
            deadlineEpochMs: Date.now() + 60_000,
            maxDepth: 3,
          },
        },
      });
      assert.equal(loopRes.isError, true);
      const loopJson = JSON.parse(((loopRes.content as Array<{ text: string }>)[0])!.text) as {
        error: string;
      };
      assert.equal(loopJson.error, "loop_detected");
    } finally {
      await client.close();
    }

    // 5. Local Web UI (/ui) and /api/mesh-status work on loopback
    const uiRes = await fetch(`http://127.0.0.1:${portB}/ui`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.ok(uiHtml.includes("agy-mesh 本机监控看板"));

    const apiRes = await fetch(`http://127.0.0.1:${portB}/api/mesh-status`);
    assert.equal(apiRes.status, 200);
    const apiData = (await apiRes.json()) as {
      tasks: Array<{ status: string }>;
      audits: Array<{ tool: string }>;
    };
    assert.ok(apiData.tasks.some((t) => t.status === "completed"));
    assert.ok(apiData.audits.some((a) => a.tool === "host_edit"));
  });

  it("marks previously in-flight tasks as unknown after TaskStore restart (never auto-replays)", () => {
    const dir = path.join(tmpBase, "restart-tasks");
    const store1 = new TaskStore(dir);
    store1.createTask({
      taskId: "t_inflight",
      requestId: "req_restart",
      callerNodeId: "node-a",
      nodeId: "node-b",
      workspaceId: "demo",
      mode: "accept-edits",
      status: "running",
      summary: "Still running before crash",
      callChain: {
        rootTaskId: "root_1",
        ancestors: ["node-a", "node-b"],
        deadlineEpochMs: Date.now() + 60_000,
        maxDepth: 3,
      },
      toolEvents: [],
      sideEffects: [],
      artifacts: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const store2 = new TaskStore(dir);
    const recovered = store2.getTask("t_inflight");
    assert.equal(recovered?.status, "unknown");
  });

  it("stops promptly even with active HTTP Keep-Alive sockets, long-poll waiters, and concurrent stop() calls", async () => {
    const shutdownStateDir = path.join(tmpBase, "shutdown-state");
    const cfg = createDefaultConfig({
      nodeId: "node-stop-test",
      bindHost: "127.0.0.1",
      port: 0,
      agyPath: "agy",
      os: "windows",
      workspaces: [],
    });
    const srv = new MeshServer(cfg, {
      stateDir: shutdownStateDir,
      enableUi: false,
    });
    const addr = await srv.start();
    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 60_000 });

    try {
      // Open a persistent Keep-Alive socket to /health
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          { hostname: "127.0.0.1", port: addr.port, path: "/health", agent },
          (res) => {
            res.resume();
            res.once("end", () => resolve());
          },
        );
        req.once("error", reject);
      });

      // Start a 60s long-poll waiter on a running task
      srv.taskStore.createTask({
        taskId: "t_shutdown_wait",
        requestId: "req_shutdown_wait",
        callerNodeId: "node-a",
        nodeId: "node-stop-test",
        workspaceId: "demo",
        mode: "plan",
        status: "running",
        summary: "Running task during shutdown",
        callChain: {
          rootTaskId: "root_stop",
          ancestors: ["node-a", "node-stop-test"],
          deadlineEpochMs: Date.now() + 60_000,
          maxDepth: 3,
        },
        toolEvents: [],
        sideEffects: [],
        artifacts: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const waitPromise = srv.taskStore.waitForUpdate("t_shutdown_wait", 60);

      const t0 = Date.now();
      await Promise.all([srv.stop(), srv.stop()]);
      await waitPromise;
      const elapsedMs = Date.now() - t0;

      assert.ok(elapsedMs < 1500, `Expected prompt stop (<1500ms), took ${elapsedMs}ms`);
    } finally {
      agent.destroy();
    }
  });

  it("inlines referenced local .gemini brain markdown artifacts while ignoring arbitrary files", () => {
    const fakeBrainDir = path.join(tmpBase, ".gemini", "antigravity-cli", "brain", "conv-123");
    fs.mkdirSync(fakeBrainDir, { recursive: true });
    const reportPath = path.join(fakeBrainDir, "full_report.md");
    fs.writeFileSync(reportPath, "# Complete Analysis\nKey finding: OK\n", "utf8");

    const otherPath = path.join(tmpBase, "not_brain_secret.md");
    fs.writeFileSync(otherPath, "SHOULD_NOT_BE_INLINED", "utf8");

    const toFileUri = (p: string) => `file:///${p.replace(/\\/g, "/").replace(/^\/+/, "")}`;
    const rawSummary = `Summary ready: [full_report.md](${toFileUri(reportPath)}) and [other](${toFileUri(otherPath)})`;

    const res = inlineReferencedLocalBrainArtifacts(rawSummary);
    assert.equal(res.inlinedPaths.length, 1);
    assert.ok(res.summary.includes("# Complete Analysis"));
    assert.ok(res.summary.includes("Key finding: OK"));
    assert.ok(!res.summary.includes("SHOULD_NOT_BE_INLINED"));
  });
});
