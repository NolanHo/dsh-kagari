import type { SubagentCatalogEntry } from "@deepseek-ai/dsh-subagent";
import type { AgentPortChildRecord, AgentPortTerminalFact } from "./types.ts";

/**
 * `live` while a resident product process exists for the child, `released` once
 * AgentPort stopped it. Native children have no separate product process and
 * are always `live`.
 */
export type AgentPortResidency = "live" | "released";

/** One `agentport_list` row: the union of external records and native rows. */
export interface AgentPortListRow {
	readonly childId: string;
	readonly source: "external" | "native";
	readonly mode: string;
	readonly adapter?: string;
	readonly remoteId?: string;
	readonly harness?: string;
	readonly residency: AgentPortResidency;
	readonly model?: string;
	readonly reasoningEffort?: string;
	readonly label: string;
	readonly cwd: string;
	readonly status: string;
	readonly terminal?: AgentPortTerminalRow;
}

/** JSON projection of a terminal fact for the tool output schema. */
export interface AgentPortTerminalRow {
	readonly childId: string;
	readonly sessionId: string;
	readonly outcome: "success" | "failure";
	readonly stopReason: string;
	readonly output: string;
	readonly failure?: { readonly message: string };
	readonly turn?: number;
	readonly usage?: Readonly<Record<string, number>>;
	readonly wallClockMs?: number;
}

function terminalRow(fact: AgentPortTerminalFact): AgentPortTerminalRow {
	return {
		childId: fact.childId,
		sessionId: fact.sessionId,
		outcome: fact.outcome,
		stopReason: fact.stopReason,
		output: fact.output,
		...(fact.failure === undefined ? {} : { failure: { message: fact.failure.message } }),
		...(fact.turn === undefined ? {} : { turn: fact.turn }),
		...(fact.usage === undefined ? {} : { usage: { ...fact.usage } }),
		...(fact.wallClockMs === undefined ? {} : { wallClockMs: fact.wallClockMs }),
	};
}

/**
 * Project one durable external record into a list row.
 * @param record - Registry record for the child.
 * @param residency - Whether a resident product process exists.
 * @param status - Live Agent status; `inactive` when no Agent is registered.
 * @returns The row fields.
 */
export function externalListRow(
	record: AgentPortChildRecord,
	residency: AgentPortResidency,
	status: string,
): AgentPortListRow {
	return {
		childId: record.childId,
		source: "external",
		mode: record.mode ?? "continuable",
		adapter: record.adapter,
		remoteId: record.remoteId,
		...(record.harness === undefined ? {} : { harness: record.harness }),
		...(record.terminal === undefined ? {} : { terminal: terminalRow(record.terminal) }),
		residency,
		...(record.model === undefined ? {} : { model: record.model }),
		...(record.reasoningEffort === undefined ? {} : { reasoningEffort: record.reasoningEffort }),
		label: record.label,
		cwd: record.cwd,
		status,
	};
}

/** Live facts about one host catalog entry that the entry itself does not carry. */
export interface NativeRowOptions {
	/** Live Agent status, or `inactive` when the host released the child. */
	readonly status: string;
	/** Session working directory; empty when the host no longer holds the Agent. */
	readonly cwd: string;
	/** Product model the child was started with, when AgentPort started it. */
	readonly model?: string;
	/** Reasoning effort the child was started with, when AgentPort started it. */
	readonly reasoningEffort?: string;
}

/**
 * Project one host catalog entry into a list row. Native children are started
 * by the host spawn/fork provider, so they always report the `dsh` adapter and
 * live residency.
 * @param entry - Host catalog entry for the child.
 * @param options - Live status, cwd, and any recorded model selection.
 * @returns The row fields.
 */
export function nativeListRow(
	entry: SubagentCatalogEntry,
	options: NativeRowOptions,
): AgentPortListRow {
	return {
		childId: entry.id,
		source: "native",
		mode: entry.mode,
		adapter: "dsh",
		remoteId: entry.id,
		residency: "live",
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.reasoningEffort === undefined
			? {}
			: { reasoningEffort: options.reasoningEffort }),
		label: entry.label ?? "native task",
		cwd: options.cwd,
		status: options.status,
	};
}
