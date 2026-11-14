import type { Context } from "@deepseek-ai/cordis";
import { SessionId, type SessionId as SessionIdType } from "@deepseek-ai/dsh-session";
import type { SubagentCatalogEntry } from "@deepseek-ai/dsh-subagent";
import type { AgentPortService } from "./service.ts";

/**
 * Merge AgentPort's external records into the host's durable child listing.
 * The host owns native rows; extra fields are additive and ignored by readers
 * that only know the base catalog shape.
 */
export function installCatalogBridge(ctx: Context, service: AgentPortService): void {
	const runtime = ctx.subagents;
	const original = runtime.listChildren;
	if (typeof original !== "function") return;

	Object.defineProperty(runtime, "listChildren", {
		configurable: true,
		value: async function (
			this: typeof runtime,
			parentSessionId: SessionIdType,
			signal?: AbortSignal,
		): Promise<readonly SubagentCatalogEntry[]> {
			const rows = await original.call(this, parentSessionId, signal);
			const merged: Array<SubagentCatalogEntry & Record<string, unknown>> = rows.map(
				(row) => ({
					...row,
					source: (row as { source?: string }).source ?? "native",
					status: ctx.agents.get(row.id)?.status ?? "inactive",
				}),
			);
			for (const record of service.listByParent(parentSessionId)) {
				const index = merged.findIndex((row) => row.id === record.childId);
				const fields = {
					source: "external",
					adapter: record.adapter,
					status: ctx.agents.get(SessionId(record.childId))?.status ?? "inactive",
					...(record.terminal === undefined ? {} : { terminal: record.terminal }),
				};
				if (index === -1) {
					merged.push({
						id: SessionId(record.childId),
						createdAt: record.createdAt,
						mode: "continuable",
						label: record.label,
						...fields,
					} as SubagentCatalogEntry & Record<string, unknown>);
				} else {
					merged[index] = { ...merged[index], ...fields };
				}
			}
			return merged;
		},
	});

	ctx.effect(
		() => () => {
			Object.defineProperty(runtime, "listChildren", {
				configurable: true,
				value: original,
			});
		},
		"agentport: catalog bridge",
	);
}
