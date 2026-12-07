import { describe, expect, it } from "vitest";
import { projectToolSchema } from "../extensions/orbit/galaxy-schema-projector";
import {
  datasetRefKey,
  extractDatasetRefs,
  formatPreflightAdvisories,
  formatPreflightRefusal,
  preflightToolRun,
  type DataTableLookupResult,
  type DatatypeGraph,
  type InputDatasetFact,
} from "../extensions/orbit/galaxy-preflight";

const DATATYPES: DatatypeGraph = {
  extToClass: {
    data: "galaxy.datatypes.data.Data",
    txt: "galaxy.datatypes.data.Text",
    tabular: "galaxy.datatypes.tabular.Tabular",
    bed: "galaxy.datatypes.interval.Bed",
    fasta: "galaxy.datatypes.sequence.Fasta",
    fastq: "galaxy.datatypes.sequence.Fastq",
    fastqsanger: "galaxy.datatypes.sequence.FastqSanger",
    "fastqsanger.gz": "galaxy.datatypes.sequence.FastqSangerGz",
    bam: "galaxy.datatypes.binary.Bam",
  },
  classToClasses: {
    "galaxy.datatypes.data.Data": ["galaxy.datatypes.data.Data"],
    "galaxy.datatypes.data.Text": ["galaxy.datatypes.data.Data", "galaxy.datatypes.data.Text"],
    "galaxy.datatypes.tabular.Tabular": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.data.Text",
      "galaxy.datatypes.tabular.Tabular",
    ],
    "galaxy.datatypes.interval.Bed": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.data.Text",
      "galaxy.datatypes.tabular.Tabular",
      "galaxy.datatypes.interval.Bed",
    ],
    "galaxy.datatypes.sequence.Fasta": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.data.Text",
      "galaxy.datatypes.sequence.Fasta",
    ],
    "galaxy.datatypes.sequence.Fastq": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.data.Text",
      "galaxy.datatypes.sequence.Fastq",
    ],
    "galaxy.datatypes.sequence.FastqSanger": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.data.Text",
      "galaxy.datatypes.sequence.Fastq",
      "galaxy.datatypes.sequence.FastqSanger",
    ],
    "galaxy.datatypes.sequence.FastqSangerGz": [
      "galaxy.datatypes.data.Data",
      "galaxy.datatypes.binary.DynamicCompressedArchive",
      "galaxy.datatypes.sequence.FastqSangerGz",
    ],
    "galaxy.datatypes.binary.Bam": ["galaxy.datatypes.data.Data", "galaxy.datatypes.binary.Bam"],
  },
  converters: [{ source: "fastqsanger.gz", target: "fastqsanger" }],
};

const BWA_SCHEMA = projectToolSchema({
  id: "bwa_mem",
  version: "0.7.18",
  name: "BWA-MEM",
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
              dynamic_options: {
                from_data_table: "bwa_mem_indexes",
                filters: [{ type: "data_meta", key: "dbkey" }],
              },
            },
          ],
        },
        {
          value: "history",
          inputs: [{ name: "ref_file", type: "data", extensions: ["fasta"] }],
        },
      ],
    },
    {
      name: "reads",
      type: "conditional",
      test_param: {
        name: "mode",
        type: "select",
        value: "single",
        options: [
          ["Single", "single", true],
          ["Paired collection", "paired_col", false],
        ],
      },
      cases: [
        {
          value: "single",
          inputs: [{ name: "r1", type: "data", extensions: ["fastqsanger"] }],
        },
        {
          value: "paired_col",
          inputs: [
            {
              name: "paired_input",
              type: "data_collection",
              collection_types: ["paired"],
              extensions: ["fastqsanger"],
            },
          ],
        },
      ],
    },
    {
      name: "opt_flag",
      type: "conditional",
      test_param: { name: "enabled", type: "boolean", value: false },
      cases: [
        { value: "true", inputs: [{ name: "threshold", type: "integer", value: 10 }] },
        { value: "false", inputs: [] },
      ],
    },
    {
      name: "rep",
      type: "repeat",
      inputs: [{ name: "child", type: "text" }],
    },
  ],
});

describe("extractDatasetRefs and datasetRefKey", () => {
  it("keys dataset facts by (src, id) and extracts single, batch, and array refs", () => {
    expect(datasetRefKey("hda", "abc")).toBe("hda:abc");
    expect(datasetRefKey("hdca", "abc")).toBe("hdca:abc");
    expect(datasetRefKey("hda", "abc")).not.toBe(datasetRefKey("hdca", "abc"));

    const refs = extractDatasetRefs({
      a: { src: "hda", id: "1" },
      b: {
        values: [
          { src: "hdca", id: "2" },
          { src: "ldda", id: "3" },
        ],
        batch: true,
      },
      c: [{ src: "hda", id: "4" }],
      d: "plain_scalar",
    });
    expect(refs).toEqual([
      { key: "a", src: "hda", id: "1" },
      { key: "b", src: "hdca", id: "2", batch: true },
      { key: "b", src: "ldda", id: "3", batch: true },
      { key: "c", src: "hda", id: "4" },
    ]);
  });
});

describe("preflightToolRun (Review Focus #1 & #2)", () => {
  it("accepts nested object inputs, arbitrary repeat indices, and boolean conditional discriminators", () => {
    const datasets = new Map<ReturnType<typeof datasetRefKey>, InputDatasetFact>([
      [
        datasetRefKey("hda", "d1"),
        { id: "d1", src: "hda", state: "ok", fileSize: 1024, ext: "fastqsanger", dbkey: "hg38" },
      ],
      [
        datasetRefKey("hda", "ref1"),
        { id: "ref1", src: "hda", state: "ok", fileSize: 2048, ext: "fasta", dbkey: "hg38" },
      ],
    ]);

    const res = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        reference_source: { selector: "history", ref_file: { src: "hda", id: "ref1" } },
        reads: { mode: "single", r1: { src: "hda", id: "d1" } },
        opt_flag: { enabled: true, threshold: 25 },
        "rep_2|child": "hello",
      },
      datasets,
      datatypes: DATATYPES,
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it("refuses conflicting flat and nested input shapes", () => {
    const res = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reads|mode": "single",
        reads: { mode: "paired_col" },
      },
      datasets: new Map(),
      datatypes: DATATYPES,
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === "conflicting_input_shape")).toBe(true);
  });

  it("distinguishes hda:abc from hdca:abc in dataset facts", () => {
    const datasets = new Map<ReturnType<typeof datasetRefKey>, InputDatasetFact>([
      // hda:abc is in error, while hdca:abc is healthy!
      [datasetRefKey("hda", "abc"), { id: "abc", src: "hda", state: "error", ext: "bam" }],
      [
        datasetRefKey("hdca", "abc"),
        {
          id: "abc",
          src: "hdca",
          deleted: false,
          collectionType: "paired",
          elementCount: 2,
          elementDatatypes: ["fastqsanger"],
        },
      ],
    ]);
    const res = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        "reads|mode": "paired_col",
        "reads|paired_input": { src: "hdca", id: "abc" },
      },
      datasets,
      datatypes: DATATYPES,
      dataTables: new Map<string, DataTableLookupResult>([
        ["bwa_mem_indexes", { status: "available", values: new Set(["hg38"]) }],
      ]),
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("refuses error/deleted/purged hda, warns on 0-byte ok hda and hdca with errored elements", () => {
    for (const badFact of [
      { id: "d1", src: "hda" as const, state: "error", ext: "fastqsanger" },
      { id: "d1", src: "hda" as const, state: "ok", deleted: true, ext: "fastqsanger" },
      { id: "d1", src: "hda" as const, state: "ok", purged: true, ext: "fastqsanger" },
    ]) {
      const res = preflightToolRun({
        schema: BWA_SCHEMA,
        inputs: { "reads|mode": "single", "reads|r1": { src: "hda", id: "d1" } },
        datasets: new Map([[datasetRefKey("hda", "d1"), badFact]]),
        datatypes: DATATYPES,
      });
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.code === "dataset_state")).toBe(true);
    }

    // 0-byte ok dataset -> non-blocking warning (ok: true)
    const emptyRes = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "single", "reads|r1": { src: "hda", id: "d_empty" } },
      datasets: new Map([
        [
          datasetRefKey("hda", "d_empty"),
          {
            id: "d_empty",
            src: "hda",
            state: "ok",
            fileSize: 0,
            ext: "fastqsanger",
            dbkey: "hg38",
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.warnings.some((w) => w.code === "dataset_empty")).toBe(true);
    expect(formatPreflightAdvisories(emptyRes)).toMatch(/empty/i);

    // hdca with elementErrorCount > 0 -> non-blocking warning (ok: true)
    const errElemRes = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reads|mode": "paired_col",
        "reads|paired_input": { src: "hdca", id: "c1" },
      },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c1"),
          {
            id: "c1",
            src: "hdca",
            collectionType: "paired",
            elementCount: 4,
            elementErrorCount: 2,
            elementDatatypes: ["fastqsanger"],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(errElemRes.ok).toBe(true);
    expect(errElemRes.warnings.some((w) => w.code === "dataset_state")).toBe(true);
  });

  it("checks datatypes via extToClass + classToClasses + converters and skips unknown ext", () => {
    // Confirmed mismatch: bam passed where fastqsanger required -> error
    const mismatch = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "single", "reads|r1": { src: "hda", id: "d1" } },
      datasets: new Map([
        [
          datasetRefKey("hda", "d1"),
          { id: "d1", src: "hda", state: "ok", ext: "bam", fileSize: 10 },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.some((e) => e.code === "datatype_mismatch")).toBe(true);

    // Converter match: fastqsanger.gz -> fastqsanger -> ok
    const converted = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "single", "reads|r1": { src: "hda", id: "d2" } },
      datasets: new Map([
        [
          datasetRefKey("hda", "d2"),
          { id: "d2", src: "hda", state: "ok", ext: "fastqsanger.gz", fileSize: 10 },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(converted.ok).toBe(true);

    // Unknown ext -> ok + checksSkipped
    const unknownExt = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "single", "reads|r1": { src: "hda", id: "d3" } },
      datasets: new Map([
        [
          datasetRefKey("hda", "d3"),
          { id: "d3", src: "hda", state: "ok", ext: "custom_site_ext", fileSize: 10 },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(unknownExt.ok).toBe(true);
    expect(unknownExt.checksSkipped.some((s) => s.check === "datatypes")).toBe(true);
  });

  it("validates collection_type compatibility (list->paired error, list:paired->paired ok, missing->skipped)", () => {
    const listIntoPaired = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c1" } },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c1"),
          {
            id: "c1",
            src: "hdca",
            collectionType: "list",
            elementCount: 2,
            elementDatatypes: ["fastqsanger"],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(listIntoPaired.ok).toBe(false);
    expect(listIntoPaired.errors.some((e) => e.code === "collection_shape_mismatch")).toBe(true);

    const listPairedIntoPaired = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c2" } },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c2"),
          {
            id: "c2",
            src: "hdca",
            collectionType: "list:paired",
            elementCount: 2,
            elementDatatypes: ["fastqsanger"],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(listPairedIntoPaired.ok).toBe(true);

    const missingType = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c3" } },
      datasets: new Map([
        [datasetRefKey("hdca", "c3"), { id: "c3", src: "hdca", elementCount: 2 }],
      ]),
      datatypes: DATATYPES,
    });
    expect(missingType.ok).toBe(true);
    expect(missingType.checksSkipped.some((s) => s.check === "collection_shape")).toBe(true);
  });

  it("distinguishes authoritative empty tool_data (error) from unavailable 403 tool_data (checksSkipped)", () => {
    const authEmpty = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
      },
      datasets: new Map(),
      datatypes: DATATYPES,
      dataTables: new Map<string, DataTableLookupResult>([
        ["bwa_mem_indexes", { status: "available", values: new Set(), authoritativeEmpty: true }],
      ]),
    });
    expect(authEmpty.ok).toBe(false);
    expect(authEmpty.errors.some((e) => e.code === "reference_index_missing")).toBe(true);

    const forbidden = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
      },
      datasets: new Map(),
      datatypes: DATATYPES,
      dataTables: new Map<string, DataTableLookupResult>([
        ["bwa_mem_indexes", { status: "unavailable", reason: "HTTP 403 Forbidden" }],
      ]),
    });
    expect(forbidden.ok).toBe(true);
    expect(forbidden.checksSkipped.some((s) => s.check === "tool_data")).toBe(true);
    expect(formatPreflightAdvisories(forbidden)).toMatch(/bwa_mem_indexes/);
  });

  it("warns without refusing on conflicting concrete dbkeys and formats clear refusals", () => {
    const conflict = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reference_source|selector": "history",
        "reference_source|ref_file": { src: "hda", id: "ref1" },
        "reads|mode": "single",
        "reads|r1": { src: "hda", id: "r1" },
      },
      datasets: new Map([
        [
          datasetRefKey("hda", "ref1"),
          { id: "ref1", src: "hda", state: "ok", ext: "fasta", fileSize: 100, dbkey: "mm10" },
        ],
        [
          datasetRefKey("hda", "r1"),
          { id: "r1", src: "hda", state: "ok", ext: "fastqsanger", fileSize: 100, dbkey: "hg38" },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(conflict.ok).toBe(true);
    expect(conflict.warnings.some((w) => w.code === "dbkey_conflict")).toBe(true);
    expect(formatPreflightAdvisories(conflict)).toContain("hg38");
    expect(formatPreflightAdvisories(conflict)).toContain("mm10");

    const unknownKeyRes = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "single", "reads|r99": { src: "hda", id: "r1" } },
      datasets: new Map(),
      datatypes: DATATYPES,
    });
    expect(unknownKeyRes.ok).toBe(false);
    const refusalText = formatPreflightRefusal("bwa_mem", unknownKeyRes);
    expect(refusalText).toMatch(/no input at "reads\|r99"/);
    expect(refusalText).toContain("reads|r1");

    // Unset dbkey ("?") paired with active dbkeyFilter data-table param -> warning (ok: true)
    const unsetDbkey = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        "reference_source|selector": "cached",
        "reference_source|ref_file": "hg38",
        "reads|mode": "single",
        "reads|r1": { src: "hda", id: "r1" },
      },
      datasets: new Map([
        [
          datasetRefKey("hda", "r1"),
          { id: "r1", src: "hda", state: "ok", ext: "fastqsanger", fileSize: 100, dbkey: "?" },
        ],
      ]),
      datatypes: DATATYPES,
      dataTables: new Map<string, DataTableLookupResult>([
        ["bwa_mem_indexes", { status: "available", values: new Set(["hg38"]) }],
      ]),
    });
    expect(unsetDbkey.ok).toBe(true);
    expect(unsetDbkey.warnings.some((w) => w.code === "dbkey_unset_for_data_table")).toBe(true);
  });

  it("refuses arbitrary __-prefixed typo keys while allowing explicit Galaxy structural keys", () => {
    const withTypo = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: {
        __typo: "bad",
        __job_resource: {},
        "__job_resource|__job_resource__select": "no",
        __rerun_remap_job_id__: null,
        __page__: 0,
        __use_cached_job__: true,
        __workflow_invocation_uuid__: "wf-uuid-1",
        __tags: ["group:a"],
        __input_ext: "fastqsanger",
        "reads|__current_case__": 0,
        "rep_0|__index__": 0,
        chromInfo: "/path/len",
        dbkey: "hg38",
        "reads|r1|__identifier__": "sample1",
      },
      datasets: new Map(),
      datatypes: DATATYPES,
    });
    expect(withTypo.ok).toBe(false);
    expect(withTypo.errors.map((e) => [e.code, e.key])).toEqual([["unknown_key", "__typo"]]);
  });

  it("refuses hda passed to data_collection, hdca datatype mismatch, and deleted hdca; warns on empty hdca", () => {
    // hda passed to data_collection param -> collection_shape_mismatch
    const hdaIntoCollection = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hda", id: "d1" } },
      datasets: new Map([
        [
          datasetRefKey("hda", "d1"),
          { id: "d1", src: "hda", state: "ok", ext: "fastqsanger", fileSize: 10 },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(hdaIntoCollection.ok).toBe(false);
    expect(hdaIntoCollection.errors.some((e) => e.code === "collection_shape_mismatch")).toBe(true);

    // hdca datatype mismatch -> datatype_mismatch
    const hdcaWrongExt = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c_bad" } },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c_bad"),
          {
            id: "c_bad",
            src: "hdca",
            collectionType: "paired",
            elementCount: 2,
            elementDatatypes: ["bam"],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(hdcaWrongExt.ok).toBe(false);
    expect(hdcaWrongExt.errors.some((e) => e.code === "datatype_mismatch")).toBe(true);

    // deleted hdca -> dataset_state error
    const deletedHdca = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c_del" } },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c_del"),
          {
            id: "c_del",
            src: "hdca",
            deleted: true,
            collectionType: "paired",
            elementCount: 2,
            elementDatatypes: ["fastqsanger"],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(deletedHdca.ok).toBe(false);
    expect(deletedHdca.errors.some((e) => e.code === "dataset_state")).toBe(true);

    // empty hdca (elementCount === 0) -> non-blocking dataset_empty warning
    const emptyHdca = preflightToolRun({
      schema: BWA_SCHEMA,
      inputs: { "reads|mode": "paired_col", "reads|paired_input": { src: "hdca", id: "c_empty" } },
      datasets: new Map([
        [
          datasetRefKey("hdca", "c_empty"),
          {
            id: "c_empty",
            src: "hdca",
            deleted: false,
            collectionType: "paired",
            elementCount: 0,
            elementDatatypes: [],
          },
        ],
      ]),
      datatypes: DATATYPES,
    });
    expect(emptyHdca.ok).toBe(true);
    expect(emptyHdca.warnings.some((w) => w.code === "dataset_empty")).toBe(true);
  });

  it("does not falsely refuse inactive_branch_key when conditional test_param has value: null", () => {
    const nullCondSchema = projectToolSchema({
      id: "null_cond_tool",
      version: "1.0",
      inputs: [
        {
          name: "opt",
          type: "conditional",
          test_param: {
            name: "kind",
            type: "select",
            value: null,
            options: [
              ["A", "a", false],
              ["B", "b", false],
            ],
          },
          cases: [
            { value: "a", inputs: [{ name: "a_val", type: "integer" }] },
            { value: "b", inputs: [{ name: "b_val", type: "integer" }] },
          ],
        },
      ],
    });
    const res = preflightToolRun({
      schema: nullCondSchema,
      inputs: { "opt|a_val": 42 },
      datasets: new Map(),
      datatypes: DATATYPES,
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("handles real Galaxy is_dynamic select without from_data_table without false tool_data checks", () => {
    const dynNoTable = projectToolSchema({
      id: "dyn_select_tool",
      version: "1.0",
      inputs: [
        {
          name: "genome",
          type: "select",
          is_dynamic: true,
          options: [
            ["Human hg38", "hg38", true],
            ["Mouse mm39", "mm39", false],
          ],
        },
      ],
    });
    expect(dynNoTable.hasDynamicOptions).toBe(true);
    expect(dynNoTable.params[0].isDynamic).toBe(true);
    expect(dynNoTable.params[0].dataTable).toBeUndefined();

    const res = preflightToolRun({
      schema: dynNoTable,
      inputs: { genome: "hg38" },
      datasets: new Map(),
      datatypes: DATATYPES,
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.checksSkipped).toEqual([]);
  });
});
