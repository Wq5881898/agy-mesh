import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import os from "node:os";
import type { PeerSshTunnelConfig } from "../types.js";

export interface SshTunnelSpawnHandle {
  pid?: number;
  kill: () => void;
  onExit: (cb: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void) => void;
}

export interface SshTunnelManagerOptions {
  /** Called whenever a peer's SSH tunnel closes (so callers can drop stale HTTP Keep-Alive clients). */
  onDisconnect?: (peerNodeId: string) => void;
  /** Max time to wait for `127.0.0.1:<localPort>` to accept TCP connections (default 15_000 ms). */
  connectTimeoutMs?: number;
  /** Test hook: override spawning real `ssh`. */
  spawnFn?: (args: string[]) => SshTunnelSpawnHandle;
  /** Test hook: override TCP readiness wait. */
  waitReadyFn?: (port: number, timeoutMs: number, isExited: () => boolean) => Promise<void>;
}

interface ActiveTunnel {
  signature: string;
  handle: SshTunnelSpawnHandle;
  activeTasks: Set<string>;
  idleCloseMs: number;
  idleTimer: NodeJS.Timeout | null;
  exited: boolean;
  exitReason: string;
}

export function buildSshTunnelArgs(
  tunnel: PeerSshTunnelConfig,
  selfEndpoint: { bindHost: string; port: number },
): string[] {
  const remotePort = tunnel.remotePort ?? 8765;
  const args: string[] = [
    "-N",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
  ];
  if (tunnel.sshPort) {
    args.push("-p", String(tunnel.sshPort));
  }
  args.push("-L", `127.0.0.1:${tunnel.localPort}:127.0.0.1:${remotePort}`);

  if (tunnel.reversePort) {
    const reverseHost =
      selfEndpoint.bindHost === "0.0.0.0" || selfEndpoint.bindHost === "::"
        ? "127.0.0.1"
        : selfEndpoint.bindHost;
    args.push("-R", `127.0.0.1:${tunnel.reversePort}:${reverseHost}:${selfEndpoint.port}`);
  }

  args.push(tunnel.sshTarget);
  return args;
}

function defaultSpawnSsh(args: string[]): SshTunnelSpawnHandle {
  const homeDir = os.homedir();
  const child: ChildProcess = spawn("ssh", args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
    env: {
      ...process.env,
      HOME: process.env.HOME || homeDir,
      USERPROFILE: process.env.USERPROFILE || homeDir,
    },
  });
  let stderrBuf = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > 4096) {
      stderrBuf = stderrBuf.slice(-4096);
    }
  });
  return {
    pid: child.pid,
    kill: () => {
      try {
        child.kill();
      } catch {
        // ignore kill errors on already-exited process
      }
    },
    onExit: (cb) => {
      child.once("close", (code, signal) => cb(code, signal, stderrBuf.trim()));
      child.once("error", (err) => cb(1, null, err.message));
    },
  };
}

async function defaultWaitTcpReady(
  port: number,
  timeoutMs: number,
  isExited: () => boolean,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isExited()) {
      throw new Error("SSH tunnel exited before local forwarding port became ready.");
    }
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: "127.0.0.1", port });
      const done = (v: boolean) => {
        sock.removeAllListeners();
        sock.destroy();
        resolve(v);
      };
      sock.setTimeout(500);
      sock.once("connect", () => done(true));
      sock.once("timeout", () => done(false));
      sock.once("error", () => done(false));
    });
    if (ok) {
      return;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for SSH tunnel on 127.0.0.1:${port} after ${timeoutMs}ms.`);
}

/**
 * Manages Just-In-Time (JIT) ephemeral SSH tunnels for non-Tailscale remote peers (e.g. public VPS).
 *
 * - Default state: unplugged (0 SSH processes, 0 exposed reverse ports).
 * - On delegation / tool call: automatically plugs in the SSH tunnel and waits until ready.
 * - While a `task_submit` task is active: keeps the tunnel open (no idle close).
 * - On terminal `task_get` / `task_cancel`: immediately unplugs the SSH tunnel and notifies
 *   the caller via `onDisconnect` so stale HTTP clients are dropped cleanly before the next run
 *   (e.g. a 20-minute recurring cron job).
 */
export class SshTunnelManager {
  private readonly tunnels = new Map<string, ActiveTunnel>();
  private readonly connecting = new Map<string, Promise<void>>();
  private readonly options: SshTunnelManagerOptions;

  constructor(options: SshTunnelManagerOptions = {}) {
    this.options = options;
  }

  isOpen(peerNodeId: string): boolean {
    const entry = this.tunnels.get(peerNodeId);
    return Boolean(entry && !entry.exited);
  }

  activeTaskCount(peerNodeId: string): number {
    return this.tunnels.get(peerNodeId)?.activeTasks.size ?? 0;
  }

  async ensureConnected(
    peerNodeId: string,
    tunnel: PeerSshTunnelConfig,
    selfEndpoint: { bindHost: string; port: number },
  ): Promise<void> {
    const signature = JSON.stringify({ tunnel, selfEndpoint });
    const existing = this.tunnels.get(peerNodeId);
    if (existing && !existing.exited && existing.signature === signature) {
      this.clearIdleTimer(existing);
      return;
    }
    if (existing) {
      this.disconnect(peerNodeId);
    }

    const inflight = this.connecting.get(peerNodeId);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
      const args = buildSshTunnelArgs(tunnel, selfEndpoint);
      const spawnFn = this.options.spawnFn ?? defaultSpawnSsh;
      const waitReadyFn = this.options.waitReadyFn ?? defaultWaitTcpReady;
      const handle = spawnFn(args);

      const entry: ActiveTunnel = {
        signature,
        handle,
        activeTasks: new Set(),
        idleCloseMs: (tunnel.idleCloseSeconds ?? 15) * 1000,
        idleTimer: null,
        exited: false,
        exitReason: "",
      };

      handle.onExit((code, signal, stderr) => {
        entry.exited = true;
        entry.exitReason = stderr || `code=${code ?? "null"} signal=${signal ?? "null"}`;
        this.clearIdleTimer(entry);
        if (this.tunnels.get(peerNodeId) === entry) {
          this.tunnels.delete(peerNodeId);
          this.options.onDisconnect?.(peerNodeId);
        }
      });

      this.tunnels.set(peerNodeId, entry);

      try {
        await waitReadyFn(
          tunnel.localPort,
          this.options.connectTimeoutMs ?? 15_000,
          () => entry.exited,
        );
      } catch (err: unknown) {
        const detail = entry.exitReason
          ? `${err instanceof Error ? err.message : String(err)} (${entry.exitReason})`
          : err instanceof Error
            ? err.message
            : String(err);
        this.disconnect(peerNodeId);
        throw new Error(`Failed to open SSH tunnel to "${peerNodeId}" (${tunnel.sshTarget}): ${detail}`);
      }
    })();

    this.connecting.set(peerNodeId, promise);
    try {
      await promise;
    } finally {
      this.connecting.delete(peerNodeId);
    }
  }

  /** Marks an asynchronous remote task as active so the tunnel stays open until terminal state. */
  markTaskActive(peerNodeId: string, taskId: string): void {
    const entry = this.tunnels.get(peerNodeId);
    if (!entry || entry.exited) {
      return;
    }
    entry.activeTasks.add(taskId);
    this.clearIdleTimer(entry);
  }

  /**
   * Marks a remote task as finished (completed/failed/timed_out/cancelled/needs_approval).
   * Immediately unplugs the tunnel when no other tasks are active on this peer.
   */
  markTaskDone(peerNodeId: string, taskId: string): void {
    const entry = this.tunnels.get(peerNodeId);
    if (!entry) {
      return;
    }
    entry.activeTasks.delete(taskId);
    if (entry.activeTasks.size === 0) {
      this.disconnect(peerNodeId);
    }
  }

  /**
   * For short non-task calls (`node_info`, `host_read`, etc.): if no task is active,
   * schedule automatic unplug after `idleCloseSeconds` (default 15s).
   */
  scheduleIdleCloseIfNoTasks(peerNodeId: string): void {
    const entry = this.tunnels.get(peerNodeId);
    if (!entry || entry.exited || entry.activeTasks.size > 0) {
      return;
    }
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.activeTasks.size === 0) {
        this.disconnect(peerNodeId);
      }
    }, entry.idleCloseMs);
    entry.idleTimer.unref?.();
  }

  disconnect(peerNodeId: string): void {
    const entry = this.tunnels.get(peerNodeId);
    if (!entry) {
      return;
    }
    this.clearIdleTimer(entry);
    this.tunnels.delete(peerNodeId);
    if (!entry.exited) {
      entry.exited = true;
      entry.handle.kill();
    }
    this.options.onDisconnect?.(peerNodeId);
  }

  closeAll(): void {
    for (const peerNodeId of Array.from(this.tunnels.keys())) {
      this.disconnect(peerNodeId);
    }
  }

  private clearIdleTimer(entry: ActiveTunnel): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }
}
