import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  limitMcpContent,
  MCP_OUTPUT_MAX_BYTES,
} from "../node_modules/@earendil-works/pi-mcp/dist/index.js";
import { truncateMiddle, utf8ByteLength } from "../shared/truncate-middle.js";

// The port has to cut exactly where pi did. pi 1.7 moved its truncateMiddle into pi-mcp as a private
// helper, reachable only through limitMcpContent at its fixed 20 KiB cap, so the reference is pi
// 1.4.0's output for these exact inputs, recorded once in the fixture. To add a sample, rebuild the
// fixture from pi 1.4.0 itself (`npm pack @earendil-works/pi-coding-agent@1.4.0` in a scratch dir,
// then run its dist/core/tools/truncate.js truncateMiddle over every max from 0 to byteLength + 1),
// never from shared/truncate-middle.js, which would turn the reference into a snapshot of the port.
type Result = ReturnType<typeof truncateMiddle>;
type Row = [content: string, truncated: boolean, removedChars: number];
const PI = JSON.parse(
  readFileSync(join(__dirname, "fixtures/truncate-middle-pi-1.4.0.json"), "utf8"),
) as {
  cases: Record<"underCap" | "atCap" | "marker", Result>;
  large: Omit<Result, "content"> & {
    contentLength: number;
    contentSha256: string;
    head: string;
    marker: string;
    tail: string;
  };
  sweep: Record<string, { totalBytes: number; totalLines: number; byMaxBytes: Row[] }>;
};

const SAMPLES = {
  ascii: "plain ascii text\nwith two lines\n",
  cjk: "銀河の道具は多い。".repeat(5),
  emoji: "🧬🔬🧪".repeat(7),
  loneHigh: "before \ud83e after",
  loneLow: "before \udd2c after",
  trailingHigh: "ends with \ud83e",
  mixed: "aé中🧬\ud83e\n".repeat(9),
  bom: "﻿starts with a byte order mark " + "x".repeat(40),
};

describe("utf8ByteLength", () => {
  it.each(Object.entries(SAMPLES))("matches Node's byte length for %s", (_name, text) => {
    expect(utf8ByteLength(text)).toBe(Buffer.byteLength(text));
    expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
  });

  it("counts the empty string as zero", () => {
    expect(utf8ByteLength("")).toBe(0);
  });
});

describe("truncateMiddle", () => {
  it("returns content under the cap unchanged", () => {
    const text = SAMPLES.ascii;
    const result = truncateMiddle(text, 1000);
    expect(result).toEqual(PI.cases.underCap);
    expect(result).toMatchObject({ content: text, truncated: false, removedChars: 0 });
    expect(result.totalLines).toBe(2);
  });

  it("returns content exactly at the cap unchanged", () => {
    const text = "x".repeat(64);
    expect(truncateMiddle(text, 64)).toEqual(PI.cases.atCap);
    expect(truncateMiddle(text, 64).truncated).toBe(false);
  });

  it("cuts where pi cuts for every cap, including multibyte characters straddling both cuts", () => {
    expect(Object.keys(PI.sweep)).toEqual(Object.keys(SAMPLES));
    for (const [name, text] of Object.entries(SAMPLES)) {
      const { totalBytes, totalLines, byMaxBytes } = PI.sweep[name];
      expect(byMaxBytes).toHaveLength(utf8ByteLength(text) + 2);
      byMaxBytes.forEach(([content, truncated, removedChars], max) => {
        expect(truncateMiddle(text, max), `${JSON.stringify(text)} at ${max}`).toEqual({
          content,
          truncated,
          removedChars,
          totalBytes,
          totalLines,
        });
      });
    }
  });

  it("writes pi's marker and keeps both ends", () => {
    const result = truncateMiddle("head-" + "m".repeat(100) + "-tail", 10);
    expect(result).toEqual(PI.cases.marker);
    expect(result.content).toBe("head-…100 chars truncated…-tail");
    expect(result).toMatchObject({ truncated: true, removedChars: 100, totalBytes: 110 });
  });

  it("matches pi at the 20 KiB spill cap over a large multibyte payload", () => {
    const text = JSON.stringify(
      Array.from({ length: 2000 }, (_, i) => ({
        id: i,
        name: `🧬 ${i} 銀河`,
        note: "é".repeat(7),
      })),
    );
    const cap = 20 * 1024;
    const result = truncateMiddle(text, cap);
    const { content, ...rest } = result;
    const { contentLength, contentSha256, head, marker, tail, ...piRest } = PI.large;
    expect(rest).toEqual(piRest);
    expect(content.slice(0, head.length)).toBe(head);
    expect(content).toContain(marker);
    expect(content.slice(-tail.length)).toBe(tail);
    expect(content).toHaveLength(contentLength);
    expect(createHash("sha256").update(content).digest("hex")).toBe(contentSha256);
    expect(result.truncated).toBe(true);
    expect(utf8ByteLength(result.content)).toBeLessThanOrEqual(cap + 64);
  });

  // The fixture can't see pi change its cut later; the one place pi still makes it, MCP results at
  // a fixed cap, can.
  it("still cuts where installed pi cuts MCP output", async () => {
    const text = JSON.stringify(
      Array.from({ length: 2000 }, (_, i) => ({
        id: i,
        name: `🧬 ${i} 銀河`,
        note: "é".repeat(7),
      })),
    );
    const { content, totalBytes, totalLines } = truncateMiddle(text, MCP_OUTPUT_MAX_BYTES);
    const limited = await limitMcpContent([{ type: "text", text }]);
    expect(limited.content).toEqual([
      {
        type: "text",
        text: `Warning: truncated output (original token count: ${Math.ceil(totalBytes / 4)})\nTotal output lines: ${totalLines}\n\n${content}`,
      },
    ]);
  });
});
