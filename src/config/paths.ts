import os from "node:os";
import path from "node:path";

export interface AgyMeshPaths {
  programDir: string;
  configDir: string;
  configFile: string;
  stateDir: string;
  logsDir: string;
  screenshotsDir: string;
  commandLogsDir: string;
  tasksDir: string;
  agyGlobalMcpConfig: string;
  agyGlobalSkillsDir: string;
  agyGlobalHooksFile: string;
}

export function getAgyMeshPaths(override?: {
  configDir?: string;
  stateDir?: string;
}): AgyMeshPaths {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  const programDir = isWin
    ? path.join(localAppData, "Programs", "agy-mesh")
    : path.join(home, ".local", "share", "agy-mesh");

  const configDir =
    override?.configDir ||
    process.env.AGY_MESH_CONFIG_DIR ||
    path.join(home, ".config", "agy-mesh");

  const stateDir =
    override?.stateDir ||
    process.env.AGY_MESH_STATE_DIR ||
    (isWin
      ? path.join(localAppData, "agy-mesh")
      : path.join(home, ".local", "state", "agy-mesh"));

  return {
    programDir,
    configDir,
    configFile: path.join(configDir, "config.json"),
    stateDir,
    logsDir: path.join(stateDir, "logs"),
    screenshotsDir: path.join(stateDir, "screenshots"),
    commandLogsDir: path.join(stateDir, "command-logs"),
    tasksDir: path.join(stateDir, "tasks"),
    agyGlobalMcpConfig: path.join(home, ".gemini", "config", "mcp_config.json"),
    agyGlobalSkillsDir: path.join(home, ".gemini", "config", "skills"),
    agyGlobalHooksFile: path.join(home, ".gemini", "config", "hooks.json"),
  };
}
