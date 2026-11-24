/**
 * Host-side service slice this plugin binds to.
 *
 * Declared structurally for the same reason the browser half mirrors the client
 * services: the package holds no dependency on the shell packages, so a shell
 * upgrade that only moves types cannot break the build, and the runtime shape
 * stays exactly what this plugin reads.
 */
import type { RecallQueryEngine } from "./session-query.ts";

/** One registered tool definition, as the tool registry consumes it. */
export interface RecallToolDefinition {
  /** Model-facing tool name. */
  readonly name: string;
  /** Model-facing description. */
  readonly description: string;
  /** JSON Schema for the arguments. */
  readonly parameters: Record<string, unknown>;
  /** Canonical output declaration and its renderer. */
  readonly output: {
    /** JSON Schema of the returned value. */
    readonly schema: Record<string, unknown>;
    /**
     * Render the value into model-facing content blocks.
     * @param args - parsed arguments.
     * @param value - the value returned by execute.
     * @returns content blocks.
     */
    render(args: unknown, value: string): readonly unknown[];
  };
  /** Cooperative deadline in milliseconds. */
  readonly timeoutMs?: number;
  /**
   * Whether this call may run beside sibling calls.
   * @param args - parsed arguments.
   * @returns true when the call is safe to overlap.
   */
  isConcurrencySafe?(args: unknown): boolean;
  /**
   * Run one call.
   * @param args - model arguments.
   * @param exec - execution context carrying cancellation.
   * @returns the declared output value.
   */
  execute(args: unknown, exec: { signal?: AbortSignal }): Promise<string>;
}

/** Tool registry slice. */
export interface RecallToolsService {
  /**
   * Register one definition for the lifetime of the calling plugin.
   * @param definition - tool definition.
   * @param options - registry options (unused here).
   * @returns a disposer removing the tool.
   */
  register(definition: RecallToolDefinition, options?: unknown): () => void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Tool registry (provided by the host tool layer). */
    tools: RecallToolsService;
    /** Session history query engine (provided by the deployment). */
    sessionQuery: RecallQueryEngine;
  }
}
