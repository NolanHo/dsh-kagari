import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type ContentBlock, type MessageId } from "@deepseek-ai/dsh-llm";
import { SessionId, type Session, type SessionEvent } from "@deepseek-ai/dsh-session";
import type { SessionHandle } from "@deepseek-ai/dsh-session-persistence";
import {
	snapshotSubagentDescriptor,
	type SubagentDescriptorData,
} from "@deepseek-ai/dsh-subagent";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { BridgeAgent } from "./bridge-agent.ts";
import { AgentPortRegistry } from "./registry.ts";
import type { AgentPortChildRecord, ExternalAdapter, ExternalSession, ProviderRuntimeOptions } from "./types.ts";

export interface AgentPortStartRequest {
	readonly adapter: ExternalAdapter;
	readonly runtime: ProviderRuntimeOptions;
	readonly parent: Agent;
	readonly task: string;
	readonly label: string;
	readonly cwd?: string;
	readonly mode?: "one-shot" | "continuable";
	readonly appendCatalog?: boolean;
	readonly signal?: AbortSignal;
}

export interface AgentPortStartResult {
	readonly childId: string;
	readonly adapter: string;
	readonly remoteId: string;
}

interface LiveChild {
	readonly agent: BridgeAgent;
	record: AgentPortChildRecord;
	readonly detachAgent: () => void;
	readonly detachSession: () => void;
	readonly stored?: SessionHandle;
}

/**
 * Owns the live external-agent children of one host process. Each child is a
 * real DSH Session and Agent; the registry only remembers the product-side
 * session id needed after a restart.
 */
export class AgentPortService {
	readonly #ctx: Context;
	readonly #registry: AgentPortRegistry;
	readonly #children = new Map<string, LiveChild>();
	readonly #adapters: ReadonlyMap<string, ExternalAdapter>;
	readonly #runtimeFor: (id: string) => ProviderRuntimeOptions;
	readonly #maxConcurrent: number;

	constructor(
		ctx: Context,
		maxConcurrent: number,
		adapters: ReadonlyMap<string, ExternalAdapter>,
		runtimeFor: (id: string) => ProviderRuntimeOptions,
		registry = new AgentPortRegistry(),
	) {
		this.#ctx = ctx;
		this.#maxConcurrent = maxConcurrent;
		this.#adapters = adapters;
		this.#runtimeFor = runtimeFor;
		this.#registry = registry;
	}

	async init(): Promise<void> {
		await this.#registry.load();
	}

	get(childId: string): LiveChild | undefined {
		return this.#children.get(childId);
	}

	list(parent: Agent): AgentPortChildRecord[] {
		return this.#registry
			.list()
			.filter((record) => record.parentId === parent.id);
	}

	async start(request: AgentPortStartRequest): Promise<AgentPortStartResult> {
		if (this.#children.size >= this.#maxConcurrent) {
			throw new Error(
				`agentport: concurrency limit reached (${this.#maxConcurrent} live children)`,
			);
		}
		const parentCwd = request.parent.session.header.cwd;
		const cwd = resolveCwd(request.cwd ?? parentCwd, "agentport");
		const session = this.#createChildSession(request.parent, cwd);
		const label = request.label.trim() === "" ? request.adapter.label : request.label;
		const mode = request.mode ?? "continuable";
		const descriptor: SubagentDescriptorData =
			mode === "one-shot"
				? snapshotSubagentDescriptor({
						mode: "one-shot",
						provider: `agentport:${request.adapter.id}`,
						label,
					})
				: snapshotSubagentDescriptor({
						mode: "continuable",
						provider: `agentport:${request.adapter.id}`,
						label,
					});

		const stored = await this.#ctx.sessionPersistence.create(session.header);
		const remote = await request.adapter.start(request.runtime, cwd).catch(async (error: unknown) => {
			await stored.close().catch(() => undefined);
			throw error;
		});
		let agent: BridgeAgent;
		let detachSession: (() => void) | undefined;
		let detachAgent: () => void;
		try {
			agent = new BridgeAgent(
				this.#ctx,
				session,
				request.adapter,
				remote,
				request.runtime,
			);
			detachSession = agent.ctx.sessions.enter(session);
			agent.ctx.sessions.announce(session);
			session.append("subagent/descriptor", descriptor);
			detachAgent = this.#ctx.agents.register(agent);
		} catch (error) {
			await request.adapter.dispose(remote).catch(() => undefined);
			await stored.close().catch(() => undefined);
			detachSession?.();
			throw error;
		}
		const record: AgentPortChildRecord = {
			childId: session.id,
			parentId: request.parent.id,
			adapter: request.adapter.id,
			remoteId: remote.remoteId,
			cwd,
			label,
			createdAt: session.header.createdAt,
			mode,
		};
		this.#children.set(session.id, {
			agent,
			record,
			detachAgent,
			detachSession,
			stored,
		});
		if (request.appendCatalog !== false) {
			this.#appendCatalog(request.parent.session, session, label, mode);
		}
		await this.#registry.set(record);
		agent.followup(
			createUserMessage({
				content: [{ type: "text", text: request.task }],
				source: { kind: "user" },
			}),
		);
		void agent.whenIdle().then(async () => {
			const live = this.#children.get(session.id);
			if (live === undefined) return;
			const remoteId = agent.remote.remoteId;
			if (remoteId === live.record.remoteId) return;
			live.record = { ...live.record, remoteId };
			await this.#registry.set(live.record).catch(() => undefined);
			await live.stored?.flush().catch(() => undefined);
		});
		return {
			childId: session.id,
			adapter: request.adapter.id,
			remoteId: remote.remoteId,
		};
	}

	async startOneShot(request: AgentPortStartRequest): Promise<{
		readonly childId: string;
		readonly agent: BridgeAgent;
		readonly result: Promise<{ output: ContentBlock[]; stopReason: "completed" | "aborted" | "error" | "max-tokens" | "refusal" }>;
		readonly dispose: () => Promise<void>;
	}> {
		if (request.signal?.aborted) throw new Error("agentport: request aborted before start");
		const started = await this.start({ ...request, mode: "one-shot", appendCatalog: false });
		const live = this.#children.get(started.childId);
		if (live === undefined) throw new Error("agentport: one-shot child disappeared during publication");
		const parent = request.parent;
		const onAbort = (): void => this.interrupt(parent, started.childId);
		request.signal?.addEventListener("abort", onAbort, { once: true });
		const result = live.agent.whenIdle().then(() => {
			const text = lastAssistantText(live.agent.session);
			return {
				output: text === "" ? [] : [{ type: "text" as const, text }],
				stopReason: lastTurnStopReason(live.agent.session),
			};
		}).finally(() => request.signal?.removeEventListener("abort", onAbort));
		return {
			childId: started.childId,
			agent: live.agent,
			result,
			dispose: async () => {
				request.signal?.removeEventListener("abort", onAbort);
				await this.dispose(parent, started.childId).catch(() => undefined);
			},
		};
	}

	async send(
		parent: Agent,
		childId: string,
		content: readonly ContentBlock[],
		delivery: "queue" | "steer" = "queue",
	): Promise<MessageId> {
		const child = await this.#restoreIfNeeded(parent, childId);
		const message = createUserMessage({ content, source: { kind: "user" } });
		if (delivery === "steer") child.agent.steer(message);
		else child.agent.followup(message);
		return message.id;
	}

	async wait(
		parent: Agent,
		childId: string,
		timeoutMs: number,
	): Promise<{ settled: boolean; output: string }> {
		const child = await this.#restoreIfNeeded(parent, childId);
		const timeout = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => timeout.resolve(false), Math.max(0, timeoutMs));
		try {
			const settled = await Promise.race([
				child.agent.whenIdle().then(() => true),
				timeout.promise,
			]);
			if (settled) await child.stored?.flush().catch(() => undefined);
			return { settled, output: settled ? lastAssistantText(child.agent.session) : "" };
		} finally {
			clearTimeout(timer);
		}
	}

	interrupt(parent: Agent, childId: string): void {
		const child = this.#children.get(childId);
		if (child === undefined) {
			const record = this.#registry.get(childId);
			if (record === undefined || record.parentId !== parent.id) {
				throw new Error(`agentport: unknown or inactive child "${childId}"`);
			}
			return;
		}
		if (child.record.parentId !== parent.id) {
			throw new Error(
				`agentport: child "${childId}" is not owned by session "${parent.id}"`,
			);
		}
		child.agent.cancel({ kind: "user" });
	}

	owns(childId: string): boolean {
		const record = this.#children.get(childId)?.record ?? this.#registry.get(childId);
		return record !== undefined && record.mode !== "one-shot";
	}

	record(childId: string): AgentPortChildRecord | undefined {
		return this.#children.get(childId)?.record ?? this.#registry.get(childId);
	}

	async dispose(parent: Agent, childId: string): Promise<void> {
		const child = this.#authorize(parent, childId);
		this.#children.delete(childId);
		await child.agent.dispose();
		child.detachAgent();
		child.detachSession();
		await child.stored?.close().catch(() => undefined);
		await this.#registry.delete(childId);
	}

	async disposeAll(): Promise<void> {
		const children = [...this.#children.values()];
		this.#children.clear();
		for (const child of children) {
			await child.agent.dispose().catch(() => undefined);
			child.detachAgent();
			child.detachSession();
			await child.stored?.close().catch(() => undefined);
		}
	}

	async #restoreIfNeeded(parent: Agent, childId: string): Promise<LiveChild> {
		const live = this.#children.get(childId);
		if (live !== undefined) return live;
		const record = this.#registry.get(childId);
		if (record === undefined || record.parentId !== parent.id) {
			throw new Error(`agentport: unknown or inactive child "${childId}"`);
		}
		const adapter = this.#adapters.get(record.adapter);
		if (adapter === undefined) {
			throw new Error(`agentport: adapter "${record.adapter}" is not installed`);
		}
		if (adapter.resume === undefined) {
			throw new Error(`agentport: adapter "${record.adapter}" cannot resume`);
		}
		const stored = await this.#ctx.sessionPersistence.open(SessionId(childId), "write");
		const read = await stored.read(0);
		const events: SessionEvent[] = [...read.events];
		const session = this.#ctx.sessions.prepare(SessionId(childId), {
			eventState: read.eventState,
			seed: events,
			meta: stored.header,
			inheritedEventCount: stored.inheritedEventCount,
		});
		const remote = await adapter.resume(
			this.#runtimeFor(record.adapter),
			record.remoteId,
			record.cwd,
		).catch(async (error: unknown) => {
			await stored.close().catch(() => undefined);
			throw error;
		});
		const agent = new BridgeAgent(
			this.#ctx,
			session,
			adapter,
			remote,
			this.#runtimeFor(record.adapter),
		);
		const detachSession = agent.ctx.sessions.enter(session);
		let detachAgent: () => void;
		try {
			agent.ctx.sessions.announce(session);
			detachAgent = this.#ctx.agents.register(agent);
		} catch (error) {
			await adapter.dispose(remote).catch(() => undefined);
			await stored.close().catch(() => undefined);
			detachSession();
			throw error;
		}
		const restoredRecord: AgentPortChildRecord = remote.remoteId === record.remoteId
			? record
			: { ...record, remoteId: remote.remoteId };
		if (restoredRecord !== record) await this.#registry.set(restoredRecord).catch(() => undefined);
		const restored: LiveChild = {
			agent,
			record: restoredRecord,
			detachAgent,
			detachSession,
			stored,
		};
		this.#children.set(childId, restored);
		return restored;
	}

	#authorize(parent: Agent, childId: string): LiveChild {
		const child = this.#children.get(childId);
		if (child === undefined) {
			throw new Error(`agentport: unknown or inactive child "${childId}"`);
		}
		if (child.record.parentId !== parent.id) {
			throw new Error(
				`agentport: child "${childId}" is not owned by session "${parent.id}"`,
			);
		}
		return child;
	}

	#createChildSession(parent: Agent, cwd: string): Session {
		const childId = SessionId(randomUUID());
		const depth = (parent.session.header.delegationDepth ?? 0) + 1;
		const session = this.#ctx.sessions.prepare(childId, {
			meta: {
				cwd,
				parentSession: parent.session.id,
				origin: "subagent",
				delegationDepth: depth,
			},
		});
		return session;
	}

	#appendCatalog(
		parent: Session,
		child: Session,
		label: string,
		mode: "one-shot" | "continuable",
	): void {
		parent.append("subagent/catalog", {
			version: 1,
			childId: child.id,
			childCreatedAt: child.header.createdAt,
			mode,
			label,
		});
	}
}

function lastTurnStopReason(
	session: Session,
): "completed" | "aborted" | "error" | "max-tokens" | "refusal" {
	const events = session.snapshotEvents();
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.type !== "turn/end") continue;
		switch (event.data.reason.kind) {
			case "completed":
				return "completed";
			case "aborted":
				return "aborted";
			case "max-tokens":
				return "max-tokens";
			case "blocked":
				return "refusal";
			default:
				return "error";
		}
	}
	return "error";
}

function lastAssistantText(session: Session): string {
	const events = session.snapshotEvents();
	for (let index = events.length - 1; index >= 0; index -= 1) {
		const event = events[index];
		if (event.type !== "assistant/message") continue;
		return event.data.message.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
	}
	return "";
}

function resolveCwd(value: string | undefined, name: string): string {
	if (value === undefined || value.trim() === "") {
		throw new Error(
			`${name}: no working directory — delegate from a parent session with a cwd or configure one`,
		);
	}
	const resolved = isAbsolute(value) ? value : resolve(value);
	return resolved;
}
