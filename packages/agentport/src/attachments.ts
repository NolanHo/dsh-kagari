import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-attachment";
import { resolve, sep } from "node:path";
import type { ResolvedPromptPart } from "./types.ts";

/**
 * Reduce an arbitrary attachment filename to a single safe path component.
 * Strips NUL and ASCII control characters, discards directory components on
 * both `/` and `\`, and falls back to `"attachment"` for empty, `.`, or `..`.
 *
 * @param name - caller- or attachment-supplied filename, if any.
 * @returns a single non-empty filename leaf safe to join under a temp directory.
 */
export function sanitizeAttachmentFilename(name: string | undefined): string {
  if (name === undefined) return "attachment";
  let cleaned = "";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) continue;
    cleaned += ch;
  }
  const segments = cleaned.split(/[/\\]/).filter((segment) => segment.length > 0);
  const base = (segments.at(-1) ?? "").trim();
  if (base === "" || base === "." || base === "..") return "attachment";
  return base;
}

/**
 * Build a collision-free, containment-checked path under `tempDir` for one
 * staged attachment. Every filename is prefixed with `${index}-` so duplicate
 * or unnamed attachments never overwrite one another.
 *
 * @param tempDir - staging directory created for this turn.
 * @param index - zero-based staging index within the turn.
 * @param name - attachment filename, if any.
 * @returns absolute path strictly inside `tempDir`.
 */
export function stagedAttachmentPath(
  tempDir: string,
  index: number,
  name: string | undefined,
): string {
  const resolvedDir = resolve(tempDir);
  const prefix = resolvedDir.endsWith(sep) ? resolvedDir : `${resolvedDir}${sep}`;
  const leaf = `${index}-${sanitizeAttachmentFilename(name)}`;
  const target = resolve(resolvedDir, leaf);
  if (!target.startsWith(prefix)) {
    throw new Error(`agentport: staged attachment path escaped "${resolvedDir}"`);
  }
  return target;
}

/**
 * Resolve durable attachment references into bytes a product process can
 * receive. Text passes through; image bytes become base64; file bytes are
 * returned for the adapter to place on disk or describe.
 */
export async function resolvePromptParts(
  ctx: Context,
  content: readonly ContentBlock[],
  signal?: AbortSignal,
): Promise<ResolvedPromptPart[]> {
  const parts: ResolvedPromptPart[] = [];
  for (const block of content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type === "image") {
      const stored = await ctx.attachments.readImage(block.attachment, signal);
      parts.push({
        type: "image",
        mediaType: stored.ref.mediaType,
        data: Buffer.from(stored.data).toString("base64"),
        ...(stored.ref.name === undefined ? {} : { name: stored.ref.name }),
        bytes: stored.ref.bytes,
      });
      continue;
    }
    if (block.type === "file") {
      const chunks: Uint8Array[] = [];
      for await (const chunk of ctx.attachments.readFileStream(block.attachment, signal)) {
        chunks.push(chunk);
      }
      parts.push({
        type: "file",
        name: block.attachment.name,
        data: Buffer.concat(chunks),
        bytes: block.attachment.bytes,
      });
    }
  }
  return parts;
}
