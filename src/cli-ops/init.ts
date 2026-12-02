import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgyMeshPaths } from "../config/paths.js";
import { createDefaultConfig, saveNodeConfig } from "../config/store.js";
import { detectNodeOs, type NodeConfig, type WorkspaceAccess, type WorkspaceDefinition } from "../types.js";
import { findAgyBinary, getLocalTailscaleIp } from "./doctor.js";

export interface InitOptions {
  nodeId?: string;
  port?: number;
  bindHost?: string;
  agyPath?: string;
  workspaces?: WorkspaceDefinition[];
  configDir?: string;
}

export function parseWorkspaceSpec(spec: string): WorkspaceDefinition {
  // Format: id=path[:access]  (handles Windows drive letters like C:\foo)
  const eqIdx = spec.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(`Invalid --workspace "${spec}". Expected format: <id>=<path> or <id>=<path>:<readonly|verify|readwrite>`);
  }
  const id = spec.slice(0, eqIdx).trim();
  const rest = spec.slice(eqIdx + 1).trim();

  let access: WorkspaceAccess = "readwrite";
  let rawPath = rest;

  const accessMatch = rest.match(/:(readonly|verify|readwrite)$/);
  if (accessMatch && accessMatch[1]) {
    access = accessMatch[1] as WorkspaceAccess;
    rawPath = rest.slice(0, rest.length - accessMatch[0].length);
  }

  const resolvedPath = path.resolve(rawPath);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
    throw new Error(`Workspace "${id}" directory does not exist: ${resolvedPath}`);
  }

  return { id, path: resolvedPath, access };
}

export async function runInit(options: InitOptions = {}): Promise<{
  configFile: string;
  config: NodeConfig;
}> {
  const paths = getAgyMeshPaths({ configDir: options.configDir });
  const nodeId = (options.nodeId || os.hostname()).replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase();
  const port = options.port ?? 8765;
  const bindHost = options.bindHost || (await getLocalTailscaleIp()) || "127.0.0.1";
  const detectedAgy = options.agyPath || (await findAgyBinary()) || "agy";

  const config = createDefaultConfig({
    nodeId,
    bindHost,
    port,
    agyPath: detectedAgy,
    os: detectNodeOs(),
    workspaces: options.workspaces ?? [],
  });

  saveNodeConfig(paths.configFile, config);
  return { configFile: paths.configFile, config };
}
