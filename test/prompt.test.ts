import { Context } from "@deepseek-ai/cordis";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPrompt } from "../src/prompt.ts";

const cleanup: string[] = [];

afterEach(async () => {
	for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("buildPrompt", () => {
	it("admits a local image through the attachment store", async () => {
		const dir = await mkdtemp(join(tmpdir(), "agentport-prompt-"));
		cleanup.push(dir);
		const path = join(dir, "frame.png");
		await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		const saveImage = vi.fn(async () => ({
			attachmentId: "image-1",
			mediaType: "image/png" as const,
			bytes: 4,
			width: 1,
			height: 1,
			name: "frame.png",
		}));
		const ctx = new Context();
		ctx.provide("attachments", { saveImage } as never);

		const prompt = await buildPrompt(ctx, "inspect this", [path]);

		expect(prompt).toEqual([
			{ type: "text", text: "inspect this" },
			{ type: "image", attachment: expect.objectContaining({ attachmentId: "image-1" }) },
		]);
		expect(saveImage).toHaveBeenCalledWith(
			expect.objectContaining({ mediaType: "image/png", name: "frame.png" }),
		);
	});

	it("rejects relative and unsupported image paths before admission", async () => {
		const ctx = new Context();
		ctx.provide("attachments", { saveImage: vi.fn() } as never);
		await expect(buildPrompt(ctx, "task", ["frame.png"])).rejects.toThrow(
			"agentport/attachment-invalid",
		);
		await expect(buildPrompt(ctx, "task", ["/tmp/frame.bmp"])).rejects.toThrow(
			"agentport/attachment-invalid",
		);
	});

	it("preserves ordered text content blocks", async () => {
		const ctx = new Context();
		const prompt = await buildPrompt(ctx, [
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		], undefined);
		expect(prompt).toEqual([
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		]);
	});
})
