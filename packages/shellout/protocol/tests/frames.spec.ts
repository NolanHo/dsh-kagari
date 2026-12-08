import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_FRAME_BYTES,
  FrameDecoder,
  ProtocolError,
  encodeFrame,
  type Envelope,
} from "../src/index.ts";

const request: Envelope = {
  id: 7,
  kind: "req",
  method: "supStart",
  payload: { runId: "x" },
};

describe("framing", () => {
  it("round-trips one envelope", () => {
    const decoder = new FrameDecoder();
    const frames = decoder.push(encodeFrame(request));
    expect(frames).toEqual([request]);
    expect(decoder.pendingBytes).toBe(0);
  });

  it("buffers a frame split across chunks", () => {
    const frame = encodeFrame(request);
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 3))).toEqual([]);
    expect(decoder.push(frame.subarray(3, 9))).toEqual([]);
    expect(decoder.push(frame.subarray(9))).toEqual([request]);
  });

  it("decodes several frames from one chunk in order", () => {
    const decoder = new FrameDecoder();
    const batch = Buffer.concat([
      encodeFrame({ ...request, id: 1 }),
      encodeFrame({ ...request, id: 2 }),
      encodeFrame({ ...request, id: 3 }),
    ]);
    expect(decoder.push(batch).map((frame) => frame.id)).toEqual([1, 2, 3]);
  });

  it("rejects an oversized outgoing frame", () => {
    const big: Envelope = { id: 1, kind: "req", method: "exec", payload: { text: "x".repeat(64) } };
    expect(() => encodeFrame(big, 32)).toThrowError(ProtocolError);
  });

  it("rejects an oversized incoming frame before dispatching it", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(DEFAULT_MAX_FRAME_BYTES + 1, 0);
    const decoder = new FrameDecoder();
    expect(() => decoder.push(header)).toThrowError(/exceeds/);
  });

  it("rejects a frame body that is not JSON", () => {
    const body = Buffer.from("not json", "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.byteLength, 0);
    const decoder = new FrameDecoder();
    expect(() => decoder.push(Buffer.concat([header, body]))).toThrowError(/valid JSON/);
  });

  it("rejects an unknown frame kind", () => {
    const body = Buffer.from(
      JSON.stringify({ id: 1, kind: "nope", method: "x", payload: {} }),
      "utf8",
    );
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.byteLength, 0);
    const decoder = new FrameDecoder();
    expect(() => decoder.push(Buffer.concat([header, body]))).toThrowError(/unknown frame kind/);
  });
});

describe("sup streaming frames", () => {
  it("parses supStart and supRead replies with the existing envelope", () => {
    const replies: Envelope[] = [
      {
        id: 11,
        kind: "res",
        method: "supStart",
        payload: { runId: "run-1" },
      },
      {
        id: 12,
        kind: "res",
        method: "supRead",
        payload: {
          nextOffset: 6,
          dataBase64: Buffer.from("hello\n").toString("base64"),
          settled: false,
          exitCode: null,
          signal: null,
          timedOut: false,
        },
      },
    ];
    // Fixed pre-change envelope bytes: compatibility is proven without
    // re-encoding through the codec under test.
    const bodies = replies.map((reply) => Buffer.from(JSON.stringify(reply), "utf8"));
    const frameBytes = bodies.map((body) => {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength, 0);
      return Buffer.concat([header, body]);
    });
    const decoder = new FrameDecoder();
    const frames = decoder.push(Buffer.concat(frameBytes));
    expect(frames).toEqual(replies);
    expect(frames[1]!.payload).toMatchObject({ nextOffset: 6, settled: false });
  });
});
