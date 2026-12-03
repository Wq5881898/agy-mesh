import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig } from "../config/store.js";

const execFileAsync = promisify(execFile);

export const WINDOWS_TASK_NAME = "agy-mesh-serve";
export const LINUX_SERVICE_NAME = "agy-mesh.service";

export interface ServiceContext {
  cliScriptPath: string;
  configDir?: string;
  stateDir?: string;
}

export interface ServiceStatusReport {
  platform: NodeJS.Platform;
  installed: boolean;
  running: boolean;
  healthy: boolean;
  pid?: number;
  sessionId?: number;
  logFile: string;
  detail: string;
}

export interface FirewallCheckResult {
  status: "ok" | "created" | "needs_admin" | "skipped";
  detail: string;
  hintCommand?: string;
}

function getWorkDirFromCliScript(cliScriptPath: string): string {
  // dist/src/cli.js -> repo root
  return path.resolve(path.dirname(cliScriptPath), "..", "..");
}

async function runPowerShell(script: string, timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
}

async function probeLocalHealth(bindHost: string, port: number, timeoutMs = 1500): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${bindHost}:${port}/health`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForLocalHealth(
  bindHost: string,
  port: number,
  maxWaitMs = 8000,
): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await probeLocalHealth(bindHost, port, 1200)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

export async function ensureWindowsTailscaleFirewall(port: number): Promise<FirewallCheckResult> {
  if (process.platform !== "win32") {
    return { status: "skipped", detail: "Not Windows." };
  }
  const ruleName = `agy-mesh Tailscale TCP ${port}`;
  const hintCommand = `New-NetFirewallRule -DisplayName "${ruleName}" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -RemoteAddress 100.64.0.0/10`;

  try {
    const { stdout } = await runPowerShell(
      `$r = Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue; if ($r) { 'EXISTS' } else { 'MISSING' }`,
    );
    if (stdout.trim().includes("EXISTS")) {
      return { status: "ok", detail: `Firewall rule "${ruleName}" already present.` };
    }
  } catch {
    // Fall through to creation attempt
  }

  try {
    await runPowerShell(hintCommand);
    return { status: "created", detail: `Created firewall rule "${ruleName}" (100.64.0.0/10 -> TCP ${port}).` };
  } catch {
    return {
      status: "needs_admin",
      detail: `Firewall rule "${ruleName}" missing (requires elevated PowerShell to add).`,
      hintCommand,
    };
  }
}

function collectProxyEnvEntries(): Array<[string, string]> {
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  const result: Array<[string, string]> = [];
  let hasProxy = false;
  for (const key of keys) {
    const val = process.env[key]?.trim();
    if (val) {
      result.push([key, val]);
      if (key.toLowerCase() !== "no_proxy") {
        hasProxy = true;
      }
    }
  }
  if (hasProxy) {
    const ensureTailscaleNoProxy = (key: "NO_PROXY" | "no_proxy"): void => {
      const idx = result.findIndex(([k]) => k === key);
      if (idx >= 0) {
        const cur = result[idx]![1];
        if (!cur.includes("100.64.0.0/10")) {
          result[idx] = [key, `${cur},100.64.0.0/10`];
        }
      } else if (key === "NO_PROXY") {
        result.push(["NO_PROXY", "localhost,127.0.0.1,::1,100.64.0.0/10"]);
      }
    };
    ensureTailscaleNoProxy("NO_PROXY");
  }
  return result;
}

export async function installService(ctx: ServiceContext): Promise<{ logFile: string; detail: string }> {
  const paths = getAgyMeshPaths({ configDir: ctx.configDir, stateDir: ctx.stateDir });
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const logFile = path.join(paths.stateDir, "serve.log");
  const workDir = getWorkDirFromCliScript(ctx.cliScriptPath);
  const proxyEnvs = collectProxyEnvEntries();

  if (process.platform === "win32") {
    const launcher = path.join(paths.stateDir, "run-serve.cmd");
    const envLines = proxyEnvs.map(([k, v]) => `set "${k}=${v.replace(/"/g, "")}"`);
    const cmdBody = [
      "@echo off",
      ...envLines,
      `"${process.execPath}" "${ctx.cliScriptPath}" serve >> "${logFile}" 2>&1`,
      "",
    ].join("\r\n");
    fs.writeFileSync(launcher, cmdBody, "ascii");

    const escapedLauncher = launcher.replace(/'/g, "''");
    const escapedWorkDir = workDir.replace(/'/g, "''");
    const ps = [
      `$taskName = '${WINDOWS_TASK_NAME}'`,
      `$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ('--headless cmd.exe /c "' + '${escapedLauncher}' + '"') -WorkingDirectory '${escapedWorkDir}'`,
      `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
      `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew`,
      `$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited`,
      `Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null`,
    ].join("; ");

    await runPowerShell(ps);
    return {
      logFile,
      detail: `Registered headless Windows interactive Session 1 Scheduled Task "${WINDOWS_TASK_NAME}" (auto-start at logon${proxyEnvs.length > 0 ? ", proxy env preserved" : ""}).`,
    };
  }

  if (process.platform === "linux") {
    const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
    fs.mkdirSync(unitDir, { recursive: true });
    const unitFile = path.join(unitDir, LINUX_SERVICE_NAME);
    const envLines = proxyEnvs.map(([k, v]) => `Environment="${k}=${v.replace(/"/g, '\\"')}"`);
    const unitContent = [
      "[Unit]",
      "Description=agy-mesh bidirectional MCP/ACP service",
      "After=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `WorkingDirectory=${workDir}`,
      ...envLines,
      `ExecStart="${process.execPath}" "${ctx.cliScriptPath}" serve`,
      "Restart=on-failure",
      "RestartSec=5",
      `StandardOutput=append:${logFile}`,
      `StandardError=append:${logFile}`,
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    fs.writeFileSync(unitFile, unitContent, "utf8");

    await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 });
    await execFileAsync("systemctl", ["--user", "enable", LINUX_SERVICE_NAME], { timeout: 10_000 });
    return {
      logFile,
      detail: `Installed and enabled systemd user service "${LINUX_SERVICE_NAME}" (${unitFile}).`,
    };
  }

  throw new Error(`Service installation is currently supported on Windows and Linux (current: ${process.platform}).`);
}

export async function stopService(ctx: ServiceContext): Promise<void> {
  if (process.platform === "win32") {
    const ps = [
      `Stop-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -ErrorAction SilentlyContinue`,
      `Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*agy-mesh*serve*' -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    ].join("; ");
    await runPowerShell(ps).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 600));
    return;
  }

  if (process.platform === "linux") {
    await execFileAsync("systemctl", ["--user", "stop", LINUX_SERVICE_NAME], { timeout: 10_000 }).catch(
      () => undefined,
    );
    return;
  }

  void ctx;
  throw new Error(`Service stop is not supported on ${process.platform}.`);
}

export async function startService(ctx: ServiceContext): Promise<{ healthy: boolean; endpoint?: string }> {
  const paths = getAgyMeshPaths({ configDir: ctx.configDir, stateDir: ctx.stateDir });
  const config = loadNodeConfig(paths.configFile);

  if (process.platform === "win32") {
    await runPowerShell(`Start-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}'`);
  } else if (process.platform === "linux") {
    await execFileAsync("systemctl", ["--user", "start", LINUX_SERVICE_NAME], { timeout: 10_000 });
  } else {
    throw new Error(`Service start is not supported on ${process.platform}.`);
  }

  const healthy = await waitForLocalHealth(config.bindHost, config.port, 8000);
  return {
    healthy,
    endpoint: `http://${config.bindHost}:${config.port}/mcp`,
  };
}

export async function restartService(ctx: ServiceContext): Promise<{ healthy: boolean; endpoint?: string }> {
  await stopService(ctx);
  return startService(ctx);
}

export async function uninstallService(ctx: ServiceContext): Promise<string> {
  await stopService(ctx);
  if (process.platform === "win32") {
    await runPowerShell(
      `Unregister-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -Confirm:$false -ErrorAction SilentlyContinue`,
    );
    return `Unregistered Windows Scheduled Task "${WINDOWS_TASK_NAME}".`;
  }

  if (process.platform === "linux") {
    await execFileAsync("systemctl", ["--user", "disable", LINUX_SERVICE_NAME], { timeout: 10_000 }).catch(
      () => undefined,
    );
    const unitFile = path.join(os.homedir(), ".config", "systemd", "user", LINUX_SERVICE_NAME);
    if (fs.existsSync(unitFile)) {
      fs.unlinkSync(unitFile);
    }
    await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 10_000 }).catch(() => undefined);
    return `Removed systemd user service "${LINUX_SERVICE_NAME}".`;
  }

  throw new Error(`Service uninstall is not supported on ${process.platform}.`);
}

export async function getServiceStatus(ctx: ServiceContext): Promise<ServiceStatusReport> {
  const paths = getAgyMeshPaths({ configDir: ctx.configDir, stateDir: ctx.stateDir });
  const logFile = path.join(paths.stateDir, "serve.log");

  let healthy = false;
  try {
    const config = loadNodeConfig(paths.configFile);
    healthy = await probeLocalHealth(config.bindHost, config.port, 2000);
  } catch {
    healthy = false;
  }

  if (process.platform === "win32") {
    try {
      const ps = [
        `$t = Get-ScheduledTask -TaskName '${WINDOWS_TASK_NAME}' -ErrorAction SilentlyContinue`,
        `$p = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like '*agy-mesh*serve*' } | Select-Object -First 1 ProcessId, SessionId`,
        `[pscustomobject]@{ installed = ($null -ne $t); taskState = if ($t) { $t.State.ToString() } else { 'None' }; pid = if ($p) { [int]$p.ProcessId } else { $null }; sessionId = if ($p) { [int]$p.SessionId } else { $null } } | ConvertTo-Json -Compress`,
      ].join("; ");
      const { stdout } = await runPowerShell(ps);
      const parsed = JSON.parse(stdout.trim() || "{}") as {
        installed?: boolean;
        taskState?: string;
        pid?: number | null;
        sessionId?: number | null;
      };
      const running = Boolean(parsed.pid) || healthy;
      return {
        platform: process.platform,
        installed: Boolean(parsed.installed),
        running,
        healthy,
        pid: parsed.pid ?? undefined,
        sessionId: parsed.sessionId ?? undefined,
        logFile,
        detail: parsed.installed
          ? `Scheduled Task "${WINDOWS_TASK_NAME}" state=${parsed.taskState}${parsed.pid ? ` pid=${parsed.pid} session=${parsed.sessionId}` : ""}`
          : `Scheduled Task "${WINDOWS_TASK_NAME}" not installed`,
      };
    } catch (err: unknown) {
      return {
        platform: process.platform,
        installed: false,
        running: healthy,
        healthy,
        logFile,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (process.platform === "linux") {
    const unitFile = path.join(os.homedir(), ".config", "systemd", "user", LINUX_SERVICE_NAME);
    const installed = fs.existsSync(unitFile);
    let activeState = "inactive";
    try {
      const { stdout } = await execFileAsync("systemctl", ["--user", "is-active", LINUX_SERVICE_NAME], {
        timeout: 5000,
      });
      activeState = stdout.trim();
    } catch {
      activeState = "inactive";
    }
    return {
      platform: process.platform,
      installed,
      running: activeState === "active" || healthy,
      healthy,
      logFile,
      detail: `systemd user service "${LINUX_SERVICE_NAME}" state=${activeState}`,
    };
  }

  return {
    platform: process.platform,
    installed: false,
    running: healthy,
    healthy,
    logFile,
    detail: `Unsupported platform for managed service: ${process.platform}`,
  };
}
