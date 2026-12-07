import { afterEach, describe, expect, it } from "vitest";
import { setGalaxyTransport } from "../extensions/orbit/galaxy-api";
import { galaxyOutputStore, setGalaxyOutputStore } from "../extensions/orbit/galaxy-output-store";
import { inspectOutput } from "../extensions/orbit/galaxy-output";
import {
  fetchCachedToolSchema,
  fetchInputDatasetFacts,
  resetGalaxySchemaCaches,
  sharedToolSchemaCache,
} from "../extensions/orbit/galaxy-schema-cache";
import { GALAXY_OP_POLICY, resetShownPages } from "../extensions/orbit/galaxy-op-policy";
import { CREDENTIALS, json, recordGalaxy, runOp } from "./galaxy-test-helpers";

const DATATYPES_RESPONSE = {
  datatypes: ["data", "txt", "fasta", "fastq", "fastqsanger", "fastqsanger.gz", "bam"],
  datatypes_mapping: {
    ext_to_class_name: {
      data: "galaxy.datatypes.data.Data",
      txt: "galaxy.datatypes.data.Text",
      fasta: "galaxy.datatypes.sequence.Fasta",
      fastq: "galaxy.datatypes.sequence.Fastq",
      fastqsanger: "galaxy.datatypes.sequence.FastqSanger",
      "fastqsanger.gz": "galaxy.datatypes.sequence.FastqSangerGz",
      bam: "galaxy.datatypes.binary.Bam",
    },
    class_to_classes: {
      "galaxy.datatypes.data.Data": { "galaxy.datatypes.data.Data": true },
      "galaxy.datatypes.data.Text": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.data.Text": true,
      },
      "galaxy.datatypes.sequence.Fasta": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.sequence.Fasta": true,
      },
      "galaxy.datatypes.sequence.Fastq": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.sequence.Fastq": true,
      },
      "galaxy.datatypes.sequence.FastqSanger": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.sequence.Fastq": true,
        "galaxy.datatypes.sequence.FastqSanger": true,
      },
      "galaxy.datatypes.sequence.FastqSangerGz": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.binary.DynamicCompressedArchive": true,
        "galaxy.datatypes.sequence.FastqSangerGz": true,
      },
      "galaxy.datatypes.binary.Bam": {
        "galaxy.datatypes.data.Data": true,
        "galaxy.datatypes.binary.Bam": true,
      },
    },
  },
};

const BWA_TOOL = {
  id: "bwa_mem",
  name: "Map with BWA-MEM",
  version: "0.7.18",
  inputs: [
    {
      name: "reference_source",
      type: "conditional",
      test_param: {
        name: "selector",
        type: "select",
        value: "cached",
        options: [
          ["Built-in", "cached", true],
          ["History", "history", false],
        ],
      },
      cases: [
        {
          value: "cached",
          inputs: [
            {
              name: "ref_file",
              type: "select",
              is_dynamic: true,
              dynamic_options: { from_data_table: "bwa_mem_indexes" },
            },
          ],
        },
        {
          value: "history",
          inputs: [{ name: "ref_file", type: "data", extensions: ["fasta"] }],
        },
      ],
    },
    { name: "reads", type: "data", extensions: ["fastqsanger"], multiple: true },
  ],
};

afterEach(() => {
  setGalaxyTransport(null);
  setGalaxyOutputStore(null);
  resetShownPages();
  resetGalaxySchemaCaches();
});

describe("GALAXY_OP_POLICY preflight & schema cache (Review Focus #2)", () => {
  it("reuses cached tool schema across repeated run_tool calls (only 1 schema GET)", async () => {
    const seen = recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/tool_data/bwa_mem_indexes") {
        return json({
          name: "bwa_mem_indexes",
          model_class: "TabularToolDataTable",
          columns: ["value", "dbkey", "name", "path"],
          fields: [["hg38", "hg38", "Human hg38", "/idx/hg38"]],
        });
      }
      if (path === "/api/datasets/d1") {
        return json({
          id: "d1",
          state: "ok",
          file_size: 1024,
          extension: "fastqsanger",
          genome_build: "hg38",
        });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j1" }], outputs: [] });
      return json({ err_msg: "not found" }, 404);
    });

    const args = {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        reads: { src: "hda", id: "d1" },
      },
    };
    const ac = new AbortController();
    expect(await GALAXY_OP_POLICY.run_tool.check!(args, { signal: ac.signal })).toBeUndefined();
    expect(await GALAXY_OP_POLICY.run_tool.check!(args, { signal: ac.signal })).toBeUndefined();
    expect(seen.filter((s) => s.method === "GET" && s.path === "/api/tools/bwa_mem")).toHaveLength(
      1,
    );

    const r1 = await runOp("run_tool", args);
    const r2 = await runOp("run_tool", args);

    expect(r1.isError).toBe(false);
    expect(r2.isError).toBe(false);
    // Orbit's preflight schema fetch (`?io_details=true`, without galaxy-ops' `link_details=false`)
    // runs only once across all four calls; datatypes and tool_data are also fetched once.
    expect(
      seen.filter(
        (s) =>
          s.method === "GET" && s.path === "/api/tools/bwa_mem" && s.search === "?io_details=true",
      ),
    ).toHaveLength(1);
    expect(
      seen.filter((s) => s.method === "GET" && s.path === "/api/datatypes/types_and_mapping"),
    ).toHaveLength(1);
    expect(
      seen.filter((s) => s.method === "GET" && s.path === "/api/tool_data/bwa_mem_indexes"),
    ).toHaveLength(1);
  });

  it("invalidates caches on server/credential switch and fences late in-flight responses", async () => {
    let activeCreds = { url: "https://server-a.test", apiKey: "key-a" };
    let releaseServerA!: (resp: Response) => void;
    const serverAPending = new Promise<Response>((resolve) => {
      releaseServerA = resolve;
    });

    setGalaxyTransport({
      credentials: () => activeCreds,
      fetch: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/api/version") return json({});
        if (parsed.origin === "https://server-a.test" && parsed.pathname === "/api/tools/cat1") {
          return serverAPending;
        }
        if (parsed.origin === "https://server-b.test" && parsed.pathname === "/api/tools/cat1") {
          return json({
            id: "cat1",
            version: "2.0-b",
            inputs: [{ name: "input_b", type: "data" }],
          });
        }
        return json({}, 404);
      },
    });

    // Start fetch on server A while it hangs in flight.
    const inFlightA = fetchCachedToolSchema("cat1", undefined);
    // Switch credentials to server B before server A responds.
    activeCreds = { url: "https://server-b.test", apiKey: "key-b" };
    const resB = await fetchCachedToolSchema("cat1", undefined);
    expect(resB.entry?.resolvedVersion).toBe("2.0-b");

    // Now release the late server A response; it must NOT overwrite server B's cache.
    releaseServerA(
      json({
        id: "cat1",
        version: "1.0-a",
        inputs: [{ name: "input_a", type: "data" }],
      }),
    );
    await inFlightA;

    expect(sharedToolSchemaCache.get("https://server-a.test", "cat1")).toBeUndefined();
    expect(sharedToolSchemaCache.get("https://server-b.test", "cat1")?.resolvedVersion).toBe(
      "2.0-b",
    );
  });

  it("refetches once bypassing cache before refusing on a stale cached tool_data table", async () => {
    let tableFetchCount = 0;
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/tool_data/bwa_mem_indexes") {
        tableFetchCount++;
        // First response only has hg38; second (bypassCache refetch) has newly added mm39.
        const fields =
          tableFetchCount === 1
            ? [["hg38", "hg38", "Human", "/idx/hg38"]]
            : [
                ["hg38", "hg38", "Human", "/idx/hg38"],
                ["mm39", "mm39", "Mouse", "/idx/mm39"],
              ];
        return json({
          name: "bwa_mem_indexes",
          model_class: "TabularToolDataTable",
          columns: ["value", "dbkey", "name", "path"],
          fields,
        });
      }
      if (path === "/api/datasets/d1") {
        return json({
          id: "d1",
          state: "ok",
          file_size: 100,
          extension: "fastqsanger",
          genome_build: "hg38",
        });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j1" }], outputs: [] });
      return json({}, 404);
    });

    // Warm the cache with hg38.
    const warm = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        reads: { src: "hda", id: "d1" },
      },
    });
    expect(warm.isError).toBe(false);
    expect(tableFetchCount).toBe(1);

    // Request mm39: stale cache misses it, triggers 1 bypass-cache refetch, and succeeds!
    const fresh = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "mm39",
        reads: { src: "hda", id: "d1" },
      },
    });
    expect(fresh.isError).toBe(false);
    expect(tableFetchCount).toBe(2);
  });

  it("surfaces non-blocking dataset_empty warning and 403 tool_data checksSkipped via run_tool.around", async () => {
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/tool_data/bwa_mem_indexes") return json({ err_msg: "forbidden" }, 403);
      if (path === "/api/datasets/d_empty") {
        return json({
          id: "d_empty",
          state: "ok",
          file_size: 0,
          extension: "fastqsanger",
          genome_build: "hg38",
        });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j2" }], outputs: [] });
      return json({}, 404);
    });

    const result = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        reads: { src: "hda", id: "d_empty" },
      },
    });

    expect(result.isError).toBe(false);
    const env = result.structuredContent as unknown as Record<string, unknown>;
    expect(env.preflight_warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "dataset_empty" })]),
    );
    expect(env.preflight_skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ check: "tool_data" })]),
    );
    expect(String(env.message ?? "")).toContain("dataset_empty");
    expect(String(env.message ?? "")).toContain("bwa_mem_indexes");
  });

  it("caps unique dataset metadata fetches at 16 and records explicit checksSkipped for the rest", async () => {
    const fetchedIds: string[] = [];
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/tool_data/bwa_mem_indexes") {
        return json({
          name: "bwa_mem_indexes",
          model_class: "TabularToolDataTable",
          columns: ["value"],
          fields: [["hg38"]],
        });
      }
      const ds = path.match(/^\/api\/datasets\/(d\d+)$/);
      if (ds) {
        fetchedIds.push(ds[1]);
        return json({
          id: ds[1],
          state: "ok",
          file_size: 50,
          extension: "fastqsanger",
          genome_build: "hg38",
        });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j3" }], outputs: [] });
      return json({}, 404);
    });

    const values = Array.from({ length: 20 }, (_, i) => ({ src: "hda", id: `d${i + 1}` }));
    const result = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        reads: { values },
      },
    });

    expect(result.isError).toBe(false);
    expect(fetchedIds).toHaveLength(16);
    const env = result.structuredContent as unknown as {
      preflight_skipped?: Array<{ check: string; reason: string }>;
    };
    const capped = (env.preflight_skipped ?? []).filter(
      (s) => s.check === "dataset_metadata" && /cap/i.test(s.reason),
    );
    expect(capped).toHaveLength(4);
  });

  it("compacts oversized get_tool_details(io_details=true) with resolvable galaxy_read_output pointers", async () => {
    const hugeChoices = Array.from({ length: 400 }, (_, i) => [
      `Reference Genome Number ${i} with a very descriptive label string`,
      `ref_${i}`,
      i === 0,
    ]);
    const bigTool = {
      id: "huge_tool",
      name: "Huge Reference Tool",
      version: "3.1",
      description: "Tool with >12 KiB io_details",
      inputs: [
        {
          name: "ref",
          type: "select",
          is_dynamic: true,
          options: hugeChoices,
        },
        { name: "reads", type: "data", extensions: ["fastqsanger"] },
      ],
    };
    expect(new TextEncoder().encode(JSON.stringify(bigTool)).byteLength).toBeGreaterThan(12_000);

    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/huge_tool" && method === "GET") return json(bigTool);
      return json({}, 404);
    });

    const result = await runOp("get_tool_details", { tool_id: "huge_tool", io_details: true });
    expect(result.isError).toBe(false);
    const data = result.structuredContent.data as Record<string, unknown>;
    expect(typeof data.projected_schema).toBe("string");
    expect(typeof data.full_schema_output_id).toBe("string");
    expect(Array.isArray(data.truncated_choices_pointers)).toBe(true);

    const outputId = data.full_schema_output_id as string;
    const saved = galaxyOutputStore().get(outputId);
    expect(saved).toBeDefined();

    const firstPtr = (
      data.truncated_choices_pointers as Array<{
        key: string;
        pointer: string;
        totalChoices: number;
      }>
    )[0];
    expect(firstPtr.totalChoices).toBe(400);
    const inspected = inspectOutput(saved!, { outputId, pointer: firstPtr.pointer });
    expect(inspected.type).toBe("array");
    expect(inspected.totalItems).toBe(400);
  });

  it("attaches conditional branch map and outputId on get_tool_input_template when tool has conditionals", async () => {
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      return json({}, 404);
    });

    const result = await runOp("get_tool_input_template", { tool_id: "bwa_mem" });
    expect(result.isError).toBe(false);
    const data = result.structuredContent.data as Record<string, unknown>;
    expect(Array.isArray(data.conditional_branches)).toBe(true);
    expect((data.conditional_branches as unknown[]).length).toBeGreaterThan(0);
    expect(typeof data.full_schema_output_id).toBe("string");
    expect(galaxyOutputStore().get(data.full_schema_output_id as string)).toBeDefined();
  });

  it("rethrows cleanly when signal is aborted during preflight", async () => {
    setGalaxyTransport({
      credentials: CREDENTIALS,
      fetch: async (_url, init) => {
        if (init.signal?.aborted) throw init.signal.reason;
        return json(BWA_TOOL);
      },
    });
    const ac = new AbortController();
    ac.abort(new Error("deadline-abort"));
    await expect(
      GALAXY_OP_POLICY.run_tool.check!(
        { tool_id: "bwa_mem", inputs: { reads: { src: "hda", id: "d1" } } },
        { signal: ac.signal },
      ),
    ).rejects.toThrow("deadline-abort");
  });

  it("records a schema checksSkipped advisory via policy.around when schema fetch fails", async () => {
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") {
        return json({ err_msg: "upstream boom" }, 500);
      }
      if (path === "/api/tools" && method === "POST") {
        return json({ jobs: [{ id: "j_skip" }], outputs: [] });
      }
      return json({}, 404);
    });

    const result = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: { reads: { src: "hda", id: "d1" } },
    });

    expect(result.isError).toBe(false);
    const env = result.structuredContent as unknown as {
      preflight_skipped?: Array<{ check: string; reason: string }>;
      message?: string;
    };
    expect(env.preflight_skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ check: "schema" })]),
    );
    expect(String(env.message ?? "")).toContain("schema");
  });

  it("keeps oversized compacted get_tool_details envelope under 20 KiB spill and preserves full_schema_output_id", async () => {
    const hugeTool = {
      id: "massive_tool",
      name: "Massive Tool With Huge Description and Many Conditionals",
      version: "9.9",
      description: "D".repeat(25_000),
      inputs: [
        ...Array.from({ length: 40 }, (_, i) => ({
          name: `cond_${i}`,
          type: "conditional",
          test_param: {
            name: `sel_${i}`,
            type: "select",
            value: "a",
            options: Array.from({ length: 35 }, (__, j) => [`Opt ${j}`, `opt_${j}`, j === 0]),
          },
          cases: [
            { value: "a", inputs: [{ name: `p_a_${i}`, type: "text", value: "x" }] },
            { value: "b", inputs: [{ name: `p_b_${i}`, type: "text", value: "y" }] },
          ],
        })),
        ...Array.from({ length: 20 }, (_, i) => ({
          name: `rep_${i}`,
          type: "repeat",
          inputs: [{ name: `child_${i}`, type: "integer", value: 1 }],
        })),
      ],
    };

    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/massive_tool" && method === "GET") return json(hugeTool);
      return json({}, 404);
    });

    const result = await runOp("get_tool_details", { tool_id: "massive_tool", io_details: true });
    expect(result.isError).toBe(false);
    // Must not spill at the wrapper level (no details.galaxy.outputId from spillPreview).
    expect(result.details.galaxy.outputId).toBeUndefined();
    const data = result.structuredContent.data as Record<string, unknown>;
    expect(typeof data.full_schema_output_id).toBe("string");
    expect(typeof data.projected_schema).toBe("string");
    expect(new TextEncoder().encode(JSON.stringify(data)).byteLength).toBeLessThan(20 * 1024);
    expect(galaxyOutputStore().get(data.full_schema_output_id as string)).toBeDefined();
  });

  it("fails open with checksSkipped if credentials switch mid-check instead of mixing servers", async () => {
    let activeCreds = { url: "https://server-a.test", apiKey: "key-a" };
    let serverBDatasetCalls = 0;

    setGalaxyTransport({
      credentials: () => activeCreds,
      fetch: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/api/version") return json({});
        if (parsed.origin === "https://server-a.test" && parsed.pathname === "/api/tools/bwa_mem") {
          // Switch credentials to server B while the schema response is arriving!
          activeCreds = { url: "https://server-b.test", apiKey: "key-b" };
          return json(BWA_TOOL);
        }
        if (
          parsed.origin === "https://server-b.test" &&
          parsed.pathname.startsWith("/api/datasets/")
        ) {
          serverBDatasetCalls++;
          return json({ id: "d1", state: "error", extension: "bam" });
        }
        return json({}, 404);
      },
    });

    const args = {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "history",
        "reference_source|ref_file": { src: "hda", id: "ref1" },
        reads: { src: "hda", id: "d1" },
      },
    };
    const ac = new AbortController();
    const refusal = await GALAXY_OP_POLICY.run_tool.check!(args, { signal: ac.signal });
    expect(refusal).toBeUndefined();
    // Never issued dataset fetches against server B using server A's schema.
    expect(serverBDatasetCalls).toBe(0);

    const env = await GALAXY_OP_POLICY.run_tool.around!(
      async () => ({ success: true, data: { jobs: [] }, message: "Started" }),
      args,
      { signal: ac.signal },
    );
    expect((env as Record<string, unknown>).preflight_skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: "schema", reason: expect.stringMatching(/credentials/i) }),
      ]),
    );
  });

  it("treats multi-column tool_data tables without a `value` column as unavailable instead of guessing index 0", async () => {
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/tool_data/bwa_mem_indexes") {
        // Multi-column table without a "value" column: index 0 is "unique_build_id", not guaranteed value.
        return json({
          name: "bwa_mem_indexes",
          model_class: "TabularToolDataTable",
          columns: ["unique_build_id", "dbkey", "name", "path"],
          fields: [["other_id", "hg38", "Human hg38", "/idx/hg38"]],
        });
      }
      if (path === "/api/datasets/d1") {
        return json({
          id: "d1",
          state: "ok",
          file_size: 100,
          extension: "fastqsanger",
          genome_build: "hg38",
        });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j_ambig" }], outputs: [] });
      return json({}, 404);
    });

    const result = await runOp("run_tool", {
      tool_id: "bwa_mem",
      history_id: "h1",
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        reads: { src: "hda", id: "d1" },
      },
    });

    // Must fail open with checksSkipped (ambiguous_value_column), NOT falsely refuse!
    expect(result.isError).toBe(false);
    const env = result.structuredContent as unknown as {
      preflight_skipped?: Array<{ check: string; reason: string }>;
    };
    expect(env.preflight_skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          check: "tool_data",
          reason: expect.stringMatching(/ambiguous_value_column/),
        }),
      ]),
    );
  });

  it("does not skip dataset/datatype checks when an unknown param type subkey is present (SF2)", async () => {
    const unknownTypeTool = {
      id: "future_tool",
      version: "1.0",
      inputs: [
        { name: "custom_future", type: "custom_future_container", optional: true },
        { name: "reads", type: "data", extensions: ["fastqsanger"] },
      ],
    };

    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/future_tool" && method === "GET") return json(unknownTypeTool);
      if (path === "/api/datatypes/types_and_mapping") return json(DATATYPES_RESPONSE);
      if (path === "/api/datatypes/converters") return json([]);
      if (path === "/api/datasets/d_err") {
        return json({ id: "d_err", state: "error", file_size: 100, extension: "fastqsanger" });
      }
      if (path === "/api/tools" && method === "POST")
        return json({ jobs: [{ id: "j1" }], outputs: [] });
      return json({}, 404);
    });

    const result = await runOp("run_tool", {
      tool_id: "future_tool",
      history_id: "h1",
      inputs: {
        "custom_future|sub": "val",
        reads: { src: "hda", id: "d_err" },
      },
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.message).toContain("dataset_state");
    expect(result.structuredContent.message).toContain("d_err");
  });

  it("caps conditional_branches on get_tool_input_template so massive tools stay bounded (SF3)", async () => {
    const hugeCondsTool = {
      id: "huge_conds_tpl",
      name: "Huge Conditionals",
      version: "1.0",
      inputs: Array.from({ length: 40 }, (_, i) => ({
        name: `cond_${i}`,
        type: "conditional",
        test_param: {
          name: `sel_${i}`,
          type: "select",
          value: "a",
          options: [
            ["A", "a", true],
            ["B", "b", false],
          ],
        },
        cases: [
          { value: "a", inputs: [{ name: `p_a_${i}`, type: "text", value: "x" }] },
          { value: "b", inputs: [{ name: `p_b_${i}`, type: "text", value: "y" }] },
        ],
      })),
    };

    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/huge_conds_tpl" && method === "GET") return json(hugeCondsTool);
      return json({}, 404);
    });

    const result = await runOp("get_tool_input_template", { tool_id: "huge_conds_tpl" });
    expect(result.isError).toBe(false);
    const data = result.structuredContent.data as Record<string, unknown>;
    expect(Array.isArray(data.conditional_branches)).toBe(true);
    expect(
      new TextEncoder().encode(JSON.stringify(data.conditional_branches)).byteLength,
    ).toBeLessThanOrEqual(2_500);
    expect(typeof data.conditional_branches_omitted).toBe("number");
    expect(data.conditional_branches_omitted as number).toBeGreaterThan(0);
    expect(typeof data.full_schema_output_id).toBe("string");
    expect(String(data.conditional_branches_pointer_hint ?? "")).toContain(
      data.full_schema_output_id as string,
    );
  });

  it("refetches once on stale cached tool schema and datatype graph (both allow-on-recover and refuse-on-persist without looping)", async () => {
    // 1) Stale cached schema: first lacks `new_param`, refetch adds it -> allows in 2 GETs.
    let schemaGets = 0;
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/evolve_tool" && method === "GET") {
        schemaGets++;
        return json({
          id: "evolve_tool",
          version: "1.0",
          inputs:
            schemaGets === 1
              ? [{ name: "old_param", type: "text" }]
              : [
                  { name: "old_param", type: "text" },
                  { name: "new_param", type: "text" },
                ],
        });
      }
      return json({}, 404);
    });

    const ac = new AbortController();
    // Warm schema cache.
    expect(
      await GALAXY_OP_POLICY.run_tool.check!(
        { tool_id: "evolve_tool", inputs: { old_param: "ok" } },
        { signal: ac.signal },
      ),
    ).toBeUndefined();
    expect(schemaGets).toBe(1);

    // `new_param` misses cached schema -> triggers 1 bypass-cache refetch -> now passes!
    expect(
      await GALAXY_OP_POLICY.run_tool.check!(
        { tool_id: "evolve_tool", inputs: { new_param: "ok" } },
        { signal: ac.signal },
      ),
    ).toBeUndefined();
    expect(schemaGets).toBe(2);

    // Still-invalid key misses cached schema -> triggers 1 bypass-cache refetch -> refuses cleanly (no infinite loop).
    const refused = await GALAXY_OP_POLICY.run_tool.check!(
      { tool_id: "evolve_tool", inputs: { still_bogus: "x" } },
      { signal: ac.signal },
    );
    expect(refused).toMatch(/no input at "still_bogus"/);
    expect(schemaGets).toBe(3);

    // 2) Stale cached datatype graph: first lacks converter `fastqsanger.gz -> fastqsanger`, refetch adds it.
    resetGalaxySchemaCaches();
    let converterGets = 0;
    let dtGets = 0;
    recordGalaxy(({ method, path }) => {
      if (path === "/api/tools/bwa_mem" && method === "GET") return json(BWA_TOOL);
      if (path === "/api/datatypes/types_and_mapping") {
        dtGets++;
        return json(DATATYPES_RESPONSE);
      }
      if (path === "/api/datatypes/converters") {
        converterGets++;
        return json(
          converterGets === 1 ? [] : [{ source: "fastqsanger.gz", target: "fastqsanger" }],
        );
      }
      if (path === "/api/datasets/d_ok") {
        return json({ id: "d_ok", state: "ok", file_size: 100, extension: "fastqsanger" });
      }
      if (path === "/api/datasets/d_gz") {
        return json({ id: "d_gz", state: "ok", file_size: 100, extension: "fastqsanger.gz" });
      }
      if (path === "/api/datasets/d_bam") {
        return json({ id: "d_bam", state: "ok", file_size: 100, extension: "bam" });
      }
      return json({}, 404);
    });

    // Warm datatype cache (converters=[]).
    expect(
      await GALAXY_OP_POLICY.run_tool.check!(
        {
          tool_id: "bwa_mem",
          inputs: { "reference_source|selector": "history", reads: { src: "hda", id: "d_ok" } },
        },
        { signal: ac.signal },
      ),
    ).toBeUndefined();
    expect(dtGets).toBe(1);
    expect(converterGets).toBe(1);

    // fastqsanger.gz fails cached graph -> triggers 1 bypass-cache refetch -> succeeds!
    expect(
      await GALAXY_OP_POLICY.run_tool.check!(
        {
          tool_id: "bwa_mem",
          inputs: { "reference_source|selector": "history", reads: { src: "hda", id: "d_gz" } },
        },
        { signal: ac.signal },
      ),
    ).toBeUndefined();
    expect(dtGets).toBe(2);
    expect(converterGets).toBe(2);

    // bam still fails after 1 bypass-cache refetch -> refuses cleanly (<= 1 extra fetch).
    const dtRefused = await GALAXY_OP_POLICY.run_tool.check!(
      {
        tool_id: "bwa_mem",
        inputs: { "reference_source|selector": "history", reads: { src: "hda", id: "d_bam" } },
      },
      { signal: ac.signal },
    );
    expect(dtRefused).toContain("datatype_mismatch");
    expect(dtGets).toBe(3);
  });

  it("resolves ldda and hdca metadata through fetchInputDatasetFacts", async () => {
    const seen = recordGalaxy(({ path, search }) => {
      if (path === "/api/datasets/lib1" && search === "?hda_ldda=ldda") {
        return json({
          id: "lib1",
          state: "ok",
          deleted: false,
          purged: false,
          file_size: 4096,
          extension: "fasta",
          genome_build: "hg38",
        });
      }
      if (path === "/api/dataset_collections/col1" && search === "?instance_type=history") {
        return json({
          id: "col1",
          deleted: false,
          collection_type: "list:paired",
          element_count: 6,
          elements_datatypes: ["fastqsanger"],
          elements_states: { ok: 5, error: 1 },
        });
      }
      return json({}, 404);
    });

    const { datasets, skipped } = await fetchInputDatasetFacts([
      { key: "ref", src: "ldda", id: "lib1" },
      { key: "reads", src: "hdca", id: "col1" },
    ]);
    expect(skipped).toEqual([]);
    expect(seen.map((s) => `${s.path}${s.search}`).sort()).toEqual([
      "/api/dataset_collections/col1?instance_type=history",
      "/api/datasets/lib1?hda_ldda=ldda",
    ]);
    expect(datasets.get("ldda:lib1")).toEqual({
      id: "lib1",
      src: "ldda",
      state: "ok",
      deleted: false,
      purged: false,
      fileSize: 4096,
      ext: "fasta",
      dbkey: "hg38",
    });
    expect(datasets.get("hdca:col1")).toEqual({
      id: "col1",
      src: "hdca",
      collectionType: "list:paired",
      deleted: false,
      elementCount: 6,
      elementDatatypes: ["fastqsanger"],
      elementErrorCount: 1,
    });
  });
});
