import { SessionId } from "@deepseek-ai/dsh-session";
import type {
  ResolvedSubagentStartRequest,
  SubagentCapabilities,
  SubagentProvider,
  SubagentRun,
} from "@deepseek-ai/dsh-subagent";
import { applyRunOptions } from "./harness.ts";
import type { AgentPortService } from "./service.ts";
import type { AgentPortRunOptions, ExternalAdapter, ProviderRuntimeOptions } from "./types.ts";

const CAPABILITIES: SubagentCapabilities = {
  agentOptions: true,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
};

/**
 * `ctx.subagents` start provider for one AgentPort adapter. The scheduler's
 * delegation tool starts it like any other provider; the child is a real DSH
 * Session with live progress, while the host owns the activation lifecycle.
 */
export class AgentPortProvider implements SubagentProvider {
  readonly name: string;
  readonly capabilities = CAPABILITIES;
  readonly inheritsParentContext = false;

  constructor(
    private readonly service: AgentPortService,
    private readonly adapter: ExternalAdapter,
    private readonly runtime: ProviderRuntimeOptions,
    private readonly allowedModels?: readonly string[],
    private readonly resolveHarness?: (id: string) => ProviderRuntimeOptions,
  ) {
    this.name = `agentport:${adapter.id}`;
  }

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const options = request.agentOptions;
    if (
      options?.provider !== undefined ||
      options?.reasoningEffort !== undefined ||
      options?.maxTokens !== undefined
    ) {
      throw new Error(
        `agentport/unsupported-option: external adapter "${this.adapter.id}" only supports a model override`,
      );
    }
    const runOptions = (options as { agentport?: AgentPortRunOptions } | undefined)?.agentport;
    let runtime = this.runtime;
    if (runOptions?.harness !== undefined) {
      if (this.resolveHarness === undefined) {
        throw new Error(
          `agentport/harness-unknown: harness "${runOptions.harness}" is not configured`,
        );
      }
      runtime = this.resolveHarness(runOptions.harness);
    }
    if (runOptions !== undefined) {
      runtime = applyRunOptions(runOptions.harness ?? "inline", runOptions, this.adapter, runtime);
    }
    const runLabel = runOptions?.label;
    if (
      runLabel !== undefined &&
      request.label !== undefined &&
      runLabel.trim() !== request.label.trim()
    ) {
      throw new Error(
        `agentport/label-conflict: request label "${request.label}" differs from agentOptions label "${runLabel}"`,
      );
    }
    const label = normalizeLabel(runLabel ?? request.label ?? `${this.adapter.label} task`);
    const directModel = options?.model;
    const runModel = runOptions?.model;
    if (directModel !== undefined && runModel !== undefined && directModel !== runModel) {
      throw new Error(
        `agentport/model-not-allowed: conflicting model overrides "${directModel}" and "${runModel}"`,
      );
    }
    if (
      directModel !== undefined &&
      (this.allowedModels === undefined || !this.allowedModels.includes(directModel))
    ) {
      // A bare caller-selected model is authorized here; a deployment model
      // (AgentPort catalog or a role alias) carries its authorization in the
      // per-call envelope, but the provider still enforces a configured
      // allowlist so an alias cannot escape it.
      throw new Error(
        `agentport/model-not-allowed: model "${directModel}" is not allowed for adapter "${this.adapter.id}"`,
      );
    }
    if (
      runModel !== undefined &&
      this.allowedModels !== undefined &&
      !this.allowedModels.includes(runModel)
    ) {
      throw new Error(
        `agentport/model-not-allowed: model "${runModel}" is not allowed for adapter "${this.adapter.id}" (allowed: ${this.allowedModels.join(", ")})`,
      );
    }
    const model = runModel ?? directModel;
    if (model !== undefined) runtime = { ...runtime, model };
    const content = request.prompt;
    const prompt = {
      ...(runOptions?.appendSystemPrompt === undefined
        ? {}
        : { appendSystem: runOptions.appendSystemPrompt }),
      user: content,
    };
    const started = await this.service.startManaged({
      adapter: this.adapter,
      runtime,
      parent: request.parent,
      task: "",
      content,
      prompt,
      ...(runOptions?.harness === undefined ? {} : { harness: runOptions.harness }),
      label,
      cwd: request.cwd,
      signal: request.signal,
    });
    return {
      id: SessionId(started.childId),
      result: started.result,
      dispose: started.dispose,
    };
  }
}

function normalizeLabel(value: string): string {
  const label = value.trim();
  if (label === "") throw new Error("agentport/label-invalid: child label must not be empty");
  if (label.length > 200)
    throw new Error("agentport/label-invalid: child label exceeds 200 characters");
  return label;
}
