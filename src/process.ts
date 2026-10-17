import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
import type { Readable, Writable } from "node:stream";

/** One managed child exposing the streams a product protocol needs. */
export interface ManagedProcess {
	readonly handle: SubprocessHandle;
	readonly stdin: Writable;
	readonly stdout: Readable;
}

export const DEFAULT_DISPOSE_GRACE_MS = 3_000;

/**
 * Start one product process through DSH's subprocess seam. The seam owns
 * credential scrubbing, managed-range termination, and process-tree teardown;
 * the adapter owns only the protocol.
 */
export function spawnManaged(
	ctx: Context,
	argv: readonly string[],
	cwd: string,
	env: Readonly<Record<string, string>>,
	graceMs = DEFAULT_DISPOSE_GRACE_MS,
): ManagedProcess {
	const handle = ctx.subprocess.spawn({
		argv,
		cwd,
		stdio: { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
		graceMs: Math.max(1, graceMs),
		env: { ...env },
	});
	if (handle.stdin === undefined || handle.stdout === undefined) {
		handle.terminate();
		throw new Error("agentport: subprocess seam did not provide stdin/stdout pipes");
	}
	return { handle, stdin: handle.stdin, stdout: handle.stdout };
}

/** Terminate and await the full managed range. Idempotent at the seam. */
export async function disposeManaged(process: ManagedProcess): Promise<void> {
	process.handle.terminate();
	await process.handle.waitForExit().catch(() => undefined);
}
