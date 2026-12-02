import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface KillResult {
  exited: boolean;
  method: "taskkill" | "pgid" | "pid" | "already-dead";
  error?: string;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Terminates a child process and its entire descendant tree across Windows and Unix.
 * On Unix, callers should spawn child processes with `{ detached: true }` so `-pid` targets the process group.
 */
export async function killProcessTree(pid: number, graceMs = 1500): Promise<KillResult> {
  if (!isProcessAlive(pid)) {
    return { exited: true, method: "already-dead" };
  }

  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        timeout: 10_000,
        windowsHide: true,
      });
    } catch (err: unknown) {
      // taskkill exits non-zero if process exited right before taskkill ran
      if (!isProcessAlive(pid)) {
        return { exited: true, method: "taskkill" };
      }
      return {
        exited: false,
        method: "taskkill",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    await waitForExit(pid, graceMs);
    return { exited: !isProcessAlive(pid), method: "taskkill" };
  }

  // POSIX: try process group first, fall back to direct pid.
  let method: "pgid" | "pid" = "pgid";
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    method = "pid";
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return { exited: !isProcessAlive(pid), method };
    }
  }

  if (await waitForExit(pid, graceMs)) {
    return { exited: true, method };
  }

  try {
    if (method === "pgid") {
      process.kill(-pid, "SIGKILL");
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // ignore if already gone
  }

  await waitForExit(pid, 1000);
  return { exited: !isProcessAlive(pid), method };
}

async function waitForExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isProcessAlive(pid);
}
