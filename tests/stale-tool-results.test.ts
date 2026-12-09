import { describe, expect, it } from "vitest";
import { allOperations } from "@galaxyproject/galaxy-ops";
import {
  clearStaleToolResults,
  extractCompactIdStubs,
  isClearableReadOnlyTool,
  staleResultThresholds,
} from "../extensions/orbit/stale-tool-results";
import { registerGalaxyRepeatGuard } from "../extensions/orbit/galaxy-repeat-guard";
import { setupContextInjection } from "../extensions/orbit/context";
import { GALAXY_OUTPUT_MARKER } from "../extensions/orbit/galaxy-output";
import { bareFamily } from "../shared/galaxy-tool-family.js";

interface TestMessage {
  role: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content?: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

function makeToolResult(
  id: string,
  toolName: string,
  payload: string,
  opts: {
    isError?: boolean;
    extraBlocks?: Array<{ type: string; data?: string; mimeType?: string }>;
  } = {},
): TestMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName,
    isError: opts.isError ?? false,
    content: [{ type: "text", text: payload }, ...(opts.extraBlocks ?? [])],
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

  it("allowlists read-only tools (including live mcp__brc_analytics__ names) and never clears write galaxy-ops", () => {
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
      "mcp__brc_analytics__search_assemblies",
      "mcp__brc-analytics__search_assemblies",
      "mcp__galaxy__get_histories",
    ]) {
      expect(isClearableReadOnlyTool(ro), ro).toBe(true);
    }

    for (const op of allOperations) {
      if (op.readOnly === false) {
        expect(isClearableReadOnlyTool(op.name), op.name).toBe(false);
      }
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

  it("clears deterministically across multiple batch boundaries while keeping previously cleared placeholders byte-identical", () => {
    // Compact 32K: trigger = 14_000 B, batch = 8_000 B, keepRecent = 2.
    const r1 = makeToolResult(
      "tc_1",
      "get_tool_input_template",
      paddedJson({ tool_id: "toolshed.g2.bx.psu.edu/repos/iuc/hisat2/hisat2/2.2.1" }, 7_000),
    );
    const r2 = makeToolResult(
      "tc_2",
      "get_history_contents",
      paddedJson({ history_id: "1111111111111111", contents: [{ id: "a000000000000001" }] }, 7_500),
    );
    const r3 = makeToolResult(
      "tc_3",
      "get_dataset_details",
      paddedJson({ id: "a000000000000002" }, 5_000),
    );
    const r4 = makeToolResult(
      "tc_4",
      "get_job_details",
      paddedJson({ id: "f000000000000001" }, 5_000),
    );
    const r5 = makeToolResult(
      "tc_5",
      "get_job_logs",
      paddedJson({ job_id: "f000000000000002" }, 5_000),
    );
    const r6 = makeToolResult(
      "tc_6",
      "get_histories",
      paddedJson({ id: "2222222222222222" }, 2_000),
    );
    const r7 = makeToolResult(
      "tc_7",
      "get_histories",
      paddedJson({ id: "3333333333333333" }, 2_000),
    );

    // Batch 1 (candidates = [r1, r2] ~= 14.5KB >= 14KB -> target 8KB -> clears [tc_1, tc_2]).
    const pass1 = clearStaleToolResults([r1, r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(pass1.clearedToolCallIds).toEqual(["tc_1", "tc_2"]);
    expect(textOf(pass1.messages[0])).toContain(
      "toolshed.g2.bx.psu.edu/repos/iuc/hisat2/hisat2/2.2.1",
    );
    expect(textOf(pass1.messages[1])).toContain("1111111111111111");
    expect(textOf(pass1.messages[1])).toContain("a000000000000001");
    expect(pass1.messages[2]).toBe(r3);
    expect(pass1.messages[3]).toBe(r4);

    // Adding r5 pushes r3 into candidates (~19.5KB, still < 22KB batch 2) -> byte-identical!
    const pass2 = clearStaleToolResults([r1, r2, r3, r4, r5], { contextWindowTokens: 32_768 });
    expect(pass2.clearedToolCallIds).toEqual(["tc_1", "tc_2"]);
    expect(textOf(pass2.messages[0])).toBe(textOf(pass1.messages[0]));
    expect(textOf(pass2.messages[1])).toBe(textOf(pass1.messages[1]));

    // Adding r6, r7 crosses batch 2 (~29.5KB -> target 16KB) -> adds tc_3 while tc_1/tc_2 stay byte-identical!
    const pass3 = clearStaleToolResults([r1, r2, r3, r4, r5, r6, r7], {
      contextWindowTokens: 32_768,
    });
    expect(pass3.clearedToolCallIds).toEqual(["tc_1", "tc_2", "tc_3"]);
    expect(textOf(pass3.messages[0])).toBe(textOf(pass1.messages[0]));
    expect(textOf(pass3.messages[1])).toBe(textOf(pass1.messages[1]));
    expect(textOf(pass3.messages[2])).toContain("a000000000000002");

    // Stateless after compaction: dropping r1 leaves only r2 (~7.5KB < 14KB) -> clears 0.
    const afterCompaction = clearStaleToolResults([r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(afterCompaction.clearedToolCallIds).toEqual([]);
  });

  it("stays strictly monotonic when an earlier unconsumed spill later becomes consumed", () => {
    // Regression: E0 (11KB unconsumed spill) + E1 (5KB) + E2 (5KB) + E3 (5KB) + 2 recent.
    const e0 = makeToolResult(
      "tc_e0",
      "get_tool_input_template",
      `${"a".repeat(11_000)}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "out_mono_1".`,
    );
    const e1 = makeToolResult(
      "tc_e1",
      "get_history_contents",
      paddedJson({ id: "a000000000000001" }, 5_000),
    );
    const e2 = makeToolResult(
      "tc_e2",
      "get_dataset_details",
      paddedJson({ id: "a000000000000002" }, 5_000),
    );
    const e3 = makeToolResult(
      "tc_e3",
      "get_job_details",
      paddedJson({ id: "f000000000000001" }, 5_000),
    );
    const rec1 = makeToolResult("tc_r1", "get_histories", "z".repeat(700));
    const rec2 = makeToolResult("tc_r2", "get_histories", "z".repeat(700));

    const beforeConsume = clearStaleToolResults([e0, e1, e2, e3, rec1, rec2], {
      contextWindowTokens: 32_768,
    });
    // E0 is exempt (unconsumed), while E1 is cleared within batch target 16KB.
    expect(beforeConsume.clearedToolCallIds).not.toContain("tc_e0");
    expect(beforeConsume.clearedToolCallIds).toContain("tc_e1");

    // Next turn: model consumes out_mono_1. Every ID cleared before MUST remain cleared!
    const consumeCall = makeToolResult(
      "tc_read_e0",
      "galaxy_read_output",
      paddedJson({ outputId: "out_mono_1", nextOffset: null, items: [] }, 700),
    );
    const afterConsume = clearStaleToolResults([e0, e1, e2, e3, rec1, rec2, consumeCall], {
      contextWindowTokens: 32_768,
    });
    for (const prevId of beforeConsume.clearedToolCallIds) {
      expect(afterConsume.clearedToolCallIds).toContain(prevId);
    }
    expect(afterConsume.clearedToolCallIds).toContain("tc_e0");
  });

  it("does not let a large unconsumed spill starve clearing of later eligible stale results", () => {
    // 16KB unconsumed spill + two 5KB eligible results + 2 recent in 32K mode (trigger 14KB, batch 8KB).
    const bigSpill = makeToolResult(
      "tc_big_spill",
      "get_tool_input_template",
      `${"a".repeat(16_000)}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "out_big_1".`,
    );
    const r1 = makeToolResult(
      "tc_r1",
      "get_history_contents",
      paddedJson({ id: "a000000000000001" }, 5_000),
    );
    const r2 = makeToolResult(
      "tc_r2",
      "get_dataset_details",
      paddedJson({ id: "a000000000000002" }, 5_000),
    );
    const rec1 = makeToolResult("tc_rec1", "get_histories", "z".repeat(700));
    const rec2 = makeToolResult("tc_rec2", "get_histories", "z".repeat(700));

    const beforeConsume = clearStaleToolResults([bigSpill, r1, r2, rec1, rec2], {
      contextWindowTokens: 32_768,
    });
    expect(beforeConsume.messages[0]).toBe(bigSpill);
    expect(beforeConsume.clearedToolCallIds).toEqual(["tc_r1", "tc_r2"]);
    expect(beforeConsume.bytesSaved).toBeGreaterThan(8_000);

    const consume = makeToolResult(
      "tc_read_big",
      "galaxy_read_output",
      paddedJson({ outputId: "out_big_1", nextOffset: null, items: [] }, 700),
    );
    const afterConsume = clearStaleToolResults([bigSpill, r1, r2, rec1, rec2, consume], {
      contextWindowTokens: 32_768,
    });
    expect(afterConsume.clearedToolCallIds).toEqual(["tc_big_spill", "tc_r1", "tc_r2"]);
  });

  it("exempts errors, write tools, tiny results, unconsumed Galaxy/MCP spills, and active paging results", () => {
    const errRes = makeToolResult("tc_err", "get_history_contents", "e".repeat(9_000), {
      isError: true,
    });
    const writeRes = makeToolResult(
      "tc_write",
      "run_tool",
      paddedJson({ job_id: "f000000000000001", history_id: "1111111111111111" }, 9_000),
    );
    const unconsumedGalaxySpill = makeToolResult(
      "tc_spill",
      "get_tool_input_template",
      `${"a".repeat(8_000)}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "out_active_1".`,
    );
    const unconsumedMcpSpill = makeToolResult(
      "tc_mcp_spill",
      "mcp__brc_analytics__search_assemblies",
      `${"m".repeat(8_000)}\n[loom MCP output recovery]\nFor more detail, use mcp_read_output with outputId "mcp_active_1".`,
    );
    // Interleaved paging across pointers: /data (nextOffset: 20) stays exempt even after /meta finishes (nextOffset: null).
    const dataPage0 = makeToolResult(
      "tc_data_page_0",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_paging_2", pointer: "/data", type: "array", offset: 0, nextOffset: 20 },
        8_000,
      ),
    );
    const interleavedMetaNull = makeToolResult(
      "tc_meta_null",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_paging_2", pointer: "/meta", type: "object", offset: 0, nextOffset: null },
        8_000,
      ),
    );
    const dataPage1 = makeToolResult(
      "tc_data_page_1",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_paging_2", pointer: "/data", type: "array", offset: 20, nextOffset: 40 },
        8_000,
      ),
    );
    // Finished user_tool_catalog page: top-level nextOffset is null even though nested galaxyPage.nextOffset is 50!
    const finishedUdtCatalog = makeToolResult(
      "tc_udt_done",
      "galaxy_read_output",
      paddedJson(
        {
          outputId: "out_udt_done",
          type: "user_tool_catalog",
          nextOffset: null,
          galaxyPage: { hasNext: true, nextOffset: 50, totalItems: 100 },
        },
        8_000,
      ),
    );
    const consumedMcpSpill = makeToolResult(
      "tc_mcp_consumed",
      "mcp__brc_analytics__search_assemblies",
      `${"c".repeat(8_000)}\n[loom MCP output recovery]\nFor more detail, use mcp_read_output with outputId "mcp_done_3".`,
    );
    const consumedMcpReader = makeToolResult(
      "tc_mcp_reader",
      "mcp_read_output",
      paddedJson({ outputId: "mcp_done_3", nextOffset: null, items: [] }, 8_000),
    );
    const tiny = makeToolResult("tc_tiny", "get_histories", '{"ok":true}');
    const recent1 = makeToolResult("tc_rec1", "get_histories", "z".repeat(1_000));
    const recent2 = makeToolResult("tc_rec2", "get_histories", "z".repeat(1_000));

    const out = clearStaleToolResults(
      [
        errRes,
        writeRes,
        unconsumedGalaxySpill,
        unconsumedMcpSpill,
        dataPage0,
        interleavedMetaNull,
        dataPage1,
        finishedUdtCatalog,
        consumedMcpSpill,
        consumedMcpReader,
        tiny,
        recent1,
        recent2,
      ],
      { contextWindowTokens: 32_768 },
    );

    expect(out.messages[0]).toBe(errRes);
    expect(out.messages[1]).toBe(writeRes);
    expect(out.messages[2]).toBe(unconsumedGalaxySpill);
    expect(out.messages[3]).toBe(unconsumedMcpSpill);
    // Active /data pages stay exempt when interleaved with completed /meta, while completed /meta clears.
    expect(out.messages[4]).toBe(dataPage0);
    expect(out.clearedToolCallIds).toContain("tc_meta_null");
    expect(out.messages[6]).toBe(dataPage1);
    // Finished UDT catalog (top-level nextOffset: null) and consumed MCP spill ARE cleared!
    expect(out.clearedToolCallIds).toContain("tc_udt_done");
    expect(out.clearedToolCallIds).toContain("tc_mcp_consumed");
    expect(textOf(out.messages[8])).toContain("outputId=mcp_done_3");
    expect(out.messages[10]).toBe(tiny);
    expect(out.messages[11]).toBe(recent1);
    expect(out.messages[12]).toBe(recent2);
  });

  it("keeps interleaved paging streams independent and never un-clears completed pages when reopening a stream", () => {
    const dataP0 = makeToolResult(
      "tc_data_0",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_1", pointer: "/data", type: "array", offset: 0, nextOffset: 20 },
        9_000,
      ),
    );
    const metaDone = makeToolResult(
      "tc_meta_done",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_1", pointer: "/meta", type: "object", offset: 0, nextOffset: null },
        9_000,
      ),
    );
    const filler = makeToolResult(
      "tc_filler",
      "get_dataset_details",
      paddedJson({ id: "a000000000000001" }, 9_000),
    );
    const rec1 = makeToolResult("tc_rec1", "get_histories", "z".repeat(700));
    const rec2 = makeToolResult("tc_rec2", "get_histories", "z".repeat(700));

    // Completing /meta must not drop protection for /data page 0.
    const duringInterleave = clearStaleToolResults([dataP0, metaDone, filler, rec1, rec2], {
      contextWindowTokens: 32_768,
    });
    expect(duringInterleave.messages[0]).toBe(dataP0);
    expect(duringInterleave.clearedToolCallIds).toEqual(["tc_meta_done", "tc_filler"]);

    // Once /data finishes (nextOffset: null), earlier /data page 0 becomes clearable.
    const dataDone = makeToolResult(
      "tc_data_done",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_1", pointer: "/data", type: "array", offset: 20, nextOffset: null },
        9_000,
      ),
    );
    const afterDataDone = clearStaleToolResults([dataP0, metaDone, filler, dataDone, rec1, rec2], {
      contextWindowTokens: 32_768,
    });
    expect(afterDataDone.clearedToolCallIds).toContain("tc_data_0");

    // Re-opening /data later must NOT resurrect previously cleared tc_data_0.
    const dataReopen = makeToolResult(
      "tc_data_reopen",
      "galaxy_read_output",
      paddedJson(
        { outputId: "out_1", pointer: "/data", type: "array", offset: 0, nextOffset: 20 },
        9_000,
      ),
    );
    const afterReopen = clearStaleToolResults(
      [dataP0, metaDone, filler, dataDone, dataReopen, rec1, rec2],
      { contextWindowTokens: 32_768 },
    );
    for (const prevId of afterDataDone.clearedToolCallIds) {
      expect(afterReopen.clearedToolCallIds).toContain(prevId);
    }
    expect(afterReopen.messages[4]).toBe(dataReopen);
  });

  it("parses top-level nextOffset accurately even when lesson or skill hints are appended to output-reader results", () => {
    const udtWithLessonBlock: TestMessage = {
      role: "toolResult",
      toolCallId: "tc_udt_lesson",
      toolName: "galaxy_read_output",
      isError: false,
      content: [
        {
          type: "text",
          text: paddedJson(
            {
              outputId: "out_udt_lesson",
              type: "user_tool_catalog",
              nextOffset: null,
              galaxyPage: { hasNext: true, nextOffset: 50, totalItems: 100 },
            },
            8_000,
          ),
        },
        { type: "text", text: "[loom lesson] Check first: inspect tool inputs." },
      ],
    };
    const udtWithInlineSkillHint = makeToolResult(
      "tc_udt_skill",
      "mcp_read_output",
      `${paddedJson(
        {
          outputId: "out_udt_skill",
          type: "user_tool_catalog",
          nextOffset: null,
          galaxyPage: { hasNext: true, nextOffset: 75, totalItems: 150 },
        },
        8_000,
      )}\n\n[loom] Fetch failed -- inspect ENA/SRA URLs first.`,
    );
    const udtTail = makeToolResult(
      "tc_udt_tail",
      "get_histories",
      paddedJson({ id: "4444444444444444" }, 8_000),
    );
    const rec1 = makeToolResult("tc_rec1", "get_histories", "z".repeat(700));
    const rec2 = makeToolResult("tc_rec2", "get_histories", "z".repeat(700));

    const out = clearStaleToolResults(
      [udtWithLessonBlock, udtWithInlineSkillHint, udtTail, rec1, rec2],
      { contextWindowTokens: 32_768 },
    );
    expect(out.clearedToolCallIds).toEqual(["tc_udt_lesson", "tc_udt_skill"]);
  });

  it("preserves non-text (e.g. image) content blocks when clearing stale text results", () => {
    const imgBlock = { type: "image", data: "base64png", mimeType: "image/png" };
    const r1 = makeToolResult("tc_img", "read", "x".repeat(9_000), { extraBlocks: [imgBlock] });
    const r2 = makeToolResult("tc_2", "read", "y".repeat(9_000));
    const r3 = makeToolResult("tc_3", "read", "z".repeat(1_000));
    const r4 = makeToolResult("tc_4", "read", "z".repeat(1_000));

    const out = clearStaleToolResults([r1, r2, r3, r4], { contextWindowTokens: 32_768 });
    expect(out.clearedToolCallIds).toContain("tc_img");
    const blocks = out.messages[0].content as Array<{ type: string; text?: string; data?: string }>;
    expect(blocks).toHaveLength(2);
    expect(blocks[0].type).toBe("text");
    expect(blocks[0].text).toContain("Cleared stale read result");
    expect(blocks[1]).toEqual(imgBlock);
  });

  it("extracts explicit IDs, bare Galaxy IDs, and keeps spill outputId first", () => {
    const sample = JSON.stringify({
      history_id: "1111111111111111",
      contents: [
        { id: "a000000000000001", name: "sample1_R1.fastq" },
        { id: "a000000000000002", name: "sample1_R2.fastq" },
      ],
    });
    expect(extractCompactIdStubs(sample)).toEqual([
      "history_id=1111111111111111",
      "id=a000000000000001",
      "id=a000000000000002",
    ]);

    // Spill outputId is preserved first even when 6+ earlier IDs exist in the body.
    const crowdedSpill = `${JSON.stringify({
      history_id: "h11111111",
      dataset_id: "d11111111",
      job_id: "j11111111",
      invocation_id: "i11111111",
      workflow_id: "w11111111",
      tool_id: "hisat2",
      collection_id: "c11111111",
    })}\n${GALAXY_OUTPUT_MARKER}\nFor more detail, use galaxy_read_output with outputId "spill_keep_first".`;
    const stubs = extractCompactIdStubs(crowdedSpill);
    expect(stubs).toHaveLength(6);
    expect(stubs[0]).toBe("outputId=spill_keep_first");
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
      makeToolResult(
        "tc_1",
        "get_history_contents",
        paddedJson({ history_id: "1111111111111111" }, 8_000),
      ),
      makeToolResult("tc_2", "get_tool_input_template", paddedJson({ tool_id: "hisat2" }, 8_000)),
      makeToolResult("tc_3", "get_dataset_details", paddedJson({ id: "a000000000000001" }, 1_000)),
      makeToolResult("tc_4", "get_job_details", paddedJson({ id: "f000000000000001" }, 1_000)),
    ];

    const onContext = handlers.get("context")!;
    const wide = (await onContext({ messages: msgs }, { model: { contextWindow: 128_000 } })) as {
      messages: TestMessage[];
    };
    expect(wide.messages.filter((m) => m.toolCallId === "tc_1").map(textOf)[0]).not.toContain(
      "Cleared stale",
    );

    const compact = (await onContext({ messages: msgs }, { model: { contextWindow: 32_768 } })) as {
      messages: TestMessage[];
    };
    expect(compact.messages.filter((m) => m.toolCallId === "tc_1").map(textOf)[0]).toContain(
      "Cleared stale get_history_contents result",
    );
  });

  it("allows galaxy-repeat-guard to re-call a cleared read-only tool with identical arguments while still blocking repeated errors", () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    registerGalaxyRepeatGuard(
      {
        on: (event: string, h: (event: unknown, ctx?: unknown) => unknown) => {
          handlers.set(event, h);
        },
      } as never,
      bareFamily(["get_history_contents"]),
    );

    const toolCall = handlers.get("tool_call")!;
    const toolResult = handlers.get("tool_result")!;
    // Repeat identical successful calls 5 times (simulating re-calling after stale clearing).
    for (let i = 1; i <= 5; i++) {
      const check = toolCall({
        toolCallId: `tc_ok_${i}`,
        toolName: "get_history_contents",
        input: { history_id: "1111111111111111" },
      });
      expect(check).toBeUndefined();
      toolResult({ toolCallId: `tc_ok_${i}`, isError: false }, {});
    }

    // Negative control: 3 consecutive identical errors DO trigger the repeat guard on the 4th call.
    for (let i = 1; i <= 3; i++) {
      expect(
        toolCall({
          toolCallId: `tc_err_${i}`,
          toolName: "get_history_contents",
          input: { history_id: "bad_hist" },
        }),
      ).toBeUndefined();
      toolResult({ toolCallId: `tc_err_${i}`, isError: true }, {});
    }
    const blocked = toolCall({
      toolCallId: "tc_err_4",
      toolName: "get_history_contents",
      input: { history_id: "bad_hist" },
    }) as { block?: boolean } | undefined;
    expect(blocked?.block).toBe(true);
  });
});
