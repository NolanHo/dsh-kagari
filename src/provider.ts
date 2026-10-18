import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type {
	ResolvedSubagentStartRequest,
	SubagentCapabilities,
	SubagentProvider,
	SubagentRun,
} from "@deepseek-ai/dsh-subagent";
import type { AgentPortService } from "./service.ts";
import type { ExternalAdapter, ProviderRuntimeOptions } from "./types.ts";

const NO_CAPABILITIES: SubagentCapabilities = {
	agentOptions: false,
	outputSchema: false,
	depthLimit: false,
	toolFilter: false,
	persona: false,
};

/**
 * Native `ctx.subagents` start provider for one AgentPort adapter. It creates
 * the same real child Session as `agentport_delegate`, so native `subagent`
 * calls get progress, while the native service owns the one-shot catalog entry.
 */
export class AgentPortProvider implements SubagentProvider {
	readonly name: string;
	readonly capabilities = NO_CAPABILITIES;
	readonly inheritsParentContext = false;

	constructor(
		private readonly service: AgentPortService,
		private readonly adapter: ExternalAdapter,
		private readonly runtime: ProviderRuntimeOptions,
	) {
		this.name = `agentport:${adapter.id}`;
	}

	async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
		const task = taskText(request.prompt);
		const started = await this.service.startOneShot({
			adapter: this.adapter,
			runtime: this.runtime,
			parent: request.parent,
			task,
			label: request.label ?? `${this.adapter.label} task`,
			...(this.runtime.cwd === undefined ? {} : { cwd: this.runtime.cwd }),
			signal: request.signal,
		});
		return {
			id: SessionId(started.childId),
			localAgent: started.agent as Agent,
			result: started.result.then((result) => ({
				output: result.output,
				stopReason: result.stopReason,
			})),
			dispose: started.dispose,
		};
	}
}

function taskText(prompt: readonly ContentBlock[]): string {
	const texts: string[] = [];
	for (const block of prompt) {
		if (block.type !== "text") {
			throw new Error("agentport: native one-shot prompts must contain only text blocks");
		}
		texts.push(block.text);
	}
	if (texts.every((text) => text.trim().length === 0)) {
		throw new Error("agentport: native one-shot prompt must not be empty");
	}
	return texts.join("");
}
