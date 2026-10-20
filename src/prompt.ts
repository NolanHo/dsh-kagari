import type { Context } from "@deepseek-ai/cordis";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ImageMediaType } from "@deepseek-ai/dsh-attachment";

const MAX_IMAGES = 8;
const MEDIA_TYPES: Readonly<Record<string, ImageMediaType>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

export type PromptText =
	| string
	| readonly { readonly type: "text"; readonly text: string }[];

/** Build one prompt from text blocks and optional local image paths. */
export async function buildPrompt(
	ctx: Context,
	task: PromptText,
	images: readonly string[] | undefined,
	signal?: AbortSignal,
): Promise<ContentBlock[]> {
	if (images !== undefined && images.length > MAX_IMAGES) {
		throw new Error(`agentport/attachment-invalid: at most ${MAX_IMAGES} images are supported`);
	}
	const blocks: ContentBlock[] =
		typeof task === "string"
			? [{ type: "text", text: task }]
			: task.map((block) => ({ type: "text", text: block.text }));
	for (const path of images ?? []) {
		if (!isAbsolute(path)) {
			throw new Error(`agentport/attachment-invalid: image path "${path}" is not absolute`);
		}
		const dot = path.lastIndexOf(".");
		const mediaType = dot === -1 ? undefined : MEDIA_TYPES[path.slice(dot).toLowerCase()];
		if (mediaType === undefined) {
			throw new Error(`agentport/attachment-invalid: unsupported image type "${path}"`);
		}
		signal?.throwIfAborted();
		const data = await readFile(path).catch((error: unknown) => {
			throw new Error(
				`agentport/attachment-invalid: cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		signal?.throwIfAborted();
		const attachment = await ctx.attachments.saveImage({
			data,
			mediaType,
			name: path.slice(path.lastIndexOf("/") + 1),
		});
		blocks.push({ type: "image", attachment });
	}
	return blocks;
}
