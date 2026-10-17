import { spawn, type ChildProcess } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
	client,
	methods,
	ndJsonStream,
	PROTOCOL_VERSION,
	type ClientConnection,
} from "@agentclientprotocol/sdk";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { EventQueue } from "../event-queue.ts";
import type {
	ExternalAdapter,
	ExternalEvent,
	ExternalSession,
	ProviderRuntimeOptions,
} from "../types.ts";

interface LiveOmpSession {
	readonly child: ChildProcess;
	readonly connection: ClientConnection;
	readonly sessionId: string;
	readonly cwd: string;
}

type PromptSink = (event: ExternalEvent) => void;

/**
 * OMP's Agent Client Protocol adapter. One persistent `omp acp` child owns
 * one or more ACP sessions; prompts continue the same remote session and a
 * fresh process reattaches it through `session/load`.
 */
export class OmpAdapter implements ExternalAdapter {
	readonly id = "omp";
	readonly label = "OMP";
	readonly #sessions = new Map<string, LiveOmpSession>();
	readonly #sinks = new Map<string, PromptSink[]>();
	#permission: "allow" | "reject" = "reject";

	async available(options: ProviderRuntimeOptions): Promise<boolean> {
		return await executableExists(options.command);
	}

	async start(options: ProviderRuntimeOptions, cwd: string): Promise<ExternalSession> {
		this.#permission = readPermission(options.permissionMode);
		const live = await this.#launch(options, cwd);
		try {
			const response = await live.connection.agent.request(methods.agent.session.new, {
				cwd,
				mcpServers: [],
			});
			const session: LiveOmpSession = { ...live, sessionId: response.sessionId, cwd };
			this.#sessions.set(response.sessionId, session);
			return { remoteId: response.sessionId, cwd };
		} catch (error) {
			live.child.kill("SIGKILL");
			throw error;
		}
	}

	async resume(
		options: ProviderRuntimeOptions,
		remoteId: string,
		cwd: string,
	): Promise<ExternalSession> {
		this.#permission = readPermission(options.permissionMode);
		const live = await this.#launch(options, cwd);
		try {
			await live.connection.agent.request(methods.agent.session.load, {
				sessionId: remoteId,
				cwd,
				mcpServers: [],
			});
			this.#sessions.set(remoteId, { ...live, sessionId: remoteId, cwd });
			return { remoteId, cwd };
		} catch (error) {
			live.child.kill("SIGKILL");
			throw error;
		}
	}

	async *prompt(
		session: ExternalSession,
		content: readonly ContentBlock[],
		signal: AbortSignal,
		_options: ProviderRuntimeOptions,
	): AsyncIterable<ExternalEvent> {
		const live = this.#sessions.get(session.remoteId);
		if (live === undefined) {
			throw new Error(`agentport/omp: session "${session.remoteId}" is not live`);
		}
		const queue = new EventQueue();
		const sink: PromptSink = (event) => queue.push(event);
		const sinks = this.#sinks.get(session.remoteId) ?? [];
		sinks.push(sink);
		this.#sinks.set(session.remoteId, sinks);

		const onAbort = (): void => {
			void live.connection.agent
				.notify(methods.agent.session.cancel, { sessionId: session.remoteId })
				.catch(() => undefined);
			queue.end();
		};
		signal.addEventListener("abort", onAbort, { once: true });

		const running = live.connection.agent
			.request(methods.agent.session.prompt, {
				sessionId: session.remoteId,
				prompt: toAcpPrompt(content),
			})
			.then((response) => {
				queue.push({ kind: "turn_end", stopReason: stopReasonOf(response) });
				queue.end();
			})
			.catch((error: unknown) => {
				queue.fail(error);
			});

		try {
			for (;;) {
				const next = await queue.next();
				if (next.done) break;
				yield next.value;
			}
			await running;
		} finally {
			signal.removeEventListener("abort", onAbort);
			const current = this.#sinks.get(session.remoteId);
			if (current !== undefined) {
				const index = current.indexOf(sink);
				if (index >= 0) current.splice(index, 1);
				if (current.length === 0) this.#sinks.delete(session.remoteId);
			}
		}
	}

	async cancel(session: ExternalSession): Promise<void> {
		const live = this.#sessions.get(session.remoteId);
		if (live === undefined) return;
		await live.connection.agent
			.notify(methods.agent.session.cancel, { sessionId: session.remoteId })
			.catch(() => undefined);
	}

	async dispose(session: ExternalSession): Promise<void> {
		const live = this.#sessions.get(session.remoteId);
		if (live === undefined) return;
		this.#sessions.delete(session.remoteId);
		this.#sinks.delete(session.remoteId);
		live.child.kill("SIGTERM");
	}

	async #launch(options: ProviderRuntimeOptions, cwd: string): Promise<{
		readonly child: ChildProcess;
		readonly connection: ClientConnection;
	}> {
		const child: ChildProcess = spawn(options.command, [...options.args], {
			cwd,
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "inherit"],
		});
		const app = client({ name: "dsh-agentport" })
			.onNotification(methods.client.session.update, ({ params }) => {
				const sinks = this.#sinks.get(params.sessionId);
				if (sinks === undefined) return Promise.resolve();
				const events = mapSessionUpdate(params.update);
				for (const sink of sinks) {
					for (const event of events) sink(event);
				}
				return Promise.resolve();
			})
			.onRequest(methods.client.session.requestPermission, ({ params }) => {
				if (this.#permission === "allow") {
					const allow = params.options.find(
						(option) =>
							option.kind === "allow_once" || option.kind === "allow_always",
					);
					if (allow !== undefined) {
						return Promise.resolve({
							outcome: { outcome: "selected", optionId: allow.optionId },
						});
					}
				}
				return Promise.resolve({ outcome: { outcome: "cancelled" } });
			});
		const connection = app.connect(
			ndJsonStream(
				Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>,
				Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>,
			),
		);
		await connection.agent.request(methods.agent.initialize, {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
		});
		return { child, connection };
	}
}

function stopReasonOf(value: unknown): string {
	if (typeof value !== "object" || value === null || !("stopReason" in value)) {
		return "unknown";
	}
	return typeof value.stopReason === "string" ? value.stopReason : "unknown";
}

function readPermission(value: string | undefined): "allow" | "reject" {
	return value === "allow" ? "allow" : "reject";
}

function toAcpPrompt(content: readonly ContentBlock[]): { type: "text"; text: string }[] {
	const blocks: { type: "text"; text: string }[] = [];
	for (const block of content) {
		if (block.type === "text") blocks.push({ type: "text", text: block.text });
	}
	return blocks;
}

function mapSessionUpdate(update: unknown): ExternalEvent[] {
	if (typeof update !== "object" || update === null) return [];
	const candidate = update as { sessionUpdate?: unknown };
	switch (candidate.sessionUpdate) {
		case "agent_message_chunk": {
			const text = textOf(update);
			return text === undefined ? [] : [{ kind: "text_delta", text }];
		}
		case "agent_thought_chunk": {
			const text = textOf(update);
			return text === undefined ? [] : [{ kind: "thinking_delta", text }];
		}
		case "tool_call": {
			const call = update as {
				toolCallId?: unknown;
				title?: unknown;
				rawInput?: unknown;
			};
			if (typeof call.toolCallId !== "string") return [];
			return [
				{
					kind: "tool_start",
					id: call.toolCallId,
					name: typeof call.title === "string" ? call.title : "tool",
					input: call.rawInput,
				},
			];
		}
		case "tool_call_update": {
			const call = update as {
				toolCallId?: unknown;
				status?: unknown;
				rawOutput?: unknown;
				content?: unknown;
			};
			if (typeof call.toolCallId !== "string") return [];
			const output = toolOutput(call.content, call.rawOutput);
			if (call.status === "completed" || call.status === "failed") {
				return [
					{
						kind: "tool_end",
						id: call.toolCallId,
						output,
						isError: call.status === "failed",
					},
				];
			}
			return [{ kind: "tool_update", id: call.toolCallId, output }];
		}
		default:
			return [];
	}
}

function textOf(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	if (!("content" in value)) return undefined;
	const content = value.content;
	if (typeof content !== "object" || content === null) return undefined;
	if (!("type" in content) || content.type !== "text") return undefined;
	if (!("text" in content) || typeof content.text !== "string") return undefined;
	return content.text;
}

function toolOutput(content: unknown, rawOutput: unknown): string {
	if (typeof content === "object" && content !== null && "type" in content) {
		if (content.type === "content") {
			const inner = "content" in content ? content.content : undefined;
			if (typeof inner === "object" && inner !== null) {
				const text = textOf({ content: inner });
				if (text !== undefined) return text;
			}
		}
	}
	if (typeof rawOutput === "string") return rawOutput;
	return "";
}

async function executableExists(command: string): Promise<boolean> {
	if (command.includes("/") || command.includes("\\")) {
		return await canExecute(command);
	}
	const path = process.env.PATH ?? "";
	for (const entry of path.split(delimiter)) {
		if (entry === "") continue;
		if (await canExecute(join(entry, command))) return true;
	}
	return false;
}

async function canExecute(path: string): Promise<boolean> {
	try {
		await access(isAbsolute(path) ? path : join(process.cwd(), path), constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
