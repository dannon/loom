import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGalaxyToolStatus } from "../extensions/orbit/galaxy-tool-status";
import { GALAXY } from "./galaxy-family-fixture";

function harness() {
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void> | void> = {};
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) => {
      handlers[name] = fn;
    },
  } as unknown as ExtensionAPI;
  const statuses: string[] = [];
  const ctx = { ui: { setStatus: (_key: string, text: string) => statuses.push(text) } };
  registerGalaxyToolStatus(pi, GALAXY);
  const fire = (name: string, event: Record<string, unknown>) => handlers[name](event, ctx);
  return { fire, statuses };
}

afterEach(() => vi.useRealTimers());

describe("registerGalaxyToolStatus", () => {
  it("shows a check when a Galaxy tool finishes", async () => {
    vi.useFakeTimers();
    const { fire, statuses } = harness();
    await fire("tool_execution_start", { toolCallId: "a", toolName: "get_histories" });
    await fire("tool_execution_end", {
      toolCallId: "a",
      toolName: "get_histories",
      isError: false,
    });
    expect(statuses[0]).toBe("🔧 Running get histories...");
    expect(statuses[1]).toMatch(/^✓ get histories \(\d+\.\ds\)$/);
    vi.advanceTimersByTime(3000);
    expect(statuses.at(-1)).toBe("");
  });

  // After a Stop mid-batch, pi reports the calls that never ran as started and ended with
  // "Operation aborted"; those, like a call that failed, must not read as done.
  it("clears the status instead of showing a check when the call errored", async () => {
    const { fire, statuses } = harness();
    await fire("tool_execution_start", { toolCallId: "b", toolName: "run_tool" });
    await fire("tool_execution_end", {
      toolCallId: "b",
      toolName: "run_tool",
      isError: true,
      result: { content: [{ type: "text", text: "Operation aborted" }] },
    });
    expect(statuses.some((s) => s.startsWith("✓"))).toBe(false);
    expect(statuses.at(-1)).toBe("");
  });

  it("ignores tools that aren't Galaxy's", async () => {
    const { fire, statuses } = harness();
    await fire("tool_execution_start", { toolCallId: "c", toolName: "read" });
    await fire("tool_execution_end", { toolCallId: "c", toolName: "read", isError: false });
    expect(statuses).toEqual([]);
  });
});
