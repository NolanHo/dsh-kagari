/**
 * Wire protocol shared by the host plugin and the runner service.
 *
 * Transport: a Unix domain socket carrying length-prefixed JSON frames —
 * `[u32 big-endian length][UTF-8 JSON envelope]`. Every value crossing the
 * wire is text, so one JSON encoding is enough; there is no binary channel.
 *
 * @module dsh-shellout-protocol
 */

/** Exact protocol revision this build speaks. A mismatch is fatal, never negotiated down. */
export const PROTOCOL_VERSION = "2.0";

/** Largest frame either side accepts unless the handshake says otherwise. */
export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** Frame kinds: a request, its success or failure reply, and an unsolicited event. */
export type FrameKind = "req" | "res" | "err" | "evt";

/** Requests the host sends to the runner. */
export type RequestMethod =
  | "hello"
  | "ping"
  | "drain"
  | "supRun"
  | "supStart"
  | "supRead"
  | "supWrite"
  | "supResize"
  | "supList"
  | "supClaim"
  | "supKill"
  | "shutdown";

/** One length-prefixed JSON envelope. `id` is 0 on events, which carry no request. */
export interface Envelope<T = unknown> {
  readonly id: number;
  readonly kind: FrameKind;
  readonly method: string;
  readonly payload: T;
}

/** A structured protocol or execution failure crossing the wire. */
export interface WireError {
  /** Stable machine code; see {@link WireErrorCode}. */
  readonly code: WireErrorCode;
  /** One actionable line for the operator. */
  readonly message: string;
  /** Optional structured facts (never a stack trace from the other process). */
  readonly detail?: Record<string, unknown>;
  /** Failure stage for host execution. */
  readonly phase?: string;
  /** Missing interpreter or program, when the failure names one. */
  readonly missing?: string;
}

/** Failure codes a runner reply may carry. */
export type WireErrorCode =
  | "protocol"
  | "version"
  | "unknown-execution"
  | "busy"
  | "rejected"
  | "sup"
  | "internal";

/** Raised locally for a malformed, oversized, or unversioned frame stream. */
export class ProtocolError extends Error {
  /** @param code - machine code for the local failure. @param message - actionable detail. */
  constructor(
    readonly code: WireErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** Runner capabilities reported by the handshake. */
export interface RunnerDescriptor {
  /** Default working directory applied when a request carries none. */
  readonly cwd: string;
  /** Default command deadline in milliseconds. */
  readonly timeoutMs: number;
  /** Upper bound applied to a requested deadline. */
  readonly maxTimeoutMs: number;
  /** Default stdout capture budget in bytes. */
  readonly maxOutputBytes: number;
  /** Sandbox mode the runner's executor applies, when it confines. */
  readonly sandboxMode?: string;
}

/** One captured stream. */
export type StreamName = "stdout" | "stderr";

/** `hello` request payload. */
export interface HelloRequest {
  readonly protocol: string;
  readonly clientBuild: string;
  readonly bootId: string;
  readonly maxFrameBytes: number;
}

/** `hello` reply payload. */
export interface HelloResponse {
  readonly protocol: string;
  readonly runnerBuild: string;
  readonly runnerBootId: string;
  readonly descriptor: RunnerDescriptor;
  readonly maxFrameBytes: number;
  readonly heartbeatMs: number;
}

/** One host entry passed to the service for per-command supervision. */
export interface SupHost {
  /** ssh destination. */
  readonly target: string;
  /** ssh argv words before the destination. */
  readonly ssh?: readonly string[];
  /** Execution root on the target; defaults to `$HOME/.dsh-shellout`. */
  readonly root?: string;
  /** Default working directory on the target. */
  readonly cwd?: string;
  /** Additional environment entries for this host. */
  readonly env?: Readonly<Record<string, string>>;
}

/** `supRun` request payload. */
export interface SupRunRequest {
  /** Stable id used as the job name and kill handle. */
  readonly runId: string;
  /** Remote target; absent runs on the controller. */
  readonly host?: SupHost;
  /** Command line; mutually exclusive with `script`. */
  readonly command?: string;
  /** Exact script body; mutually exclusive with `command`. */
  readonly script?: string;
  /** Arguments appended to the command. */
  readonly args?: readonly string[];
  /** Working directory for this invocation. */
  readonly cwd?: string;
  /** Deadline in milliseconds. */
  readonly timeoutMs: number;
  /** Use the tmux carrier. */
  readonly tmux?: boolean;
  /**
   * Start the command on a terminal instead of pipes.
   *
   * A pty is what makes a run interactive: `supWrite` reaches the program,
   * Ctrl-C and Ctrl-D work, and output carries the terminal's echo. stdout and
   * stderr merge in this mode, and `stderr` stays empty.
   */
  readonly pty?: boolean;
  /** Extra environment entries, applied after the supervisor baseline. */
  readonly env?: Readonly<Record<string, string>>;
}

/** `supRun` reply payload. */
export interface SupRunResponse {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}

/** `supStart` request payload: one run, started without waiting for it. */
export interface SupStartRequest extends SupRunRequest {
  /** Owning session id; opaque to the controller. */
  readonly owner?: string;
  /** The job that already claims this run; opaque to the controller. */
  readonly jobRef?: string;
}

/** `supStart` reply payload. */
export interface SupStartResponse {
  readonly runId: string;
  readonly state: string;
  readonly carrier: string;
  readonly tmux: boolean;
  readonly timeoutMs: number;
}

/** `supRead` request payload: one stream from one absolute byte offset. */
export interface SupReadRequest {
  readonly runId: string;
  readonly stream: StreamName;
  readonly offset: number;
  /** `0` is a snapshot; positive values wait up to 180000 ms for bytes. */
  readonly maxMs?: number;
}

/** `supRead` reply payload; output bytes are base64 so invalid UTF-8 survives. */
export interface SupReadResponse {
  readonly nextOffset: number;
  readonly dataBase64: string;
  /** Complete rendered text when the controller could fit it in one page. */
  readonly text?: string | null;
  readonly settled: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

/** `supWrite` request payload: bytes for a pty run's control channel. */
export interface SupWriteRequest {
  readonly runId: string;
  /** Input bytes, base64 so arbitrary keystrokes survive the wire. */
  readonly dataBase64: string;
}

/** `supWrite` reply payload. */
export interface SupWriteResponse {
  readonly written: number;
}

/** `supResize` request payload: the terminal size a pty run should adopt. */
export interface SupResizeRequest {
  readonly runId: string;
  readonly cols: number;
  readonly rows: number;
}

/** `supResize` reply payload. */
export interface SupResizeResponse {
  readonly cols: number;
  readonly rows: number;
}

/** `supList` request payload. */
export interface SupListRequest {
  readonly owner?: string;
  readonly state?: "running" | "all";
}

/** One supervisor-plane row as the controller reports it. */
export interface SupRunRow {
  readonly id: string;
  readonly command: string;
  readonly cwd: string | null;
  readonly host: string;
  readonly carrier: string;
  readonly state: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly pid: number | null;
  readonly startedAtMs: number;
  readonly finishedAtMs: number | null;
  readonly outOffset: number;
  readonly errOffset: number;
  readonly owner: string;
  readonly jobRef: string;
  /** Whether the run was started on a PTY rather than pipes. */
  readonly pty?: boolean;
}

/** `supList` reply payload. */
export interface SupListResponse {
  readonly runs: readonly SupRunRow[];
}

/** `supClaim` request payload: record the owner and job for one run. */
export interface SupClaimRequest {
  readonly runId: string;
  readonly owner?: string;
  readonly jobRef?: string;
}

/** `supClaim` reply payload. */
export interface SupClaimResponse {
  readonly claimed: boolean;
}

/** `supKill` request payload. */
export interface SupKillRequest {
  readonly runId: string;
}

/** `supKill` reply payload. */
export interface SupKillResponse {
  readonly killed: boolean;
}

/** `ping` request payload: refreshes the boot lease. */
export interface PingRequest {
  readonly bootId: string;
}

/** `drain` request payload. */
export interface DrainRequest {
  readonly timeoutMs: number;
}

/** `drain` reply payload. */
export interface DrainResponse {
  /** Executions still live when the drain returned. */
  readonly live: number;
}

/**
 * Encode one envelope as a length-prefixed frame.
 * @param envelope - the value to send.
 * @param maxFrameBytes - bound applied to the encoded body.
 * @returns the complete frame, header included.
 * @throws ProtocolError when the encoded body exceeds the bound.
 */
export function encodeFrame(
  envelope: Envelope,
  maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  const body = Buffer.from(JSON.stringify(envelope), "utf8");
  if (body.byteLength > maxFrameBytes) {
    throw new ProtocolError(
      "protocol",
      `frame of ${String(body.byteLength)} bytes exceeds the ${String(maxFrameBytes)}-byte cap`,
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

/**
 * Incremental decoder for a byte stream of frames.
 *
 * Buffers partial frames across chunks and rejects an oversized or malformed
 * frame before it is dispatched.
 */
export class FrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  /** @param maxFrameBytes - largest body this decoder accepts. */
  constructor(private readonly maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES) {}

  /** Bytes held for a frame that has not fully arrived. */
  get pendingBytes(): number {
    return this.buffered.byteLength;
  }

  /**
   * Feed one socket chunk.
   * @param chunk - newly received bytes.
   * @returns every complete envelope the chunk completed, in arrival order.
   * @throws ProtocolError on an oversized, empty, or non-JSON frame.
   */
  push(chunk: Buffer): Envelope[] {
    this.buffered = this.buffered.byteLength === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    const frames: Envelope[] = [];
    while (this.buffered.byteLength >= 4) {
      const length = this.buffered.readUInt32BE(0);
      if (length === 0) throw new ProtocolError("protocol", "empty frame");
      if (length > this.maxFrameBytes) {
        throw new ProtocolError(
          "protocol",
          `incoming frame of ${String(length)} bytes exceeds the ${String(this.maxFrameBytes)}-byte cap`,
        );
      }
      if (this.buffered.byteLength < 4 + length) break;
      const body = this.buffered.subarray(4, 4 + length);
      this.buffered = this.buffered.subarray(4 + length);
      frames.push(decodeBody(body));
    }
    return frames;
  }
}

/**
 * Parse one frame body.
 * @param body - UTF-8 JSON bytes.
 * @returns the validated envelope.
 * @throws ProtocolError when the body is not a well-formed envelope.
 */
function decodeBody(body: Buffer): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new ProtocolError("protocol", "frame body is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new ProtocolError("protocol", "frame body is not an object");
  }
  const envelope = parsed as Partial<Envelope>;
  if (typeof envelope.id !== "number" || !Number.isInteger(envelope.id) || envelope.id < 0) {
    throw new ProtocolError("protocol", "frame id must be a non-negative integer");
  }
  if (
    envelope.kind !== "req" &&
    envelope.kind !== "res" &&
    envelope.kind !== "err" &&
    envelope.kind !== "evt"
  ) {
    throw new ProtocolError("protocol", `unknown frame kind ${String(envelope.kind)}`);
  }
  if (typeof envelope.method !== "string" || envelope.method.length === 0) {
    throw new ProtocolError("protocol", "frame method must be a non-empty string");
  }
  return {
    id: envelope.id,
    kind: envelope.kind,
    method: envelope.method,
    payload: envelope.payload,
  };
}
