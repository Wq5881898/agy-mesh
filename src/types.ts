export type NodeOs = "windows" | "linux" | "darwin" | "other";

export type WorkspaceAccess = "readonly" | "verify" | "readwrite";

export type OfficialAcpMode = "default" | "accept-edits" | "plan";

export const OFFICIAL_ACP_MODES: readonly OfficialAcpMode[] = [
  "default",
  "accept-edits",
  "plan",
] as const;

export type TaskStatus =
  | "accepted"
  | "running"
  | "completed"
  | "failed"
  | "needs_approval"
  | "cancelling"
  | "cancelled"
  | "timed_out"
  | "unknown";

export type ErrorCategory =
  | "quota_exhausted"
  | "auth_expired"
  | "needs_verification"
  | "account_suspended"
  | "loop_detected"
  | "busy"
  | "timeout"
  | "permission_denied"
  | "network_error"
  | "unknown_error";

export interface WorkspaceDefinition {
  id: string;
  path: string;
  access: WorkspaceAccess;
  description?: string;
}

export interface PeerSshTunnelConfig {
  /** SSH target, e.g. `user@203.0.113.10` or an ~/.ssh/config host alias. */
  sshTarget: string;
  /** Optional custom SSH port (default 22). */
  sshPort?: number;
  /** Local loopback port forwarded to remote agy-mesh (127.0.0.1:<localPort> -> 127.0.0.1:<remotePort>). */
  localPort: number;
  /** Remote agy-mesh loopback port on the VPS (default 8765). */
  remotePort?: number;
  /** Optional ephemeral reverse loopback port on the VPS back to this node's mesh server (for bidirectional delegation while task is active). */
  reversePort?: number;
  /** Seconds of idle time before auto-closing the tunnel after non-task calls (default 15). */
  idleCloseSeconds?: number;
}

export interface PeerDefinition {
  nodeId: string;
  /** Optional LOCAL-ONLY short name (e.g. "qc"). Used for `/peer-<alias>` skills and accepted anywhere a peer is named. Never sent to the remote node. */
  alias?: string;
  url: string;
  token: string;
  os?: NodeOs;
  capabilities?: string[];
  sshTunnel?: PeerSshTunnelConfig;
  addedAt: string;
}

export interface InboundClientCredential {
  callerNodeId: string;
  tokenHash: string;
  issuedAt: string;
  revoked?: boolean;
}

export interface NodeConfig {
  version: 2;
  nodeId: string;
  displayName?: string;
  bindHost: string;
  port: number;
  uiPort?: number;
  agyPath: string;
  capabilities: string[];
  maxTaskSlots: number;
  maxDelegationDepth: number;
  defaultTaskTimeoutSeconds: number;
  watchdogIdleSeconds: number;
  /** When true, any existing local directory path may be used as workspace_id without pre-registering in workspaces[]. Default false. */
  allowAnyWorkspace?: boolean;
  /** Test/trusted-machine opt-in: auto-approve (allow_once) every ACP permission prompt, including local shell commands. Default false. */
  autoApproveAllPermissions?: boolean;
  /** Enable zero-key same-Tailscale-owner automatic mesh discovery and bidirectional pairing (/pair/auto-join). Default false; enabled by `agy-mesh up`. */
  autoJoin?: boolean;
  /** Default access level applied to ad-hoc directory paths when allowAnyWorkspace is true (defaults to "readwrite"). */
  defaultOpenWorkspaceAccess?: WorkspaceAccess;
  workspaces: WorkspaceDefinition[];
  peers: PeerDefinition[];
  inboundClients: InboundClientCredential[];
}

export interface CallChainContext {
  rootTaskId: string;
  parentTaskId?: string;
  ancestors: string[];
  deadlineEpochMs: number;
  maxDepth: number;
}

export interface AuditEntry {
  timestamp: string;
  callerNodeId: string;
  tool: string;
  workspaceId?: string;
  targetPath?: string;
  commandSummary?: string;
  status: "ok" | "denied" | "error";
  durationMs: number;
  bytesOut?: number;
  error?: string;
}

export const LIMITS = {
  /** Soft target for single HTTP MCP request payload (8 MiB). */
  MAX_REQUEST_SOFT_BYTES: 8 * 1024 * 1024,
  /** Hard cap for single HTTP MCP request payload (16 MiB). */
  MAX_REQUEST_HARD_BYTES: 16 * 1024 * 1024,
  /** Head/tail truncation budget for host_run_command inline output (12 KiB each). */
  COMMAND_INLINE_EDGE_BYTES: 12 * 1024,
  /** Default max width for host_screenshot compressed output (prevents multi-turn stall). */
  SCREENSHOT_DEFAULT_MAX_WIDTH: 1280,
  /** Default JPEG quality for compressed screenshots. */
  SCREENSHOT_DEFAULT_QUALITY: 78,
  /** Default inline text budget for task_get responses (64 KiB). */
  INLINE_TEXT_MAX_BYTES: 64 * 1024,
  /** Default artifact chunk size (256 KiB). */
  ARTIFACT_CHUNK_BYTES: 256 * 1024,
  /** Default task_get long-poll wait (seconds, safely under 60s MCP client defaults). */
  TASK_GET_DEFAULT_WAIT_SECONDS: 45,
  /** Maximum task_get long-poll wait (seconds; supports 5-minute passive watch loops). */
  TASK_GET_MAX_WAIT_SECONDS: 300,
  /** Recommended peer MCP timeoutSeconds. */
  PEER_MCP_TIMEOUT_SECONDS: 180,
  /** Default ACP stream idle watchdog timeout (seconds). */
  DEFAULT_WATCHDOG_IDLE_SECONDS: 900,
  /** Default max file read size for host_read (64 KiB, prevents blowing remote context). */
  HOST_READ_MAX_BYTES: 64 * 1024,
  /** Default max lines returned by host_read when endLine is omitted. */
  HOST_READ_DEFAULT_MAX_LINES: 400,
  /** Default max entries returned by host_list. */
  HOST_LIST_DEFAULT_MAX_ENTRIES: 300,
  /** Default max matches returned by host_grep. */
  HOST_GREP_DEFAULT_MAX_MATCHES: 80,
  /** Hard cap on matches returned by host_grep. */
  HOST_GREP_MAX_MATCHES: 300,
  /** Skip files larger than 2 MiB during host_grep. */
  HOST_GREP_MAX_FILE_BYTES: 2 * 1024 * 1024,
  /** Truncate individual matched lines in host_grep to prevent huge single-line JSON dumps. */
  HOST_GREP_MAX_LINE_CHARS: 300,
} as const;

export function detectNodeOs(): NodeOs {
  switch (process.platform) {
    case "win32":
      return "windows";
    case "linux":
      return "linux";
    case "darwin":
      return "darwin";
    default:
      return "other";
  }
}
