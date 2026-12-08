import { describe, expect, it } from "vitest";
import {
  clearStaleToolResults,
  extractCompactIdStubs,
  isClearableReadOnlyTool,
  staleResultThresholds,
} from "../extensions/orbit/stale-tool-results";
import { registerGalaxyRepeatGuard } from "../extensions/orbit/galaxy-repeat-guard";
import { setupContextInjection } from "../extensions/orbit/context";
import { galaxyToolFamily } from "../extensions/orbit/galaxy-tool-source";
import { GALAXY_OUTPUT_MARKER } from "../extensions/orbit/galaxy-output";

interface TestMessage {
  role: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content?: string | Array<{ type: string; text?: string }>;
}

function makeToolResult(
  id: string,
  toolName: string,
  payload: string,
  opts: { isError?: boolean } = {},
): TestMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    isError: opts.isError ?? false,
    content: [{ type: "text", text: payload }],
  };
}

function paddedJson(fields: Record<string, unknown>, minBytes: number): string {
  const base = JSON.stringify(fields);
  if (base.length >= minBytes) return base;
  const pad = "x".repeat(minBytes - base.length + 32);
  return JSON.stringify({ ...fields, _pad: pad });
}

function textOf(msg: TestMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

describe("stale-tool-results", () => {
  it("scales trigger, batch, and keepRecent thresholds for <=48K vs >48K context windows", () => {
    expect(staleResultThresholds(32_768)).toEqual({
      triggerBytes: 3_500 * 4,
      batchBytes: 2_000 * 4,
      keepRecent: 2,
    });
    expect(staleResultThresholds(48_000)).toEqual({
      triggerBytes: 3_500 * 4,
      batchBytes: 2_000 * 4,
      keepRecent: 2,
    });
    expect(staleResultThresholds(128_000)).toEqual({
      triggerBytes: 6_000 * 4,
      batchBytes: 4_000 * 4,
      keepRecent: 4,
    });
    expect(staleResultThresholds(undefined)).toEqual({
      triggerBytes: 6_000 * 4,
      batchBytes: 4_000 * 4,
      keepRecent: 4,
    });
  });

  it("allowlists read-only inspection tools and excludes write/submission tools", () => {
    for (const ro of [
      "get_history_contents",
      "get_tool_input_template",
      "get_dataset_details",
      "search_tools_by_name",
      "get_job_logs",
      "galaxy_read_output",
      "mcp_read_output",
      "read",
      "web_search",
      "brc-analytics_search_assemblies",
      "mcp__galaxy__get_histories",
    ]) {
      expect(isClearableReadOnlyTool(ro), ro).toBe(true);
    }

    for (const write of [
      "run_tool",
      "invoke_workflow",
      "create_user_tool",
      "run_user_tool",
      "create_history",
      "upload_file_from_url",
      "galaxy_upload_local_file",
      "loom_propose",
      "write",
      "edit",
      "bash",
      "tool_search",
      "galaxy_job_record",
      "galaxy_invocation_record",
      "update_page",
    ]) {
      expect(isClearableReadOnlyTool(write), write).toBe(false);
    }
  });

  it("clears deterministically in cumulative-byte batches and keeps cleared prefix byte-identical until next batch boundary", () => {
    // Compact 32K: trigger = 14_000 B, batch = 8_000 B, keepRecent = 2.
    const r1 = makeToolResult(
      "tc_1",
      "get_tool_input_template",
      paddedJson({ tool_id: "toolshed.g2.bx.psu.edu/repos/iuc/hisat2/hisat2/2.2.1" }, 7_000),
    );
    const r2 = makeToolResult(
      "tc_2",
      "get_history_contents",
      paddedJson({ history_id: "hist_abc123", dataset_id: "ds_111aaa" }, 7_500),
    );
    const r3 = makeToolResult(
      "tc_3",
      "get_dataset_details",
      paddedJson({ dataset_id: "ds_222bbb" }, 2_000),
    );
    const r4 = makeToolResult(
      "tc_4",
      "get_job_details",
      paddedJson({ job_id: "job_333ccc" }, 2_000),
    );

    // Eligible = [r1 (7KB), r2 (7.5KB)] = ~14.5KB >= 14KB trigger; r3, r4 protected by keepRecent=2.
    const pass1 = clearStaleToolResults([r1, r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(pass1.clearedToolCallIds).toEqual(["tc_1", "tc_2"]);
    expect(pass1.bytesSaved).toBeGreaterThan(13_000);
    expect(textOf(pass1.messages[0])).toContain("Cleared stale get_tool_input_template result");
    expect(textOf(pass1.messages[0])).toContain(
      "toolshed.g2.bx.psu.edu/repos/iuc/hisat2/hisat2/2.2.1",
    );
    expect(textOf(pass1.messages[1])).toContain("hist_abc123");
    expect(textOf(pass1.messages[1])).toContain("ds_111aaa");
    // Recent results untouched by reference.
    expect(pass1.messages[2]).toBe(r3);
    expect(pass1.messages[3]).toBe(r4);

    // Add a small turn that pushes r3 into eligible (+2KB -> total ~16.5KB, still below 22KB next batch).
    const r5 = makeToolResult("tc_5", "get_job_logs", paddedJson({ job_id: "job_444ddd" }, 2_000));
    const pass2 = clearStaleToolResults([r1, r2, r3, r4, r5], { contextWindowTokens: 32_768 });
    expect(pass2.clearedToolCallIds).toEqual(["tc_1", "tc_2"]);
    expect(textOf(pass2.messages[0])).toBe(textOf(pass1.messages[0]));
    expect(textOf(pass2.messages[1])).toBe(textOf(pass1.messages[1]));
    expect(pass2.messages[2]).toBe(r3);

    // Stateless: re-running on the same messages or a branched/truncated copy produces exact deterministic output.
    const pass1Again = clearStaleToolResults([r1, r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(pass1Again.clearedToolCallIds).toEqual(pass1.clearedToolCallIds);
    expect(textOf(pass1Again.messages[0])).toBe(textOf(pass1.messages[0]));
    // Compaction drops r1 -> remaining eligible is only r2 (~7.5KB < 14KB trigger) -> clears 0!
    const afterCompaction = clearStaleToolResults([r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(afterCompaction.clearedToolCallIds).toEqual([]);
  });

  it("exempts errors, write tools, tiny results, and active unconsumed outputId handles", () => {
    const errRes = makeToolResult("tc_err", "get_history_contents", "e".repeat(9_000), {
      isError: true,
    });
    const writeRes = makeToolResult(
      "tc_write",
      "run_tool",
      paddedJson({ job_id: "job_keep", history_id: "hist_keep" }, 9_000),
    );
    const unconsumedSpill = makeToolResult(
      "tc_spill",
      "get_tool_input_template",
      `${"a".repeat(8_000)}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "out_active_1".`,
    );
    const activeReadPage = makeToolResult(
      "tc_page",
      "galaxy_read_output",
      paddedJson({ outputId: "out_active_2", nextOffset: 20, items: [] }, 8_000),
    );
    const consumedSpill = makeToolResult(
      "tc_consumed",
      "get_tool_details",
      `${"b".repeat(8_000)}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "out_done_3".`,
    );
    const consumedReader = makeToolResult(
      "tc_consumed_read",
      "galaxy_read_output",
      paddedJson({ outputId: "out_done_3", nextOffset: null, items: [] }, 8_000),
    );
    const tiny = makeToolResult("tc_tiny", "get_histories", '{"ok":true}');
    const recent1 = makeToolResult("tc_rec1", "get_histories", "z".repeat(1_000));
    const recent2 = makeToolResult("tc_rec2", "get_histories", "z".repeat(1_000));

    const out = clearStaleToolResults(
      [
        errRes,
        writeRes,
        unconsumedSpill,
        activeReadPage,
        consumedSpill,
        consumedReader,
        tiny,
        recent1,
        recent2,
      ],
      {
        contextWindowTokens: 32_768,
        activeOutputIds: new Set(["out_active_2"]),
      },
    );

    // Only consumedSpill and consumedReader are eligible (>=16KB >= 14KB trigger); errors, writes,
    // unconsumedSpill, activeReadPage, tiny, and last 2 are all preserved untouched.
    expect(out.clearedToolCallIds).toEqual(["tc_consumed"]);
    expect(out.messages[0]).toBe(errRes);
    expect(out.messages[1]).toBe(writeRes);
    expect(out.messages[2]).toBe(unconsumedSpill);
    expect(out.messages[3]).toBe(activeReadPage);
    expect(textOf(out.messages[4])).toContain("out_done_3");
    expect(out.messages[6]).toBe(tiny);
    expect(out.messages[7]).toBe(recent1);
    expect(out.messages[8]).toBe(recent2);
  });

  it("extracts up to 6 unique Galaxy/output IDs deterministically", () => {
    const sample = JSON.stringify({
      history_id: "h1234567890abcdef",
      dataset_id: "d1234567890abcdef",
      job_id: "j1234567890abcdef",
      invocation_id: "inv1234567890abcd",
      tool_id: "toolshed/iuc/hisat2/2.2.1",
      outputId: "call_xyz_1",
      extra: { dataset_id: "d1234567890abcdef", workflow_id: "wf99999999" },
    });
    const ids = extractCompactIdStubs(sample);
    expect(ids).toHaveLength(6);
    expect(ids).toEqual([
      "history_id=h1234567890abcdef",
      "dataset_id=d1234567890abcdef",
      "job_id=j1234567890abcdef",
      "invocation_id=inv1234567890abcd",
      "tool_id=toolshed/iuc/hisat2/2.2.1",
      "outputId=call_xyz_1",
    ]);
  });

  it("wires into context.ts without adding extra pi.on handlers and scales with ctx.model.contextWindow", async () => {
    const registered: string[] = [];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    setupContextInjection({
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        registered.push(event);
        handlers.set(event, handler);
      },
    } as never);

    expect(registered).toEqual(["before_agent_start", "context", "turn_end"]);

    const msgs = [
      { role: "user", content: "inspect history" },
      makeToolResult("tc_1", "get_history_contents", paddedJson({ history_id: "h1" }, 8_000)),
      makeToolResult("tc_2", "get_tool_input_template", paddedJson({ tool_id: "hisat2" }, 8_000)),
      makeToolResult("tc_3", "get_dataset_details", paddedJson({ dataset_id: "d1" }, 1_000)),
      makeToolResult("tc_4", "get_job_details", paddedJson({ job_id: "j1" }, 1_000)),
    ];

    const onContext = handlers.get("context")!;
    // Under 128K window, 16KB eligible < 24KB trigger -> nothing cleared.
    const wide = (await onContext({ messages: msgs }, { model: { contextWindow: 128_000 } })) as {
      messages: TestMessage[];
    };
    expect(wide.messages.filter((m) => m.toolCallId === "tc_1").map(textOf)[0]).not.toContain(
      "Cleared stale",
    );

    // Under 32K window, 16KB eligible >= 14KB trigger -> oldest batch cleared.
    const compact = (await onContext({ messages: msgs }, { model: { contextWindow: 32_768 } })) as {
      messages: TestMessage[];
    };
    expect(compact.messages.filter((m) => m.toolCallId === "tc_1").map(textOf)[0]).toContain(
      "Cleared stale get_history_contents result",
    );
  });

  it("allows galaxy-repeat-guard to re-call a cleared read-only tool with identical arguments", () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    registerGalaxyRepeatGuard(
      {
        on: (event: string, h: (event: unknown, ctx?: unknown) => unknown) => {
          handlers.set(event, h);
        },
      } as never,
      galaxyToolFamily(),
    );

    const toolCall = handlers.get("tool_call")!;
    const toolResult = handlers.get("tool_result")!;
    // Repeat identical successful calls 5 times (simulating re-calling after stale clearing).
    for (let i = 1; i <= 5; i++) {
      const check = toolCall({
        toolCallId: `tc_${i}`,
        toolName: "get_history_contents",
        input: { history_id: "hist_abc" },
      });
      expect(check).toBeUndefined();
      toolResult({ toolCallId: `tc_${i}`, isError: false }, {});
    }
  });
});
