/** Stable failure classes an AgentPort caller may branch on. */
export type AgentPortErrorCode =
  | "AGENTPORT_STARTUP_TIMEOUT"
  | "AGENTPORT_REQUEST_TIMEOUT"
  | "AGENTPORT_PROCESS_EXIT"
  | "AGENTPORT_JSON_RPC_ERROR"
  | "AGENTPORT_TURN_FAILED"
  | "AGENTPORT_TURN_ABORTED"
  | "AGENTPORT_PROTOCOL_ERROR"
  | "AGENTPORT_CAPACITY";

/**
 * Context every AgentPort failure may carry. `details` is diagnostic metadata
 * (command, cwd, stderr tail, product ids), never credentials.
 */
export interface AgentPortErrorOptions {
  readonly stage?: string;
  readonly adapter?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/**
 * One typed failure crossing an adapter, the JSON-RPC peer, or admission.
 * The `code` is stable; the message is for humans and diagnostics.
 */
export class AgentPortError extends Error {
  readonly code: AgentPortErrorCode;
  readonly stage?: string;
  readonly adapter?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: AgentPortErrorCode, message: string, options: AgentPortErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AgentPortError";
    this.code = code;
    this.stage = options.stage;
    this.adapter = options.adapter;
    this.details = options.details;
  }
}

/** Whether a caught value is one of AgentPort's typed failures. */
export function isAgentPortError(value: unknown): value is AgentPortError {
  return value instanceof AgentPortError;
}
