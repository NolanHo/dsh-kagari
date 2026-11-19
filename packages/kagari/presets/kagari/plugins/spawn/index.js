/**
 * `kagari-spawn` — the scheduler's spawn and interrupt operations.
 *
 * Spawn uses the native spawn provider with `delivery: 'parent'`: the child
 * runs as a managed activation, and the manager pushes one settlement notice
 * to the parent when the child reaches a final state. The same policy makes
 * the manager inject the parent session id and the `send_message` return
 * guidance into the child's prompt. `subagent_read` remains the explicit
 * harvest when the caller needs the child's verbatim closing text or must
 * block; external AgentPort children appear in the native catalog with their
 * catalog terminal fact and label.
 *
 * A caller selects a role or a model alias; it never selects a backend. The
 * alias/role configuration resolves the backend, the product model id, and the
 * reasoning effort, and every spawn result reports that resolved tuple so a
 * misreported model is auditable after the fact.
 *
 * Interrupt cancels the child's active turn with `keepInbox: true`, so queued
 * messages survive for a later turn.
 *
 * A configured role supplies prompt text and spawn defaults. The role prompt
 * renders into the user prompt, or into the child's system prompt when the
 * spawn provider advertises `systemPrompt` / `appendSystemPrompt`. A native
 * provider that does not advertise the requested slot (including the fork
 * provider, which has no start-time channel at all) gets the role prompt
 * joined into the user message instead of a failed dispatch.
 */

import { readFile } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import { briefAudit, setBrief } from "../lib/brief.js";
import { setWaitByDefault } from "../lib/delegation.js";
import { appendChildName } from "../lib/name.js";
import { sharedWatches } from "../lib/watch.js";
import {
  INTERNAL_BACKEND,
  externalModelOptions,
  internalModelOptions,
  loadModelCatalog,
  resolveModel,
} from "./models.js";
import { describeRoles, loadRoles, renderRolePrompt } from "./roles.js";
import { directChildren, startActivation } from "../lib/subagents.js";
import { isReviewChild } from "../lib/review-children.js";
import {
  dispatch as dispatchOrder,
  orderTemplate,
  renderCard,
  transition,
  validateOrderInput,
} from "../orders/lib/order.js";
import { createOrderStore } from "../orders/lib/store.js";

export const name = "kagari-spawn";

export const inject = ["tools", "subagents", "agents", "sessionTitle"];

const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_PROVIDER_PREFERENCE = Object.freeze(["agentport", "native"]);
const PROVIDER_FAMILIES = Object.freeze(["agentport", "native"]);
const MAX_IMAGES = 8;
const IMAGE_TYPES = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
});

/**
 * Validate the provider-family allowlist. The alias backend pins the family,
 * so this list only gates the native family: `agentport` keeps an
 * external-only deployment valid, while an explicit `agentport:<adapter>`
 * alias is never overridden by the list. `allowNative` is the hard mask.
 * @param {unknown} raw - the configured `providerPreference`.
 * @returns {ReadonlyArray<'agentport' | 'native'>}
 */
function loadProviderPreference(raw) {
  if (raw === undefined) return DEFAULT_PROVIDER_PREFERENCE;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('kagari-spawn: "providerPreference" must be a non-empty array');
  }
  const preference = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error('kagari-spawn: "providerPreference" entries must be non-empty strings');
    }
    const family = value.trim();
    if (!PROVIDER_FAMILIES.includes(family)) {
      throw new Error(
        `kagari-spawn: "providerPreference" entry "${family}" must be "agentport" or "native"`,
      );
    }
    if (preference.includes(family)) {
      throw new Error(`kagari-spawn: duplicate "providerPreference" entry "${family}"`);
    }
    preference.push(family);
  }
  return Object.freeze(preference);
}

/**
 * Validate the native-provider mask.
 * @param {unknown} raw - the configured `allowNative`.
 * @returns {boolean}
 */
function loadAllowNative(raw) {
  if (raw === undefined) return true;
  if (typeof raw !== "boolean") throw new Error('kagari-spawn: "allowNative" must be a boolean');
  return raw;
}

/**
 * Validate a caller allowlist argument. A missing argument stays missing; an
 * explicitly empty one is rejected because it would select zero tools, zero
 * skills, or zero images rather than inherit the configured default.
 * @param {string} field - argument name for diagnostics.
 * @param {unknown} raw - the caller value.
 * @returns {ReadonlyArray<string> | undefined}
 */
function optionalStringList(field, raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`subagent: "${field}" must be a non-empty array when provided`);
  }
  const values = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`subagent: "${field}" entries must be non-empty strings`);
    }
    values.push(value.trim());
  }
  return values;
}

/**
 * Registered provider names for diagnostics.
 * @param {object} ctx - plugin context.
 * @returns {string}
 */
function availableProviders(ctx) {
  const names = typeof ctx.subagents.list === "function" ? ctx.subagents.list() : [];
  return names.length === 0 ? "(none registered)" : names.join(", ");
}

/**
 * Resolve the registered provider for one dispatch.
 *
 * The alias backend pins the family: an external alias names its AgentPort
 * adapter, and an internal alias runs on the host native provider. Explicit
 * external backends are never overridden by `providerPreference`; the list is
 * the native-family gate, and `allowNative: false` removes that family
 * outright.
 * @param {object} ctx - plugin context.
 * @param {object} dispatch - result of `resolveDispatch`.
 * @param {'spawn' | 'fork' | undefined} requestedMode - caller mode.
 * @param {{providerPreference: ReadonlyArray<string>, allowNative: boolean}} policy - provider policy.
 * @returns {{providerName: string, provider: object | undefined, mode?: 'spawn' | 'fork'}}
 */
function resolveProvider(ctx, dispatch, requestedMode, policy) {
  const providerFor = (name) =>
    typeof ctx.subagents.getProvider === "function" ? ctx.subagents.getProvider(name) : undefined;
  if (dispatch.external) {
    if (requestedMode !== undefined) {
      throw new Error(
        `subagent: "mode" is native-only; backend "${dispatch.backend}" runs an external AgentPort child`,
      );
    }
    const providerName = `agentport:${dispatch.entry.adapter}`;
    const provider = providerFor(providerName);
    if (provider === undefined) {
      throw new Error(
        `subagent: backend "${dispatch.backend}" targets "${providerName}", but that provider is not registered ` +
          `(registered: ${availableProviders(ctx)})`,
      );
    }
    return { providerName, provider };
  }
  const mode = requestedMode ?? "spawn";
  if (!policy.providerPreference.includes("native")) {
    throw new Error(
      "subagent: this deployment excludes the native provider family; configure an external model alias " +
        'or add "native" to providerPreference',
    );
  }
  if (!policy.allowNative) {
    throw new Error(
      mode === "fork"
        ? 'subagent: mode "fork" requires the native fork provider, but allowNative is false'
        : "subagent: the native spawn provider is disabled by allowNative: false; use an external model alias",
    );
  }
  const providerName = mode === "fork" ? "fork" : "spawn";
  const provider = providerFor(providerName);
  if (provider === undefined) {
    throw new Error(
      `subagent: internal backend requires the "${providerName}" provider, but it is not registered ` +
        `(registered: ${availableProviders(ctx)})`,
    );
  }
  return { providerName, provider, mode };
}

/**
 * Build prompt content blocks for external image inputs.
 *
 * Images reach an external child as ordinary prompt content, which is the
 * adapter-neutral path every product adapter already converts; there is no
 * per-call image channel in the AgentPort runtime envelope.
 * @param {object} ctx - plugin context.
 * @param {ReadonlyArray<string>} paths - absolute image paths.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<ReadonlyArray<object>>} image content blocks.
 */
async function imageBlocks(ctx, paths, signal) {
  if (paths.length > MAX_IMAGES) {
    throw new Error(`subagent: at most ${MAX_IMAGES} images are supported`);
  }
  const attachments = typeof ctx.get === "function" ? ctx.get("attachments") : ctx.attachments;
  const canSaveBatch = typeof attachments?.saveImages === "function";
  if (attachments === undefined || (!canSaveBatch && typeof attachments.saveImage !== "function")) {
    throw new Error('subagent: "images" requires the host attachment service');
  }
  const inputs = [];
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error(`subagent: image path "${path}" is not absolute`);
    const mediaType = IMAGE_TYPES[extname(path).toLowerCase()];
    if (mediaType === undefined) {
      throw new Error(`subagent: unsupported image type "${path}"`);
    }
    signal?.throwIfAborted();
    const data = await readFile(path).catch((error) => {
      throw new Error(
        `subagent: cannot read image "${path}": ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    signal?.throwIfAborted();
    inputs.push({ data, mediaType, name: basename(path) });
  }
  // The batch entry enforces the deployment's count and byte limits; the
  // per-image fallback keeps older hosts working.
  const refs = canSaveBatch
    ? await attachments.saveImages(inputs)
    : await Promise.all(inputs.map((input) => attachments.saveImage(input)));
  return refs.map((attachment) => ({ type: "image", attachment }));
}

/**
 * Build AgentPort's per-call options for an external dispatch.
 *
 * AgentPort reads `agentOptions.agentport`; the prompt channels, adapter model,
 * reasoning effort, and per-call skill list ride there. The provider's
 * adapter/harness validates every field before the external process starts.
 * The top-level `agentOptions.reasoningEffort` is native-only, so effort must
 * travel inside the AgentPort envelope.
 */
function externalAgentOptions(entry, reasoningEffort, rendered, label) {
  const agentport = {
    ...(rendered.appendSystemPrompt === undefined
      ? {}
      : { appendSystemPrompt: rendered.appendSystemPrompt }),
    ...(entry.harness === undefined ? {} : { harness: entry.harness }),
    ...(label === undefined ? {} : { label }),
    ...externalModelOptions(entry, reasoningEffort),
  };
  return Object.keys(agentport).length === 0 ? undefined : { agentport };
}

/**
 * Resolve one spawn request into the backend and the alias entry it dispatches
 * through.
 *
 * A role pins its backend at load time. A caller alias must resolve to that
 * same backend; with no role, the alias itself decides the provider, and an
 * internal alias without an explicit model falls back to `defaultModel`.
 * @returns {{entry?: Readonly<object>, backend: string, external: boolean, reasoningEffort?: string}}
 */
function resolveDispatch(catalog, role, requestedAlias, defaultModel) {
  const callerEntry =
    requestedAlias === undefined ? undefined : resolveModel(catalog, requestedAlias);
  if (role !== undefined && callerEntry !== undefined && callerEntry.backend !== role.backend) {
    throw new Error(
      `subagent: model alias "${callerEntry.alias}" resolves to backend "${callerEntry.backend}", ` +
        `but role "${role.id}" is "${role.backend}"`,
    );
  }
  if (
    role?.allowedModels !== undefined &&
    callerEntry !== undefined &&
    !role.allowedModels.includes(callerEntry.alias)
  ) {
    throw new Error(
      `subagent: model alias "${callerEntry.alias}" is not allowed for role "${role.id}" ` +
        `(allowed: ${role.allowedModels.join(", ")})`,
    );
  }
  const entry =
    callerEntry ??
    role?.modelEntry ??
    (role === undefined && defaultModel !== undefined
      ? resolveModel(catalog, defaultModel)
      : undefined);
  const backend = role === undefined ? (entry?.backend ?? INTERNAL_BACKEND) : role.backend;
  const reasoningEffort =
    callerEntry !== undefined
      ? callerEntry.reasoningEffort
      : role !== undefined
        ? role.reasoningEffort
        : entry?.reasoningEffort;
  return {
    ...(entry === undefined ? {} : { entry }),
    backend,
    external: backend !== INTERNAL_BACKEND,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
}

/**
 * Resolve the Team task a spawn should bind before any child exists.
 * @param {object} ctx
 * @param {unknown} parent
 * @param {string} taskId
 * @returns {{ teams: any, task: any }}
 */
function prepareTeamTask(ctx, parent, taskId) {
  const teams = typeof ctx.get === "function" ? ctx.get("agentTeams") : undefined;
  if (teams === undefined) {
    throw new Error('subagent: "task_id" requires Agent Teams in this profile');
  }
  if (typeof teams.isEnabled !== "function" || teams.isEnabled(parent) !== true) {
    throw new Error('subagent: "task_id" requires Agent Teams enabled for this root session');
  }
  const root =
    typeof ctx.subagents?.rootOf === "function" ? ctx.subagents.rootOf(parent) : undefined;
  if (root !== parent) {
    throw new Error('subagent: "task_id" can only be bound by the Team Lead');
  }
  const task = teams.getTask(parent, taskId);
  if (task.ownerId !== undefined) {
    throw new Error(`subagent: Team task "${taskId}" is already owned`);
  }
  if (task.status !== "pending" || task.ready !== true) {
    throw new Error(`subagent: Team task "${taskId}" is not ready (status ${task.status})`);
  }
  return { teams, task };
}

/**
 * The commit a dispatch starts from, so delivery can diff against it.
 * @param {string | undefined} cwd
 * @returns {string | undefined}
 */
function baselineCommit(cwd) {
  if (typeof cwd !== "string" || cwd === "") return undefined;
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  const catalog = loadModelCatalog(config.models);
  if (
    config.maxDepth !== undefined &&
    (!Number.isSafeInteger(config.maxDepth) || config.maxDepth < 0)
  ) {
    throw new Error('kagari-spawn: "maxDepth" must be a non-negative safe integer');
  }
  const maxDepth =
    Number.isSafeInteger(config.maxDepth) && config.maxDepth >= 0
      ? config.maxDepth
      : DEFAULT_MAX_DEPTH;
  const defaultModel =
    typeof config.defaultModel === "string" && config.defaultModel.trim() !== ""
      ? config.defaultModel.trim()
      : undefined;
  if (defaultModel !== undefined) {
    const entry = catalog.get(defaultModel);
    if (entry === undefined) {
      throw new Error(`kagari-spawn: defaultModel "${defaultModel}" is not in the models table`);
    }
    if (entry.external) {
      throw new Error(
        `kagari-spawn: defaultModel "${defaultModel}" is external; defaultModel applies only to internal roles`,
      );
    }
  }
  const roles = loadRoles(config.roles, {
    root: config.rolesRoot,
    models: catalog,
    ...(defaultModel === undefined ? {} : { defaultModel }),
  });
  const providerPreference = loadProviderPreference(config.providerPreference);
  const allowNative = loadAllowNative(config.allowNative);
  if (
    !providerPreference.includes("agentport") &&
    (!providerPreference.includes("native") || !allowNative)
  ) {
    throw new Error(
      'kagari-spawn: no delegation provider is enabled; providerPreference must include "agentport", ' +
        'or "native" with allowNative: true',
    );
  }
  const providerPolicy = { providerPreference, allowNative };
  const delegation = config.delegation ?? {};
  if (delegation === null || typeof delegation !== "object" || Array.isArray(delegation)) {
    throw new Error('kagari-spawn: "delegation" must be an object');
  }
  if (delegation.waitByDefault !== undefined) setWaitByDefault(delegation.waitByDefault);
  const orders = config.orders ?? {};
  if (orders === null || typeof orders !== "object" || Array.isArray(orders)) {
    throw new Error('kagari-spawn: "orders" must be an object');
  }
  const ordersRequired = orders.required !== false;
  const ordersBase =
    typeof orders.base === "string" && orders.base.trim() !== "" ? orders.base.trim() : undefined;

  ctx.tools.register({
    name: "subagent",
    description:
      "Create a child session and deliver its first message. The child runs as a managed activation; one settlement notice reaches you when it reaches a final state (completed, errored, aborted, evicted, or held-expired), with its closing text. Use subagent_read when you need the child's verbatim terminal fact or must block; external AgentPort children appear in the native catalog with their label and terminal fact. " +
      "Select a role (the normal selection) or a model alias override; both resolve the backend, product model, and reasoning effort from configuration, and the result reports that backend and model tuple. The backend decides the provider: an internal alias uses the host native provider (spawn, or fork when mode is fork), and an external alias uses its registered AgentPort adapter. " +
      "External children accept `tools`, `skills`, and `images`; internal children accept `skills` and `mode`, reject `tools`/`images`, and never silently ignore them. " +
      "When Agent Teams is enabled, pass `task_id` to bind a ready, unowned Team task to the new child; only the Team Lead may bind, and the task is reassigned to the child before spawn returns. Task completion is still explicit: use team_task_update after collecting the child's result. " +
      "For a complex or high-stakes change, dispatch two independent reviews in parallel with both models — reviewer + consult, or reviewer twice with different `model` — collect both with subagent_read, and merge their blocking/should-fix findings as a union under the strictest verdict. " +
      describeRoles(roles),
    parameters: {
      type: "object",
      properties: {
        order: {
          type: "object",
          description:
            "Inline work order for this dispatch: goal, acceptance (each with an executable verify), writeSet, risk. Created, dispatched, and recorded in one call.",
          properties: {
            goal: { type: "string", description: "One sentence with the done criterion." },
            acceptance: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  claim: { type: "string" },
                  verify: {
                    type: "object",
                    properties: {
                      kind: { type: "string", enum: ["command", "grep", "diff", "repro"] },
                      spec: { type: "string" },
                    },
                  },
                },
              },
            },
            writeSet: {
              type: "array",
              items: { type: "string" },
              description: "Allowed path prefixes; [] means read-only work.",
            },
            risk: { type: "string", enum: ["low", "normal", "high"] },
            taskId: { type: "string", description: "Optional Team task this order advances." },
            reviews: {
              type: "string",
              description: "When this order reviews another order, that order's id.",
            },
          },
        },
        order_id: {
          type: "string",
          description:
            "Existing open work order in this session; the child is dispatched against it.",
        },
        prompt: {
          type: "string",
          description:
            "First user message for the child. Optional when an order supplies the goal.",
        },
        role: {
          type: "string",
          description:
            "Configured role id. A role is the normal selection: it supplies the role prompt, channel, and spawn defaults, and pins the backend/model/effort. The tool description lists every role with its backend, model, and effort.",
        },
        description: { type: "string", description: "Short display label for the child." },
        name: {
          type: "string",
          description:
            "Durable independent name; internal children store it in the title log, external AgentPort children use it as the label.",
        },
        preset: {
          type: "string",
          description:
            "Preset id for an internal child composition; omission joins the parent preset. External roles reject it.",
        },
        model: {
          type: "string",
          description:
            "Configured model alias override. It must resolve to the same backend as the role and, when the role declares allowedModels, be one of its listed aliases; with no role, an external alias routes to its AgentPort provider. There is no backend parameter: configuration owns the backend.",
        },
        cwd: { type: "string", description: "Absolute working directory for the child." },
        task: {
          type: "object",
          description:
            "Create a Team task for this dispatch in the same call: subject, description, optional writeScopes and blockedBy. Requires Agent Teams; mutually exclusive with task_id.",
          properties: {
            subject: { type: "string" },
            description: { type: "string" },
            writeScopes: { type: "array", items: { type: "string" } },
            blockedBy: { type: "array", items: { type: "string" } },
          },
        },
        task_id: {
          type: "string",
          description:
            "Optional Team task id. Requires Agent Teams enabled for the root session; the task must be ready and unowned, and only the Team Lead can bind it.",
        },
        mode: {
          type: "string",
          enum: ["spawn", "fork"],
          description:
            "Native execution mode: spawn starts a fresh child (default), fork seeds it with the parent completed-turn prefix. External AgentPort children reject it.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description:
            "Per-call skill allowlist for a native child (skillFilter.allow); overrides the role skillFilter. An external child rejects it: it runs its own CLI, so name the skill in the prompt to load it.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description:
            "Absolute image paths for an external AgentPort child. Native children reject them. Images travel as prompt content.",
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["childId"],
        properties: {
          childId: { type: "string" },
          external: { type: "boolean" },
          name: { type: "string" },
          messageId: { type: "string" },
          taskId: { type: "string" },
          taskRevision: { type: "integer" },
          taskStatus: { type: "string" },
          orderId: { type: "string" },
          orderState: { type: "string" },
          orderRevision: { type: "integer" },
          backend: { type: "string" },
          model: { type: "string" },
          reasoningEffort: { type: "string" },
          briefComplete: {
            type: "object",
            additionalProperties: false,
            properties: {
              goal: { type: "boolean" },
              acceptance: { type: "boolean" },
              constraints: { type: "boolean" },
              scope: { type: "boolean" },
              interaction: { type: "boolean" },
            },
          },
        },
      },
      presentationMeta(args, value) {
        return {
          childId: value.childId,
          ...(value.name === undefined ? {} : { name: value.name }),
          ...(value.backend === undefined ? {} : { backend: value.backend }),
          ...(typeof args?.role === "string" ? { role: args.role } : {}),
          ...(value.model === undefined ? {} : { model: value.model }),
          ...(value.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: value.reasoningEffort }),
          ...(typeof args?.description === "string" ? { label: args.description } : {}),
        };
      },
      render: (_args, value) => {
        const facts = [
          value.backend === undefined ? undefined : `backend ${value.backend}`,
          value.model === undefined ? undefined : `model ${value.model}`,
          value.reasoningEffort === undefined ? undefined : `effort ${value.reasoningEffort}`,
        ].filter((fact) => fact !== undefined);
        return [
          {
            type: "text",
            text:
              `spawned ${value.childId} (${facts.join(", ")})` +
              (value.taskId === undefined ? "" : `, Team task ${value.taskId}`) +
              "; a settlement notice will arrive, or collect with subagent_read",
          },
        ];
      },
    },
    presentCall(args) {
      const name =
        typeof args?.name === "string" && args.name.trim() !== ""
          ? args.name.trim()
          : typeof args?.role === "string"
            ? args.role
            : undefined;
      const prompt =
        typeof args?.prompt === "string" && args.prompt !== ""
          ? [
              {
                type: "text",
                text: args.prompt.length > 600 ? `${args.prompt.slice(0, 600)}…` : args.prompt,
              },
            ]
          : undefined;
      return {
        card: "generic",
        title: name === undefined ? "Spawn subagent" : `Spawn ${name}`,
        ...(prompt === undefined ? {} : { content: prompt }),
      };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const meta = result.meta ?? {};
      const childId = typeof meta.childId === "string" ? meta.childId : "unknown";
      const lines = [`child: ${childId}`];
      if (typeof meta.name === "string") lines.push(`name: ${meta.name}`);
      if (typeof meta.label === "string") lines.push(`label: ${meta.label}`);
      if (typeof meta.role === "string") lines.push(`role: ${meta.role}`);
      if (typeof meta.backend === "string") lines.push(`backend: ${meta.backend}`);
      if (typeof meta.model === "string") lines.push(`model: ${meta.model}`);
      if (typeof meta.reasoningEffort === "string") lines.push(`effort: ${meta.reasoningEffort}`);
      return {
        card: "generic",
        title: typeof meta.name === "string" ? `Spawned ${meta.name}` : `Spawned ${childId}`,
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("subagent requires a calling agent");
      if (isReviewChild(parent.id)) {
        throw new Error("subagent: the goal reviewer is read-only and cannot spawn children");
      }
      const orderStore = createOrderStore({
        sessionId: parent.id,
        ...(ordersBase === undefined ? {} : { base: ordersBase }),
      });
      const requestedOrderId =
        typeof args.order_id === "string" && args.order_id.trim() !== ""
          ? args.order_id.trim()
          : undefined;
      if (args.order_id !== undefined && requestedOrderId === undefined) {
        throw new Error('subagent: "order_id" must be a non-empty string when provided');
      }
      if (args.order !== undefined && requestedOrderId !== undefined) {
        throw new Error('subagent: give "order" or "order_id", not both');
      }
      if (args.order !== undefined) {
        const check = validateOrderInput(args.order);
        if (!check.ok) throw new Error(`subagent: invalid order — ${check.errors.join("; ")}`);
      }
      let existingOrder;
      if (requestedOrderId !== undefined) {
        existingOrder = await orderStore.get(requestedOrderId);
        if (existingOrder === undefined) {
          throw new Error(`subagent: order "${requestedOrderId}" not found in this session`);
        }
        if (existingOrder.state !== "open") {
          throw new Error(
            `subagent: order "${requestedOrderId}" is ${existingOrder.state}; only an open order can be dispatched`,
          );
        }
      }
      const orderInput = args.order ?? existingOrder;
      if (orderInput === undefined && ordersRequired) throw new Error(orderTemplate());
      const promptText =
        typeof args.prompt === "string" && args.prompt.trim() !== ""
          ? args.prompt
          : orderInput?.goal;
      if (typeof promptText !== "string" || promptText.trim() === "") {
        throw new Error("subagent requires a non-empty prompt or an order with a goal");
      }
      const taskId =
        typeof args.task_id === "string" && args.task_id.trim() !== ""
          ? args.task_id.trim()
          : undefined;
      if (args.task_id !== undefined && taskId === undefined) {
        throw new Error('subagent: "task_id" must be a non-empty string when provided');
      }
      let createdTaskRecord;
      let teamTask = taskId === undefined ? undefined : prepareTeamTask(ctx, parent, taskId);
      if (args.task !== undefined) {
        if (taskId !== undefined) throw new Error('subagent: give "task" or "task_id", not both');
        if (typeof args.task.subject !== "string" || args.task.subject.trim() === "") {
          throw new Error('subagent: "task.subject" must be a non-empty string');
        }
        const teams = typeof ctx.get === "function" ? ctx.get("agentTeams") : ctx.agentTeams;
        if (teams === undefined || teams === null) {
          throw new Error('subagent: "task" requires Agent Teams in this profile');
        }
        const created = await teams.createTask(parent, {
          subject: args.task.subject,
          description: typeof args.task.description === "string" ? args.task.description : "",
          ...(Array.isArray(args.task.writeScopes) ? { writeScopes: args.task.writeScopes } : {}),
          ...(Array.isArray(args.task.blockedBy) ? { blockedBy: args.task.blockedBy } : {}),
        });
        teamTask = { teams, task: created };
        createdTaskRecord = { teams, task: created };
      }
      const boundTaskId = teamTask?.task?.id;
      // A dispatch that created its own task and order must leave neither behind
      // when the child cannot start: the spec's atomicity clause.
      let createdOrderId;
      const rollbackDispatch = async () => {
        if (createdTaskRecord !== undefined) {
          try {
            await createdTaskRecord.teams.updateTask(parent, {
              taskId: createdTaskRecord.task.id,
              expectedRevision: createdTaskRecord.task.revision,
              action: "delete",
            });
          } catch (error) {
            ctx.logger?.warn?.("kagari-spawn: task rollback failed", error);
          }
        }
        if (createdOrderId !== undefined) {
          try {
            await orderStore.transition(createdOrderId, "aborted");
          } catch (error) {
            ctx.logger?.warn?.("kagari-spawn: order rollback failed", error);
          }
        }
      };
      const role = args.role === undefined ? undefined : roles.get(args.role);
      if (args.role !== undefined && role === undefined) {
        const available = [...roles.keys()].join(", ");
        throw new Error(
          `subagent: unknown role "${args.role}" (configured: ${available === "" ? "(none)" : available})`,
        );
      }
      const childName =
        typeof args.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
      const requestedAlias =
        typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : undefined;
      const dispatch = resolveDispatch(catalog, role, requestedAlias, defaultModel);
      const external = dispatch.external;
      if (args.mode !== undefined && args.mode !== "spawn" && args.mode !== "fork") {
        throw new Error('subagent: "mode" must be "spawn" or "fork"');
      }
      const skills = optionalStringList("skills", args.skills);
      const images = optionalStringList("images", args.images);
      if (external && role !== undefined && role.channel === "system") {
        throw new Error(
          `subagent: role "${role.id}" renders into the child system prompt, which an external child cannot replace; ` +
            'give the role channel "appendSystem" or "user".',
        );
      }
      if (external && skills !== undefined) {
        throw new Error(
          'subagent: "skills" applies to native children only; an external child runs its own CLI, ' +
            "so name the skill in the prompt instead.",
        );
      }
      if (!external && images !== undefined) {
        throw new Error(
          'subagent: "images" is external-only; the native provider does not accept image inputs',
        );
      }
      if (external && args.preset !== undefined) {
        const owner = role === undefined ? "an external model alias" : `role "${role.id}"`;
        throw new Error(`subagent: ${owner} is external; "preset" is not supported`);
      }
      const externalEntry = external ? dispatch.entry : undefined;
      if (external && externalEntry === undefined) {
        // Load-time validation guarantees an external backend always has an alias;
        // falling back to the native provider here would silently misroute the child.
        throw new Error(`subagent: external backend "${dispatch.backend}" resolved no model alias`);
      }
      const resolved = resolveProvider(ctx, dispatch, args.mode, providerPolicy);
      const providerName = resolved.providerName;
      const provider = resolved.provider;
      // A native provider without the requested start-time channel gets the
      // role prompt joined into the user message instead of a failed spawn.
      // The fork provider never has either channel (it inherits the parent's
      // system prompt and seeds only history), so it always takes this path.
      const roleCapability =
        role?.channel === "system"
          ? "systemPrompt"
          : role?.channel === "appendSystem"
            ? "appendSystemPrompt"
            : undefined;
      const nativeRoleFallback =
        !external &&
        role !== undefined &&
        role.channel !== "user" &&
        (resolved.mode === "fork" || (provider?.capabilities ?? {})[roleCapability] !== true);
      const rendered =
        role === undefined
          ? { prompt: promptText }
          : nativeRoleFallback
            ? { prompt: `${role.prompt}\n\n${promptText}` }
            : renderRolePrompt(
                role,
                promptText,
                // The AgentPort provider carries both channels through agentOptions.agentport;
                // its adapter/harness validates support before the external process starts.
                external
                  ? { systemPrompt: true, appendSystemPrompt: true }
                  : (provider?.capabilities ?? {}),
              );
      const requestedLabel =
        args.description ?? role?.description ?? role?.name ?? childName ?? role?.id;
      const label =
        external && childName !== undefined
          ? childName
          : typeof requestedLabel === "string" && requestedLabel.trim() !== ""
            ? requestedLabel.trim()
            : "kagari child";
      const selectedPreset = external ? undefined : (args.preset ?? role?.preset);
      const selectedCwd = args.cwd ?? role?.cwd;
      // A role may tighten the deployment depth cap, never raise it.
      const selectedMaxDepth =
        role?.maxDepth === undefined ? maxDepth : Math.min(role.maxDepth, maxDepth);
      const skillFilter = skills === undefined ? role?.skillFilter : { allow: [...skills] };
      const agentOptions =
        externalEntry !== undefined
          ? externalAgentOptions(externalEntry, dispatch.reasoningEffort, rendered, childName)
          : dispatch.entry === undefined
            ? undefined
            : internalModelOptions(dispatch.entry, dispatch.reasoningEffort);
      let order;
      let started;
      try {
        order =
          orderInput === undefined
            ? undefined
            : existingOrder !== undefined
              ? existingOrder
              : await orderStore.create(
                  {
                    ...orderInput,
                    ...(orderInput.taskId === undefined && boundTaskId !== undefined
                      ? { taskId: boundTaskId }
                      : {}),
                  },
                  {
                    base: baselineCommit(selectedCwd),
                    cwd: selectedCwd,
                    parent: parent.id,
                    ...(typeof args.role === "string" ? { role: args.role } : {}),
                    ...(dispatch.entry === undefined ? {} : { model: dispatch.entry.model }),
                  },
                );
        if (existingOrder === undefined && order !== undefined) createdOrderId = order.id;
        if (
          existingOrder !== undefined &&
          boundTaskId !== undefined &&
          existingOrder.taskId === undefined &&
          order !== undefined
        ) {
          await orderStore.update(order.id, (current) => ({ ...current, taskId: boundTaskId }));
          order.taskId = boundTaskId;
        }
        const card =
          order === undefined
            ? undefined
            : renderCard(order, {
                ...(typeof args.role === "string" ? { role: args.role } : {}),
                ...(dispatch.entry === undefined ? {} : { model: dispatch.entry.model }),
                ...(selectedCwd === undefined ? {} : { cwd: selectedCwd }),
                file: `${orderStore.dir}/${order.id}.json`,
              });
        const prompt = [
          ...(card === undefined ? [] : [{ type: "text", text: card }]),
          { type: "text", text: rendered.prompt },
        ];
        if (external && images !== undefined) {
          prompt.push(...(await imageBlocks(ctx, images, exec.signal)));
        }
        const request = {
          prompt,
          parent,
          ...(selectedPreset === undefined ? {} : { agentPreset: selectedPreset }),
          ...(agentOptions === undefined ? {} : { agentOptions }),
          ...(selectedCwd === undefined ? {} : { cwd: selectedCwd }),
          ...(external || rendered.systemPrompt === undefined
            ? {}
            : { systemPrompt: rendered.systemPrompt }),
          ...(external || rendered.appendSystemPrompt === undefined
            ? {}
            : { appendSystemPrompt: rendered.appendSystemPrompt }),
          ...(external || skillFilter === undefined ? {} : { skillFilter }),
          ...(external ? {} : { maxDepth: selectedMaxDepth }),
        };
        started = await startActivation(ctx, {
          provider: providerName,
          label,
          request,
          signal: exec.signal,
          delivery: "parent",
        });
      } catch (error) {
        await rollbackDispatch();
        throw error;
      }
      // The manager owns settlement notification through parent delivery; the
      // activation result must not surface as an unhandled rejection. A host that
      // reports settlement only through the watch ledger returns no result promise.
      started.result?.then(
        () => {},
        () => {},
      );
      // Heartbeat and the wake tick observe the child through its own session
      // log. A continuable child's later turns publish no per-turn lifecycle
      // edge, and an AgentPort child emits none at all, so this registration is
      // the durable statement that the child is open (dsh-kagari#4).
      try {
        sharedWatches().open({
          parentId: parent.id,
          childId: started.childId,
          startedAt: Date.now(),
          provider: providerName,
        });
      } catch (error) {
        ctx.logger?.warn?.("kagari-spawn: child watch not persisted", error);
      }
      const audit = briefAudit(promptText);
      setBrief(started.childId, audit);
      const persistedName =
        childName === undefined || external
          ? undefined
          : appendChildName(ctx, ctx.agents.get(started.childId), childName);
      const reportedName = external ? childName : persistedName;
      // The order moves to `working` only after the child exists: a failed
      // dispatch leaves it `open` so the caller can fix the brief and retry.
      let dispatchedOrder;
      if (order !== undefined) {
        try {
          dispatchedOrder = await orderStore.update(order.id, (current) =>
            dispatchOrder(transition(current, "working"), started.childId),
          );
        } catch (error) {
          ctx.logger?.warn?.("kagari-spawn: order transition failed after dispatch", error);
        }
      }
      let assignedTask;
      if (teamTask !== undefined) {
        try {
          assignedTask = await teamTask.teams.updateTask(parent, {
            taskId: teamTask.task.id,
            expectedRevision: teamTask.task.revision,
            action: "reassign",
            owner: started.childId,
          });
        } catch (error) {
          throw new Error(
            `subagent: child ${started.childId} started but Team task "${taskId}" assignment failed: ` +
              (error instanceof Error ? error.message : String(error)),
            { cause: error },
          );
        }
      }
      return {
        childId: started.childId,
        external,
        ...(assignedTask === undefined
          ? {}
          : {
              taskId: assignedTask.id,
              taskRevision: assignedTask.revision,
              taskStatus: assignedTask.status,
            }),
        ...(reportedName === undefined ? {} : { name: reportedName }),
        ...(dispatchedOrder === undefined
          ? {}
          : {
              orderId: dispatchedOrder.id,
              orderState: dispatchedOrder.state,
              orderRevision: dispatchedOrder.revision,
            }),
        ...(started.messageId === undefined ? {} : { messageId: started.messageId }),
        backend: dispatch.backend,
        ...(dispatch.entry === undefined ? {} : { model: dispatch.entry.model }),
        ...(dispatch.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: dispatch.reasoningEffort }),
        briefComplete: audit,
      };
    },
  });

  ctx.tools.register({
    name: "interrupt_agent",
    description:
      "Interrupt a direct child's active turn. Queued messages survive (keepInbox); the session remains usable for a corrective message.",
    parameters: {
      type: "object",
      properties: {
        subagent_id: { type: "string", description: "Direct child session id." },
      },
      required: ["subagent_id"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["interrupted", "childId"],
        properties: {
          interrupted: { type: "boolean" },
          childId: { type: "string" },
        },
      },
      render: (_args, value) => [
        {
          type: "text",
          text: value.interrupted
            ? `interrupted ${value.childId}`
            : `cannot interrupt ${value.childId}`,
        },
      ],
      presentationMeta: (_args, value) => ({
        interrupted: value.interrupted,
        childId: value.childId,
      }),
    },
    presentCall(args) {
      const childId = typeof args?.subagent_id === "string" ? args.subagent_id : "child";
      return { card: "generic", title: `Interrupt ${childId}` };
    },
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const interrupted = result.meta?.interrupted === true;
      return {
        card: "generic",
        title: interrupted ? "Child interrupted" : "Child not interrupted",
        content: result.content,
      };
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (parent === undefined) throw new Error("interrupt_agent requires a calling agent");
      const children = await directChildren(ctx, parent.id, exec.signal);
      if (!children.some((child) => child.id === args.subagent_id)) {
        throw new Error(
          `interrupt_agent: "${args.subagent_id}" is not a direct child of this agent`,
        );
      }
      const child = ctx.agents.get(args.subagent_id);
      if (child === undefined || child.status !== "running") {
        return { interrupted: false, childId: args.subagent_id };
      }
      try {
        child.cancel({ kind: "user" }, { keepInbox: true });
      } catch {
        // The child may stop between the status check and the cancel; that is
        // not an interrupted turn.
        return { interrupted: false, childId: args.subagent_id };
      }
      return { interrupted: child.status !== "idle", childId: args.subagent_id };
    },
  });
}
