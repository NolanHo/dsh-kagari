/**
 * Local scratch file materialization, path resolution, and script reading for `kagari-bash`.
 * @module plugins/bash/scratch
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { KagariContext, ToolExecLike } from "../../types/dsh.ts";
import type { ScriptLanguage } from "./interpreters.ts";
import { fingerprint, recordScratch, settleScratch } from "./scratch-ledger.ts";

/** Maximum script file upload size (16 MiB, matching shellout). */
export const MAX_SCRIPT_BYTES = 16 * 1024 * 1024;

export interface LocalScriptResult {
  readonly path: string;
  readonly text: string;
}

export interface MaterializedScratch {
  readonly path: string;
  readonly settle: () => void;
}

export interface FsServiceLike {
  resolve?(
    path: string,
    options?: { readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<unknown>;
  readBytes?(target: unknown, signal?: AbortSignal, maxBytes?: number): Promise<Uint8Array>;
  writeText?(
    target: unknown,
    content: string,
    encoding: undefined,
    signal: AbortSignal | undefined,
    sandboxPolicy: unknown,
  ): Promise<void>;
  processPath(target: unknown): string;
}

interface SandboxPolicyServiceLike {
  resolve?(options: { readonly session?: unknown }): unknown;
}

/** Root for durable local scratch scripts: never inside a working directory. */
export function scratchRoot(): string {
  const home =
    typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME !== ""
      ? process.env.DSH_HOME
      : join(homedir(), ".dsh");
  return join(home, "scratch");
}

/** Sanitize a session or call id for use as a filename segment. */
export function safeSegment(value: unknown): string {
  return String(value).replaceAll(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Resolve `workdir` against the session workspace.
 *
 * 中文：与宿主一致——相对路径按会话工作目录解析，省略则继承会话工作目录。
 */
export function resolveWorkdir(
  workdir: unknown,
  sessionCwd: string | undefined,
): string | undefined {
  if (typeof workdir !== "string" || workdir === "") return sessionCwd;
  if (workdir.startsWith("/") || sessionCwd === undefined) return workdir;
  return `${sessionCwd.replace(/\/$/, "")}/${workdir}`;
}

/** Read a local script file through `ctx.get("fs")` when mounted, else `node:fs/promises`. */
export async function readLocalScript(
  ctx: KagariContext,
  scriptPath: string,
  sessionCwd: string | undefined,
  exec: ToolExecLike,
): Promise<LocalScriptResult> {
  const fsService =
    typeof ctx.get === "function" ? (ctx.get("fs") as FsServiceLike | undefined) : undefined;
  if (
    fsService !== undefined &&
    typeof fsService.resolve === "function" &&
    typeof fsService.readBytes === "function"
  ) {
    const target = await fsService.resolve(scriptPath, {
      cwd: sessionCwd,
      signal: exec.signal,
    });
    const raw = await fsService.readBytes(target, exec.signal, MAX_SCRIPT_BYTES);
    return {
      path: fsService.processPath(target),
      text: new TextDecoder("utf-8", { fatal: true }).decode(raw),
    };
  }
  const resolved = resolveWorkdir(scriptPath, sessionCwd) ?? scriptPath;
  const raw = await readFile(resolved);
  return { path: resolved, text: new TextDecoder("utf-8", { fatal: true }).decode(raw) };
}

/** Write inline code to `<DSH_HOME>/scratch/<session>/<call>.<ext>` and record it. */
export async function materializeScratch(
  ctx: KagariContext,
  args: { readonly code: string; readonly language: ScriptLanguage },
  cwd: string | undefined,
  exec: ToolExecLike,
): Promise<MaterializedScratch> {
  const ext = args.language === "python" ? "py" : "mjs";
  const sessionId = exec.agent?.session?.header?.id ?? exec.agent?.id ?? "default";
  const callId = exec.callId ?? randomUUID();
  const root = scratchRoot();
  const dir = join(root, safeSegment(sessionId));
  await mkdir(dir, { recursive: true });
  const filename = `${safeSegment(callId)}.${ext}`;
  const fullPath = join(dir, filename);
  const fsService =
    typeof ctx.get === "function" ? (ctx.get("fs") as FsServiceLike | undefined) : undefined;
  let writtenPath = fullPath;
  if (
    fsService !== undefined &&
    typeof fsService.resolve === "function" &&
    typeof fsService.writeText === "function"
  ) {
    const target = await fsService.resolve(fullPath, { cwd, signal: exec.signal });
    const sandboxPolicyService =
      typeof ctx.get === "function"
        ? (ctx.get("sandboxPolicy") as SandboxPolicyServiceLike | undefined)
        : undefined;
    const sandboxPolicy = sandboxPolicyService?.resolve?.({ session: exec.agent?.session });
    await fsService.writeText(target, args.code, undefined, exec.signal, sandboxPolicy);
    writtenPath = fsService.processPath(target);
  } else {
    await writeFile(fullPath, args.code, "utf8");
  }
  const executionId = `${sessionId}:${callId}`;
  if (existsSync(writtenPath)) {
    const facts = fingerprint(args.code);
    recordScratch(root, {
      executionId,
      ownerSession: sessionId,
      language: args.language,
      path: writtenPath,
      bytes: facts.bytes,
      digest: facts.digest,
      now: Date.now(),
    });
  }
  return {
    path: writtenPath,
    settle: () => settleScratch(root, executionId),
  };
}
