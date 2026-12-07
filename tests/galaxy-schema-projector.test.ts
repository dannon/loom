import { describe, expect, it } from "vitest";
import {
  ToolSchemaCache,
  formatCompactSchemaProjection,
  matchesSchemaKey,
  normalizeToolInputs,
  projectToolSchema,
  sliceSchemaForKeys,
} from "../extensions/orbit/galaxy-schema-projector";

/** Resolve an RFC 6901 JSON Pointer against an arbitrary JSON value. */
function resolveJsonPointer(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) throw new Error(`Invalid pointer: ${pointer}`);
  let cur: unknown = root;
  for (const rawPart of pointer.slice(1).split("/")) {
    const part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object" || !(part in cur)) {
      throw new Error(`Pointer ${pointer} failed at segment ${part}`);
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** Realistic Galaxy `GET /api/tools/{id}?io_details=true` fixture covering Review Focus #1. */
const COMPLEX_TOOL = {
  id: "toolshed.g2.bx.psu.edu/repos/devteam/bwa/bwa_mem/0.7.18+galaxy1",
  name: "Map with BWA-MEM",
  version: "0.7.18+galaxy1",
  inputs: [
    {
      name: "reference_source",
      type: "conditional",
      test_param: {
        name: "reference_source_selector",
        type: "select",
        value: "cached",
        optional: false,
        options: [
          ["Use a built-in genome index", "cached", true],
          ["Use a genome from history", "history", false],
          ["Custom mode", "custom", false],
        ],
      },
      cases: [
        {
          value: "cached",
          inputs: [
            {
              name: "ref_file",
              type: "select",
              label: "Using reference genome",
              optional: false,
              is_dynamic: true,
              options: Array.from({ length: 40 }, (_, i) => [
                `Genome ${i} (g${i})`,
                `g${i}`,
                i === 0,
              ]),
              dynamic_options: {
                from_data_table: "bwa_mem_indexes",
                filters: [{ type: "data_meta", ref: "fastq_input|fastq_input1", key: "dbkey" }],
              },
            },
          ],
        },
        {
          value: "history",
          inputs: [
            {
              name: "ref_file",
              type: "data",
              label: "Select reference genome",
              optional: false,
              extensions: ["fasta"],
              multiple: false,
            },
          ],
        },
        {
          value: "custom",
          inputs: [
            {
              name: "nested_flag",
              type: "conditional",
              test_param: {
                name: "enable_extra",
                type: "boolean",
                value: false,
                truevalue: "yes_extra",
                falsevalue: "no_extra",
                optional: false,
              },
              cases: [
                {
                  value: "true",
                  inputs: [{ name: "extra_param", type: "text", optional: false, value: "" }],
                },
                {
                  value: "false",
                  inputs: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: "fastq_input",
      type: "conditional",
      test_param: {
        name: "fastq_input_selector",
        type: "select",
        value: "paired",
        options: [
          ["Single", "single", false],
          ["Paired", "paired", true],
          ["Paired Collection", "paired_collection", false],
        ],
      },
      cases: [
        {
          value: "single",
          inputs: [
            {
              name: "fastq_input1",
              type: "data",
              extensions: ["fastqsanger", "fastqsanger.gz"],
              optional: false,
            },
          ],
        },
        {
          value: "paired",
          inputs: [
            {
              name: "fastq_input1",
              type: "data",
              extensions: ["fastqsanger", "fastqsanger.gz"],
              optional: false,
            },
            {
              name: "fastq_input2",
              type: "data",
              extensions: ["fastqsanger", "fastqsanger.gz"],
              optional: false,
            },
          ],
        },
        {
          value: "paired_collection",
          inputs: [
            {
              name: "fastq_input1",
              type: "data_collection",
              collection_types: ["paired"],
              extensions: ["fastqsanger", "fastqsanger.gz"],
              optional: false,
            },
          ],
        },
      ],
    },
    {
      name: "outer_rep",
      type: "repeat",
      inputs: [
        { name: "label", type: "text", optional: true },
        {
          name: "inner_rep",
          type: "repeat",
          inputs: [{ name: "x", type: "integer", optional: false, value: 1 }],
        },
      ],
    },
    {
      name: "adv",
      type: "section",
      inputs: [{ name: "threads", type: "integer", optional: true, value: 4 }],
    },
    {
      name: "future_widget",
      type: "custom_future_param",
      optional: true,
    },
  ],
};

describe("projectToolSchema (Review Focus #1)", () => {
  it("projects nested conditionals, sibling key reuse, repeats, dynamic data tables, and unknown param types with valid JSON Pointers", () => {
    const projected = projectToolSchema(COMPLEX_TOOL);

    expect(projected.toolId).toBe(COMPLEX_TOOL.id);
    expect(projected.toolVersion).toBe("0.7.18+galaxy1");
    expect(projected.name).toBe("Map with BWA-MEM");
    expect(projected.hasDynamicOptions).toBe(true);
    expect(projected.unknownParamTypes).toEqual(["custom_future_param"]);

    // Every branch key AND the unknown param type's key appear in allLegacyKeys.
    expect(projected.allLegacyKeys).toEqual(
      expect.arrayContaining([
        "reference_source|reference_source_selector",
        "reference_source|ref_file",
        "reference_source|nested_flag|enable_extra",
        "reference_source|nested_flag|extra_param",
        "fastq_input|fastq_input_selector",
        "fastq_input|fastq_input1",
        "fastq_input|fastq_input2",
        "outer_rep_0|label",
        "outer_rep_0|inner_rep_0|x",
        "adv|threads",
        "future_widget",
      ]),
    );

    // Sibling cases reusing `reference_source|ref_file` produce distinct ProjectedParam entries.
    const refFileParams = projected.params.filter((p) => p.key === "reference_source|ref_file");
    expect(refFileParams).toHaveLength(2);
    const cachedRef = refFileParams.find((p) => p.type === "select")!;
    const historyRef = refFileParams.find((p) => p.type === "data")!;
    expect(cachedRef.dataTable).toBe("bwa_mem_indexes");
    expect(cachedRef.dbkeyFilter).toBe(true);
    expect(cachedRef.isDynamic).toBe(true);
    expect(cachedRef.choices).toHaveLength(25);
    expect(cachedRef.choicesTruncated).toBe(true);
    expect(cachedRef.totalChoices).toBe(40);
    expect(cachedRef.branchCondition).toEqual([
      { key: "reference_source|reference_source_selector", value: "cached" },
    ]);
    expect(historyRef.accepts).toEqual(["fasta"]);
    expect(historyRef.branchCondition).toEqual([
      { key: "reference_source|reference_source_selector", value: "history" },
    ]);

    // Nested conditional preserves the full chain of branchConditions.
    const extraParam = projected.params.find(
      (p) => p.key === "reference_source|nested_flag|extra_param",
    )!;
    expect(extraParam.branchCondition).toEqual([
      { key: "reference_source|reference_source_selector", value: "custom" },
      { key: "reference_source|nested_flag|enable_extra", value: "true" },
    ]);

    // Repeats record nested flag cleanly.
    const outerRep = projected.repeats.find((r) => r.key === "outer_rep")!;
    const innerRep = projected.repeats.find((r) => r.key === "outer_rep_0|inner_rep")!;
    expect(outerRep.nested).toBe(false);
    expect(innerRep.nested).toBe(true);

    // Truncated choices pointers are recorded and resolve in the raw fixture.
    expect(projected.truncatedChoicesPointers).toHaveLength(1);
    expect(projected.truncatedChoicesPointers[0]).toMatchObject({
      key: "reference_source|ref_file",
      totalChoices: 40,
    });

    // EVERY JSON Pointer across params, conditionals, cases, repeats, and truncated choices resolves.
    for (const p of projected.params) {
      expect(resolveJsonPointer(COMPLEX_TOOL, p.pointer)).toBeDefined();
    }
    for (const c of projected.conditionals) {
      expect(resolveJsonPointer(COMPLEX_TOOL, c.pointer)).toBeDefined();
      for (const kase of c.cases) {
        expect(resolveJsonPointer(COMPLEX_TOOL, kase.pointer)).toBeDefined();
      }
    }
    for (const r of projected.repeats) {
      expect(resolveJsonPointer(COMPLEX_TOOL, r.pointer)).toBeDefined();
    }
    for (const t of projected.truncatedChoicesPointers) {
      expect(Array.isArray(resolveJsonPointer(COMPLEX_TOOL, t.pointer))).toBe(true);
    }
  });
});

describe("matchesSchemaKey", () => {
  const projected = projectToolSchema(COMPLEX_TOOL);

  it("matches top-level, conditional, arbitrary repeat indices, nested repeats, and unknown param types", () => {
    expect(matchesSchemaKey(projected, "future_widget").matched).toBe(true);
    expect(matchesSchemaKey(projected, "adv|threads").matched).toBe(true);
    expect(matchesSchemaKey(projected, "outer_rep_0|label").matched).toBe(true);
    expect(matchesSchemaKey(projected, "outer_rep_2|label").matched).toBe(true);
    expect(matchesSchemaKey(projected, "outer_rep_1|inner_rep_0|x").matched).toBe(true);
    expect(matchesSchemaKey(projected, "outer_rep_12|inner_rep_4|x").matched).toBe(true);
    expect(matchesSchemaKey(projected, "outer_rep_abc|label").matched).toBe(false);
    expect(matchesSchemaKey(projected, "nonexistent_param").matched).toBe(false);
  });

  it("respects boolean and select conditional discriminators when checking branch activity", () => {
    // Boolean discriminator true vs false
    const active = matchesSchemaKey(projected, "reference_source|nested_flag|extra_param", {
      "reference_source|reference_source_selector": "custom",
      "reference_source|nested_flag|enable_extra": true,
    });
    expect(active.matched).toBe(true);
    expect(active.inactiveBranchHint).toBeUndefined();

    const inactive = matchesSchemaKey(projected, "reference_source|nested_flag|extra_param", {
      "reference_source|reference_source_selector": "custom",
      "reference_source|nested_flag|enable_extra": false,
    });
    expect(inactive.matched).toBe(true);
    expect(inactive.inactiveBranchHint).toMatch(/enable_extra/);

    // Sibling key reuse resolves to the active case's param only
    const histRef = matchesSchemaKey(projected, "reference_source|ref_file", {
      "reference_source|reference_source_selector": "history",
    });
    expect(histRef.matched).toBe(true);
    expect(histRef.inactiveBranchHint).toBeUndefined();
    expect(histRef.params).toHaveLength(1);
    expect(histRef.params[0].type).toBe("data");
  });

  it("distinguishes sibling nested conditionals that share the same discriminatorKey", () => {
    const siblingNestedTool = {
      id: "sibling_cond_tool",
      version: "1.0",
      inputs: [
        {
          name: "cond",
          type: "conditional",
          test_param: { name: "which", type: "select", value: "A" },
          cases: [
            {
              value: "A",
              inputs: [
                {
                  name: "nested",
                  type: "conditional",
                  test_param: { name: "mode", type: "select", value: "fast" },
                  cases: [
                    { value: "fast", inputs: [{ name: "a_fast_opt", type: "integer", value: 1 }] },
                    { value: "slow", inputs: [{ name: "a_slow_opt", type: "integer", value: 2 }] },
                  ],
                },
              ],
            },
            {
              value: "B",
              inputs: [
                {
                  name: "nested",
                  type: "conditional",
                  test_param: { name: "mode", type: "select", value: "slow" },
                  cases: [
                    { value: "fast", inputs: [{ name: "b_fast_opt", type: "integer", value: 3 }] },
                    { value: "slow", inputs: [{ name: "b_slow_opt", type: "integer", value: 4 }] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const schema = projectToolSchema(siblingNestedTool);

    // Branch A's nested default is "fast" (even though branch B's sibling has default "slow").
    const aFast = matchesSchemaKey(schema, "cond|nested|a_fast_opt", {
      "cond|which": "A",
    });
    expect(aFast.matched).toBe(true);
    expect(aFast.inactiveBranchHint).toBeUndefined();

    // Branch A's "slow" param is inactive when nested selector is omitted (default is "fast").
    const aSlow = matchesSchemaKey(schema, "cond|nested|a_slow_opt", {
      "cond|which": "A",
    });
    expect(aSlow.matched).toBe(true);
    expect(aSlow.inactiveBranchHint).toMatch(/cond\|nested\|mode/);
  });

  it("handles conditional nested inside a repeat and custom boolean truevalue/falsevalue discriminators", () => {
    const repeatCondTool = {
      id: "repeat_cond_tool",
      version: "1.0",
      inputs: [
        {
          name: "samples",
          type: "repeat",
          inputs: [
            {
              name: "trim",
              type: "conditional",
              test_param: {
                name: "enable",
                type: "boolean",
                value: false,
                truevalue: "yes_trim",
                falsevalue: "no_trim",
              },
              cases: [
                { value: "yes_trim", inputs: [{ name: "min_len", type: "integer", value: 20 }] },
                { value: "no_trim", inputs: [] },
              ],
            },
          ],
        },
      ],
    };
    const schema = projectToolSchema(repeatCondTool);

    // Repeat index 1 enables trimming via boolean true matching truevalue "yes_trim".
    const active = matchesSchemaKey(schema, "samples_1|trim|min_len", {
      "samples_1|trim|enable": true,
    });
    expect(active.matched).toBe(true);
    expect(active.inactiveBranchHint).toBeUndefined();

    // Repeat index 2 passes custom falsevalue "no_trim" -> inactive.
    const inactive = matchesSchemaKey(schema, "samples_2|trim|min_len", {
      "samples_2|trim|enable": "no_trim",
    });
    expect(inactive.matched).toBe(true);
    expect(inactive.inactiveBranchHint).toMatch(/samples_2\|trim\|enable/);

    // Custom truevalue string also matches.
    const activeCustom = matchesSchemaKey(schema, "samples_3|trim|min_len", {
      "samples_3|trim|enable": "yes_trim",
    });
    expect(activeCustom.matched).toBe(true);
    expect(activeCustom.inactiveBranchHint).toBeUndefined();
  });

  it("treats raw value: null on conditional test_param as unset, falling back to checked/selectedDefault and never matching literal 'null'", () => {
    const nullDefaultsTool = {
      id: "null_defaults_tool",
      version: "1.0",
      inputs: [
        {
          name: "sel_with_selected",
          type: "conditional",
          test_param: {
            name: "pick",
            type: "select",
            value: null,
            options: [
              ["First", "first", false],
              ["Second", "second", true],
            ],
          },
          cases: [
            { value: "first", inputs: [{ name: "f_opt", type: "text" }] },
            { value: "second", inputs: [{ name: "s_opt", type: "text" }] },
          ],
        },
        {
          name: "sel_no_selected",
          type: "conditional",
          test_param: {
            name: "pick",
            type: "select",
            value: null,
            options: [
              ["Alpha", "alpha", false],
              ["Beta", "beta", false],
            ],
          },
          cases: [
            { value: "alpha", inputs: [{ name: "a_opt", type: "text" }] },
            { value: "beta", inputs: [{ name: "b_opt", type: "text" }] },
          ],
        },
        {
          name: "bool_checked",
          type: "conditional",
          test_param: { name: "flag", type: "boolean", value: null, checked: true },
          cases: [
            { value: "true", inputs: [{ name: "on_opt", type: "text" }] },
            { value: "false", inputs: [{ name: "off_opt", type: "text" }] },
          ],
        },
        {
          name: "bool_unchecked",
          type: "conditional",
          test_param: { name: "flag", type: "boolean", value: null },
          cases: [
            { value: "true", inputs: [{ name: "u_on", type: "text" }] },
            { value: "false", inputs: [{ name: "u_off", type: "text" }] },
          ],
        },
      ],
    };
    const schema = projectToolSchema(nullDefaultsTool);

    // Select with value: null falls back to selected: true option ("second").
    expect(schema.conditionals.find((c) => c.key === "sel_with_selected")?.defaultValue).toBe(
      "second",
    );
    expect(
      matchesSchemaKey(schema, "sel_with_selected|s_opt", {}).inactiveBranchHint,
    ).toBeUndefined();

    // Select with value: null and no selected option has undefined default -> fail-open (no false inactive refusal).
    expect(
      schema.conditionals.find((c) => c.key === "sel_no_selected")?.defaultValue,
    ).toBeUndefined();
    expect(
      matchesSchemaKey(schema, "sel_no_selected|a_opt", {}).inactiveBranchHint,
    ).toBeUndefined();

    // Boolean with value: null and checked: true falls back to true.
    expect(schema.conditionals.find((c) => c.key === "bool_checked")?.defaultValue).toBe(true);
    expect(matchesSchemaKey(schema, "bool_checked|on_opt", {}).inactiveBranchHint).toBeUndefined();

    // Boolean with value: null and no checked has undefined default -> fail-open.
    expect(
      schema.conditionals.find((c) => c.key === "bool_unchecked")?.defaultValue,
    ).toBeUndefined();
    expect(matchesSchemaKey(schema, "bool_unchecked|u_on", {}).inactiveBranchHint).toBeUndefined();
  });
});

describe("normalizeToolInputs", () => {
  const projected = projectToolSchema(COMPLEX_TOOL);

  it("flattens nested sections, conditionals, and repeat arrays without mutating caller input", () => {
    const rawInputs = {
      fastq_input: {
        fastq_input_selector: "paired",
        fastq_input1: { src: "hda", id: "d1" },
        fastq_input2: { src: "hda", id: "d2" },
      },
      outer_rep: [
        { label: "first", inner_rep: [{ x: 10 }, { x: 20 }] },
        { label: "second", inner_rep: [{ x: 30 }] },
      ],
      adv: { threads: 8 },
    };
    const snapshot = structuredClone(rawInputs);
    const { flat, conflicts } = normalizeToolInputs(rawInputs, projected);

    expect(rawInputs).toEqual(snapshot);
    expect(conflicts).toEqual([]);
    expect(flat).toEqual({
      "fastq_input|fastq_input_selector": "paired",
      "fastq_input|fastq_input1": { src: "hda", id: "d1" },
      "fastq_input|fastq_input2": { src: "hda", id: "d2" },
      "outer_rep_0|label": "first",
      "outer_rep_0|inner_rep_0|x": 10,
      "outer_rep_0|inner_rep_1|x": 20,
      "outer_rep_1|label": "second",
      "outer_rep_1|inner_rep_0|x": 30,
      "adv|threads": 8,
    });
  });

  it("reports explicit conflicts when flat and nested inputs disagree on the same logical key", () => {
    const { conflicts } = normalizeToolInputs(
      {
        "fastq_input|fastq_input_selector": "single",
        fastq_input: { fastq_input_selector: "paired" },
        "outer_rep_0|label": "flat_val",
        outer_rep: [{ label: "nested_val" }],
      },
      projected,
    );
    expect(conflicts.map((c) => c.key).sort()).toEqual([
      "fastq_input|fastq_input_selector",
      "outer_rep_0|label",
    ]);
  });

  it("flattens a nested section/conditional containing a repeat named `values` instead of mistaking it for a dataset wrapper", () => {
    const repeatNamedValuesTool = {
      id: "repeat_values_tool",
      version: "1.0",
      inputs: [
        {
          name: "cfg",
          type: "section",
          inputs: [
            {
              name: "values",
              type: "repeat",
              inputs: [{ name: "score", type: "integer", value: 1 }],
            },
          ],
        },
      ],
    };
    const schema = projectToolSchema(repeatNamedValuesTool);
    const { flat, conflicts } = normalizeToolInputs(
      {
        cfg: {
          values: [{ score: 10 }, { score: 20 }],
        },
      },
      schema,
    );
    expect(conflicts).toEqual([]);
    expect(flat).toEqual({
      "cfg|values_0|score": 10,
      "cfg|values_1|score": 20,
    });
  });

  it("skips __current_case__ and __index__ inside nested conditionals/repeats and preserves linked/product batch wrappers", () => {
    const nestedWithBatch = {
      id: "nested_batch_tool",
      version: "1.0",
      inputs: [
        {
          name: "cond",
          type: "conditional",
          test_param: { name: "mode", type: "select", value: "paired" },
          cases: [
            {
              value: "paired",
              inputs: [
                { name: "reads", type: "data", extensions: ["fastqsanger"] },
                { name: "mates", type: "data", extensions: ["fastqsanger"] },
              ],
            },
          ],
        },
        {
          name: "rep",
          type: "repeat",
          inputs: [{ name: "label", type: "text" }],
        },
      ],
    };
    const schema = projectToolSchema(nestedWithBatch);
    const linkedBatch = {
      batch: true,
      linked: false,
      values: [
        { src: "hda", id: "d1" },
        { src: "hda", id: "d2" },
      ],
    };
    const productBatch = {
      batch: true,
      product: true,
      values: [{ src: "hda", id: "d3" }],
    };

    const { flat, conflicts } = normalizeToolInputs(
      {
        cond: {
          __current_case__: 0,
          mode: "paired",
          reads: linkedBatch,
          mates: productBatch,
        },
        rep: [{ __index__: 0, label: "s1" }],
      },
      schema,
    );
    expect(conflicts).toEqual([]);
    expect(flat).toEqual({
      "cond|mode": "paired",
      "cond|reads": linkedBatch,
      "cond|mates": productBatch,
      "rep_0|label": "s1",
    });
  });
});

describe("sliceSchemaForKeys", () => {
  const projected = projectToolSchema(COMPLEX_TOOL);

  it("returns nearest keys, inactive branch hints, and only relevant conditionals", () => {
    const slice = sliceSchemaForKeys(
      projected,
      ["fastq_input|fastq_input_2", "fastq_input|fastq_input2"],
      { "fastq_input|fastq_input_selector": "single" },
    );
    expect(slice.invalidKeys).toEqual(["fastq_input|fastq_input_2", "fastq_input|fastq_input2"]);
    const typo = slice.suggestions.find((s) => s.provided === "fastq_input|fastq_input_2")!;
    expect(typo.nearest.length).toBeLessThanOrEqual(3);
    expect(typo.nearest).toContain("fastq_input|fastq_input2");

    const inactive = slice.suggestions.find((s) => s.provided === "fastq_input|fastq_input2")!;
    expect(inactive.inactiveBranchHint).toMatch(/fastq_input_selector/);
    expect(slice.relevantConditionals.map((c) => c.key)).toContain("fastq_input");
  });
});

describe("formatCompactSchemaProjection", () => {
  const projected = projectToolSchema(COMPLEX_TOOL);

  it("formats compact projection within default budget and signals explicit overflow under tight maxBytes", () => {
    const full = formatCompactSchemaProjection(projected, { outputId: "out-123" });
    expect(full.overflowed).toBe(false);
    expect(full.omittedParamCount).toBe(0);
    expect(full.text).toContain("reference_source|ref_file");
    expect(full.text).toContain("out-123");

    const tight = formatCompactSchemaProjection(projected, {
      outputId: "out-123",
      maxBytes: 420,
    });
    expect(tight.overflowed).toBe(true);
    expect(tight.omittedParamCount).toBeGreaterThan(0);
    expect(new TextEncoder().encode(tight.text).byteLength).toBeLessThanOrEqual(420);
    expect(tight.text).toContain("out-123");
    expect(tight.text).toContain("/inputs");
  });
});

describe("ToolSchemaCache", () => {
  it("hits on requestedVersion != resolvedVersion alias, enforces dynamic and latest TTLs, and isolates servers", () => {
    let clock = 1_000_000;
    const cache = new ToolSchemaCache({
      maxEntries: 3,
      latestTtlMs: 5 * 60_000,
      dynamicTtlMs: 2 * 60_000,
      now: () => clock,
    });

    const staticProjected = projectToolSchema({
      id: "cat1",
      version: "1.0.2",
      inputs: [{ name: "input1", type: "data" }],
    });
    cache.set({
      serverUrl: "https://server-a.org",
      toolId: "cat1",
      requestedVersion: "1.0",
      resolvedVersion: "1.0.2",
      raw: { id: "cat1", version: "1.0.2", inputs: [] },
      projected: staticProjected,
      cachedAtMs: clock,
      isLatestAlias: false,
      hasDynamicOptions: false,
    });

    // Alias hit on requestedVersion != resolvedVersion and exact hit on resolvedVersion.
    expect(cache.get("https://server-a.org", "cat1", "1.0")?.resolvedVersion).toBe("1.0.2");
    expect(cache.get("https://server-a.org", "cat1", "1.0.2")?.resolvedVersion).toBe("1.0.2");
    // Isolated by serverUrl.
    expect(cache.get("https://server-b.org", "cat1", "1.0")).toBeUndefined();

    // Latest alias entry.
    cache.set({
      serverUrl: "https://server-a.org",
      toolId: "head1",
      resolvedVersion: "2.0",
      raw: { id: "head1", version: "2.0", inputs: [] },
      projected: projectToolSchema({ id: "head1", version: "2.0", inputs: [] }),
      cachedAtMs: clock,
      isLatestAlias: true,
      hasDynamicOptions: false,
    });
    expect(cache.get("https://server-a.org", "head1")?.resolvedVersion).toBe("2.0");

    // Dynamic options entry (even with pinned version) expires after dynamicTtlMs.
    const dynProjected = projectToolSchema(COMPLEX_TOOL);
    cache.set({
      serverUrl: "https://server-a.org",
      toolId: COMPLEX_TOOL.id,
      requestedVersion: "0.7.18+galaxy1",
      resolvedVersion: "0.7.18+galaxy1",
      raw: COMPLEX_TOOL as unknown as Record<string, unknown>,
      projected: dynProjected,
      cachedAtMs: clock,
      isLatestAlias: false,
      hasDynamicOptions: true,
    });
    expect(cache.get("https://server-a.org", COMPLEX_TOOL.id, "0.7.18+galaxy1")).toBeDefined();

    // Advance 2 min + 1 ms -> dynamic entry expires; static pinned & latest still valid.
    clock += 2 * 60_000 + 1;
    expect(cache.get("https://server-a.org", COMPLEX_TOOL.id, "0.7.18+galaxy1")).toBeUndefined();
    expect(cache.get("https://server-a.org", "head1")).toBeDefined();
    expect(cache.get("https://server-a.org", "cat1", "1.0")).toBeDefined();

    // Advance past latestTtlMs (5 min total) -> __latest__ expires; static pinned stays valid.
    clock += 3 * 60_000;
    expect(cache.get("https://server-a.org", "head1")).toBeUndefined();
    expect(cache.get("https://server-a.org", "cat1", "1.0")).toBeDefined();

    // Invalidate removes entry and alias.
    cache.invalidate("https://server-a.org", "cat1", "1.0.2");
    expect(cache.get("https://server-a.org", "cat1", "1.0")).toBeUndefined();
  });
});
