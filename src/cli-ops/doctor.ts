import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getAgyMeshPaths } from "../config/paths.js";
import { loadNodeConfig } from "../config/store.js";
import { captureScreenshot, checkScreenshotCapability } from "../host-ops/screenshot.js";

const execFileAsync = promisify(execFile);

export type CheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  timestamp: string;
  platform: NodeJS.Platform;
  user: string;
  checks: DoctorCheckItem[];
  ok: boolean;
}

export async function findAgyBinary(preferredPath?: string): Promise<string | null> {
  if (preferredPath && fs.existsSync(preferredPath)) {
    return path.resolve(preferredPath);
  }
  const locator = process.platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(locator, ["agy"], {
      timeout: 5000,
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    // Prefer direct executable over .cmd/.bat wrapper on Windows
    const direct = candidates.find((c) => !/\.(cmd|bat|ps1)$/i.test(c));
    return direct ?? candidates[0] ?? null;
  } catch {
    return null;
  }
}

export async function getLocalTailscaleIp(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("tailscale", ["ip", "-4"], {
      timeout: 5000,
      windowsHide: true,
    });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^\d+\.\d+\.\d+\.\d+$/.test(line));
    return first ?? null;
  } catch {
    return null;
  }
}

export async function checkPortAvailable(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

export async function runDoctor(options?: {
  port?: number;
  configDir?: string;
  captureTest?: boolean;
}): Promise<DoctorReport> {
  const checks: DoctorCheckItem[] = [];
  const paths = getAgyMeshPaths({ configDir: options?.configDir });

  let configuredAgyPath: string | undefined;
  let configuredBindHost: string | undefined;
  let configuredPort = options?.port ?? 8765;

  if (fs.existsSync(paths.configFile)) {
    try {
      const cfg = loadNodeConfig(paths.configFile);
      configuredAgyPath = cfg.agyPath;
      configuredBindHost = cfg.bindHost;
      configuredPort = options?.port ?? cfg.port;
    } catch (err: unknown) {
      checks.push({
        id: "config",
        label: "Node config",
        status: "fail",
        detail: `Invalid config at ${paths.configFile}: ${err instanceof Error ? err.message : String(err)}`,
        hint: 'Fix the JSON or re-run "agy-mesh init".',
      });
    }
  }

  // 1. Node.js version
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  checks.push({
    id: "node",
    label: "Node.js LTS",
    status: nodeMajor >= 22 ? "pass" : "fail",
    detail: `v${process.versions.node}`,
    hint: nodeMajor >= 22 ? undefined : "Install Node.js >= 22 LTS.",
  });

  // 2. Official agy CLI binary
  const agyBin = await findAgyBinary(configuredAgyPath);
  if (!agyBin) {
    checks.push({
      id: "agy-bin",
      label: "Official agy CLI",
      status: "fail",
      detail: "Not found in PATH or config",
      hint: "Install official Antigravity CLI (agy) and verify `agy --version`.",
    });
  } else if (/\.(cmd|bat|ps1)$/i.test(agyBin)) {
    checks.push({
      id: "agy-bin",
      label: "Official agy CLI",
      status: "warn",
      detail: `Wrapper detected: ${agyBin}`,
      hint: "Configure the direct agy.exe binary path to avoid Windows stdio deadlocks.",
    });
  } else {
    try {
      const { stdout, stderr } = await execFileAsync(agyBin, ["--version"], {
        timeout: 15_000,
        windowsHide: true,
      });
      const verText = (stdout || stderr).trim();
      checks.push({
        id: "agy-bin",
        label: "Official agy CLI",
        status: "pass",
        detail: `${verText || "installed"} (${agyBin})`,
      });
    } catch (err: unknown) {
      checks.push({
        id: "agy-bin",
        label: "Official agy CLI",
        status: "fail",
        detail: `Failed to execute ${agyBin}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 3. Official `agy acp` subcommand
  if (agyBin) {
    try {
      const { stdout, stderr } = await execFileAsync(agyBin, ["acp", "--help"], {
        timeout: 15_000,
        windowsHide: true,
      });
      const helpOutput = `${stdout}\n${stderr}`;
      const hasStdio = helpOutput.includes("--stdio") || helpOutput.toLowerCase().includes("stdio");
      checks.push({
        id: "agy-acp",
        label: "Official agy acp",
        status: hasStdio ? "pass" : "warn",
        detail: hasStdio
          ? "Supported (stdio JSON-RPC server available)"
          : "Subcommand responded, but --stdio flag was not listed",
      });
    } catch (err: unknown) {
      checks.push({
        id: "agy-acp",
        label: "Official agy acp",
        status: "fail",
        detail: `agy acp --help failed: ${err instanceof Error ? err.message : String(err)}`,
        hint: "Upgrade agy CLI to a version with built-in ACP support.",
      });
    }
  } else {
    checks.push({
      id: "agy-acp",
      label: "Official agy acp",
      status: "fail",
      detail: "Skipped (agy binary not found)",
    });
  }

  // 4. Tailscale IPv4
  const tsIp = await getLocalTailscaleIp();
  checks.push({
    id: "tailscale",
    label: "Tailscale IPv4",
    status: tsIp ? "pass" : "warn",
    detail: tsIp ? tsIp : "Not detected (tailscale ip -4 unavailable)",
    hint: tsIp ? undefined : "Ensure Tailscale is installed and connected.",
  });

  // 5. Screenshot capability
  const shotCap = await checkScreenshotCapability();
  if (!shotCap.available) {
    checks.push({
      id: "screenshot",
      label: "Desktop screenshot",
      status: "warn",
      detail: shotCap.reason ?? "Unavailable (node can still run headless ACP/commands)",
    });
  } else if (options?.captureTest) {
    const tmpDir = path.join(os.tmpdir(), `agy-mesh-doctor-${process.pid}`);
    const shot = await captureScreenshot({ outputDir: tmpDir });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (!shot.available) {
      checks.push({
        id: "screenshot",
        label: "Desktop screenshot",
        status: "warn",
        detail: shot.reason ?? "Capture test failed",
      });
    } else if (shot.isLikelyBlackScreen) {
      checks.push({
        id: "screenshot",
        label: "Desktop screenshot",
        status: "warn",
        detail: `Captured ${shot.width}x${shot.height} (${shot.bytes} B), but image appears all-black`,
        hint: "On Windows, run agy-mesh serve in the logged-in desktop session (not Session 0 service).",
      });
    } else {
      checks.push({
        id: "screenshot",
        label: "Desktop screenshot",
        status: "pass",
        detail: `${shotCap.backend} OK (${shot.width}x${shot.height}, ${Math.round((shot.bytes ?? 0) / 1024)} KiB)`,
      });
    }
  } else {
    checks.push({
      id: "screenshot",
      label: "Desktop screenshot",
      status: "pass",
      detail: `Ready (${shotCap.backend}; run "agy-mesh doctor --capture-test" to verify pixels)`,
    });
  }

  // 6. Listen port check
  const bindHost = configuredBindHost ?? tsIp ?? "127.0.0.1";
  const portFree = await checkPortAvailable(bindHost, configuredPort);
  checks.push({
    id: "port",
    label: "Service port",
    status: portFree ? "pass" : "warn",
    detail: portFree
      ? `${bindHost}:${configuredPort} is free`
      : `${bindHost}:${configuredPort} is already in use (either agy-mesh serve is running or another process holds it)`,
  });

  const ok = checks.every((c) => c.status !== "fail");
  return {
    timestamp: new Date().toISOString(),
    platform: process.platform,
    user: os.userInfo().username,
    checks,
    ok,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `agy-mesh doctor (${report.platform}, user=${report.user})`,
    "------------------------------------------------------------",
  ];
  for (const item of report.checks) {
    const badge = item.status === "pass" ? "[PASS]" : item.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${badge} ${item.label.padEnd(20)} ${item.detail}`);
    if (item.hint) {
      lines.push(`       hint: ${item.hint}`);
    }
  }
  lines.push("------------------------------------------------------------");
  lines.push(report.ok ? "Result: READY (no blocking failures)" : "Result: FAILED (fix [FAIL] items above)");
  return lines.join("\n");
}
