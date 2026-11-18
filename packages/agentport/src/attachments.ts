import type { Context } from "@deepseek-ai/cordis";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-attachment";
import type { ResolvedPromptPart } from "./types.ts";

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
