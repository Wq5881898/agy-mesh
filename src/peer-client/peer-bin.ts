#!/usr/bin/env node
/**
 * Zero-dependency standalone stdio MCP bridge for scoped reverse `peer-<caller>` servers
 * spawned by official `agy acp`.
 *
 * Why zero-dependency?
 * Loading ~150 ESM files from @modelcontextprotocol/sdk + zod can exceed `agy acp`'s ~6.5s
 * MCP preload deadline on memory/CPU-constrained VPS nodes (1GB RAM + Swap).
 * This file imports ONLY Node.js built-ins (~50ms cold start), serves `initialize` and
 * `tools/list` locally in <1ms, and lazily bridges `tools/call` over Streamable HTTP MCP.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { NodeConfig, PeerDefinition } from "../types.js";

const APP_VERSION = "0.2.0";
const REQUEST_TIMEOUT_MS = 180_000;
const IDEMPOTENT_READ_TOOLS = new Set([
  "node_info",
  "task_get",
  "artifact_get",
  "host_list",
  "host_read",
  "host_grep",
]);

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function getDefaultConfigFile(): string {
  const configDir = process.env.AGY_MESH_CONFIG_DIR || path.join(os.homedir(), ".config", "agy-mesh");
  return path.join(configDir, "config.json");
}

function buildStaticTools(peerNodeId: string) {
  return [
    {
      name: "node_info",
      description: `Query OS, capabilities, active task slots, and registered workspaces on "${peerNodeId}".`,
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "task_submit",
      description: `Submit an asynchronous official agy ACP task to "${peerNodeId}". Returns { taskId, status } immediately; poll task_get until terminal.`,
      inputSchema: {
        type: "object",
        properties: {
          task: { type: "string", minLength: 1 },
          workspace_id: { type: "string" },
          mode: { type: "string", enum: ["default", "accept-edits", "plan"], default: "plan" },
          context: { type: "string" },
          timeout_seconds: { type: "integer", minimum: 30, maximum: 7200 },
          grant_host_ops: {
            type: "string",
            enum: ["none", "readonly", "verify", "readwrite"],
            default: "readonly",
          },
          caller_workspace_id: { type: "string" },
          request_id: { type: "string" },
        },
        required: ["task"],
      },
    },
    {
      name: "task_get",
      description: `Long-poll task status, summary, toolEvents, sideEffects, and artifacts on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          task_id: { type: "string", minLength: 1 },
          wait_seconds: { type: "integer", minimum: 0, maximum: 110, default: 45 },
        },
        required: ["task_id"],
      },
    },
    {
      name: "task_cancel",
      description: `Cancel an active ACP task on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: { task_id: { type: "string", minLength: 1 } },
        required: ["task_id"],
      },
    },
    {
      name: "artifact_get",
      description: `Read an artifact (text chunk or image) produced on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          artifact_id: { type: "string", minLength: 1 },
          offset: { type: "integer", minimum: 0, default: 0 },
          max_bytes: { type: "integer", minimum: 1024, maximum: 262144, default: 262144 },
        },
        required: ["artifact_id"],
      },
    },
    {
      name: "host_list",
      description: `List files inside a workspace on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string", minLength: 1 },
          relative_path: { type: "string", default: "." },
          query: { type: "string" },
          max_entries: { type: "integer", minimum: 1, maximum: 1000, default: 300 },
        },
        required: ["workspace_id"],
      },
    },
    {
      name: "host_read",
      description: `Read a text file inside a workspace on "${peerNodeId}" (supports start_line/end_line).`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string", minLength: 1 },
          relative_path: { type: "string", minLength: 1 },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["workspace_id", "relative_path"],
      },
    },
    {
      name: "host_grep",
      description: `Fast text/regex search across files in a workspace on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string", minLength: 1 },
          pattern: { type: "string", minLength: 1 },
          relative_path: { type: "string", default: "." },
          regex: { type: "boolean", default: true },
          case_sensitive: { type: "boolean", default: false },
          file_pattern: { type: "string" },
          context_lines: { type: "integer", minimum: 0, maximum: 5, default: 0 },
          max_matches: { type: "integer", minimum: 1, maximum: 300, default: 80 },
        },
        required: ["workspace_id", "pattern"],
      },
    },
    {
      name: "host_edit",
      description: `Edit or write a file inside a readwrite workspace on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string", minLength: 1 },
          relative_path: { type: "string", minLength: 1 },
          mode: { type: "string", enum: ["replace", "write"] },
          target: { type: "string" },
          replacement: { type: "string" },
          content: { type: "string" },
          replace_all: { type: "boolean" },
        },
        required: ["workspace_id", "relative_path", "mode"],
      },
    },
    {
      name: "host_run_command",
      description: `Run a command inside a verify/readwrite workspace on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string", minLength: 1 },
          command: { type: "string", minLength: 1, maxLength: 4000 },
          relative_cwd: { type: "string", default: "." },
          timeout_seconds: { type: "integer", minimum: 1, maximum: 1800, default: 120 },
        },
        required: ["workspace_id", "command"],
      },
    },
    {
      name: "host_screenshot",
      description: `Capture desktop screenshot on "${peerNodeId}".`,
      inputSchema: {
        type: "object",
        properties: {
          workspace_id: { type: "string" },
          max_width: { type: "integer", minimum: 160, maximum: 3840 },
          quality: { type: "integer", minimum: 30, maximum: 100 },
          full_res: { type: "boolean" },
        },
      },
    },
  ];
}

function parseSseOrJson(contentType: string, bodyText: string): unknown {
  if (contentType.includes("text/event-stream")) {
    let lastParsed: unknown = undefined;
    for (const rawLine of bodyText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) {
        continue;
      }
      const data = line.slice("data:".length).trim();
      if (!data) {
        continue;
      }
      try {
        lastParsed = JSON.parse(data);
      } catch {
        // ignore non-JSON SSE keepalive lines
      }
    }
    return lastParsed;
  }
  return bodyText.trim() ? JSON.parse(bodyText) : undefined;
}

class LightweightHttpMcpClient {
  private readonly peer: PeerDefinition;
  private readonly selfNodeId: string;
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(selfNodeId: string, peer: PeerDefinition) {
    this.selfNodeId = selfNodeId;
    this.peer = peer;
  }

  reset(): void {
    this.sessionId = null;
    this.initialized = false;
  }

  private async postJsonRpc(payload: Record<string, unknown>, expectResponse = true): Promise<Record<string, unknown> | undefined> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${this.peer.token}`,
      };
      if (this.sessionId) {
        headers["mcp-session-id"] = this.sessionId;
      }
      const res = await fetch(this.peer.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) {
        this.sessionId = sid;
      }
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${this.peer.url}: ${text.slice(0, 300)}`);
      }
      if (!expectResponse || res.status === 202 || !text.trim()) {
        return undefined;
      }
      const ct = res.headers.get("content-type") ?? "";
      return parseSseOrJson(ct, text) as Record<string, unknown> | undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.postJsonRpc({
      jsonrpc: "2.0",
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: `agy-mesh-peer-${this.selfNodeId}`, version: APP_VERSION },
      },
    });
    await this.postJsonRpc(
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      },
      false,
    );
    this.initialized = true;
  }

  async callTool(name: string, toolArgs: Record<string, unknown>): Promise<unknown> {
    const invokeOnce = async () => {
      await this.ensureInitialized();
      const resp = await this.postJsonRpc({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: toolArgs },
      });
      if (!resp) {
        throw new Error(`Empty response calling tool "${name}" on "${this.peer.nodeId}"`);
      }
      if ("error" in resp && resp.error) {
        const errObj = resp.error as { message?: string };
        throw new Error(errObj.message || JSON.stringify(resp.error));
      }
      return resp.result;
    };

    try {
      return await invokeOnce();
    } catch (err) {
      this.reset();
      if (IDEMPOTENT_READ_TOOLS.has(name)) {
        return await invokeOnce();
      }
      throw err;
    }
  }
}

function writeResponse(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function main(): void {
  const args = process.argv.slice(2);
  const peerId = getFlagValue(args, "--peer");
  if (!peerId) {
    throw new Error("Missing required flag: --peer <node-id>");
  }

  const configFile = getDefaultConfigFile();
  const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as NodeConfig;
  const peer = (config.peers ?? []).find((p) => p.nodeId === peerId);
  if (!peer) {
    throw new Error(`Unknown peer "${peerId}". Run "agy-mesh pair" first.`);
  }

  const rootTaskId = getFlagValue(args, "--root-task");
  const parentTaskId = getFlagValue(args, "--parent-task");
  const ancestorsStr = getFlagValue(args, "--ancestors");
  const deadlineStr = getFlagValue(args, "--deadline");
  const maxDepthStr = getFlagValue(args, "--max-depth");

  const defaultTimeoutSeconds = config.defaultTaskTimeoutSeconds ?? 3600;
  const buildCallChain = () => {
    const nowMs = Date.now();
    const defaultDeadline = nowMs + defaultTimeoutSeconds * 1000;
    if (!rootTaskId) {
      return {
        rootTaskId: `root_${crypto.randomBytes(6).toString("hex")}`,
        ancestors: [config.nodeId],
        deadlineEpochMs: deadlineStr ? Number.parseInt(deadlineStr, 10) : defaultDeadline,
        maxDepth: maxDepthStr ? Number.parseInt(maxDepthStr, 10) : 3,
      };
    }
    const base = ancestorsStr ? ancestorsStr.split(",").filter(Boolean) : [];
    const ancestors = base[base.length - 1] === config.nodeId ? [...base] : [...base, config.nodeId];
    const parsedDeadline = deadlineStr ? Number.parseInt(deadlineStr, 10) : defaultDeadline;
    return {
      rootTaskId,
      parentTaskId,
      ancestors,
      deadlineEpochMs: Math.min(parsedDeadline, defaultDeadline),
      maxDepth: maxDepthStr ? Number.parseInt(maxDepthStr, 10) : 3,
    };
  };

  const tools = buildStaticTools(peer.nodeId);
  const httpClient = new LightweightHttpMcpClient(config.nodeId, peer);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      return;
    }

    const id = req.id;
    const method = req.method ?? "";
    const params = req.params ?? {};

    // Notifications have no `id`
    if (id === undefined || id === null) {
      return;
    }

    if (method === "initialize") {
      const protocolVersion =
        typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
      writeResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: `agy-mesh-peer-to-${peer.nodeId}`, version: APP_VERSION },
        },
      });
      return;
    }

    if (method === "ping") {
      writeResponse({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      writeResponse({ jsonrpc: "2.0", id, result: { tools } });
      return;
    }

    if (method === "resources/list") {
      writeResponse({ jsonrpc: "2.0", id, result: { resources: [] } });
      return;
    }

    if (method === "prompts/list") {
      writeResponse({ jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    }

    if (method === "tools/call") {
      const toolName = typeof params.name === "string" ? params.name : "";
      const rawArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? { ...(params.arguments as Record<string, unknown>) }
          : {};

      if (toolName === "task_submit") {
        if (!rawArgs.request_id) {
          rawArgs.request_id = `req_${crypto.randomBytes(6).toString("hex")}`;
        }
        rawArgs._callChain = buildCallChain();
      }

      void httpClient
        .callTool(toolName, rawArgs)
        .then((result) => {
          writeResponse({ jsonrpc: "2.0", id, result });
        })
        .catch((err: unknown) => {
          writeResponse({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: err instanceof Error ? err.message : String(err),
                },
              ],
            },
          });
        });
      return;
    }

    writeResponse({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });
}

try {
  main();
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
