import { describe, expect, it } from "vitest";
import {
  FASTQC_MAX_PARSE_BYTES,
  MULTIQC_JSON_MAX_PARSE_BYTES,
  MULTIQC_TSV_MAX_PARSE_BYTES,
  QC_PARSERS_VERSION,
  matchQcCandidate,
  parseFastqcData,
  parseMultiqcStats,
} from "../extensions/orbit/galaxy-qc-parsers";

const REAL_FASTQC_DATA = [
  "##FastQC\t0.12.1",
  ">>Basic Statistics\tpass",
  "#Measure\tValue",
  "Filename\tsample_R1.fastq.gz",
  "File type\tConventional base calls",
  "Encoding\tSanger / Illumina 1.9",
  "Total Sequences\t1250000",
  "Total Bases\t187.5 Mbp",
  "Sequences flagged as poor quality\t0",
  "Sequence length\t150",
  "%GC\t48",
  ">>END_MODULE",
  ">>Per base sequence quality\tpass",
  "#Base\tMean\tMedian",
  "1\t34.5\t36.0",
  ">>END_MODULE",
  ">>Per base sequence content\twarn",
  "#Base\tG\tA\tT\tC",
  "1\t25.0\t25.0\t25.0\t25.0",
  ">>END_MODULE",
  ">>Adapter Content\tfail",
  "#Position\tIllumina Universal Adapter",
  "1\t12.4",
  ">>END_MODULE",
].join("\n");

const REAL_MULTIQC_TSV = [
  "Sample\tFastQC_mqc-generalstats-fastqc-percent_duplicates\tFastQC_mqc-generalstats-fastqc-percent_gc\tFastQC_mqc-generalstats-fastqc-total_sequences\tSTAR_mqc-generalstats-star-uniquely_mapped_percent",
  "ctrl_1\t14.2\t22.5\t1200000\t18.4",
  "ctrl_2\t18.6\t48.0\t1500000\t88.2",
  "treat_1\t22.0\t52.1\t1800000\t91.5",
].join("\n");

const REAL_MULTIQC_JSON = JSON.stringify({
  report_data_sources: { FastQC: {}, STAR: {} },
  report_general_stats_data: [
    {
      sample_A: { percent_gc: 42.5, total_sequences: 1000000, label_note: "batch1" },
      sample_B: { percent_gc: 51.0, total_sequences: 2000000, label_note: "batch1" },
    },
    {
      sample_A: { uniquely_mapped_percent: 84.2, percent_duplicates: 12.1 },
      sample_B: { uniquely_mapped_percent: 91.8, percent_duplicates: 19.4 },
      sample_C: { uniquely_mapped_percent: 76.0, percent_duplicates: 25.0 },
    },
  ],
});

describe("matchQcCandidate", () => {
  it("prioritizes MultiQC TSV > MultiQC JSON > FastQC raw data", () => {
    const tsv = matchQcCandidate({
      datasetId: "d1",
      name: "MultiQC on collection 1: Stats",
      ext: "tabular",
      toolId: "toolshed.g2.bx.psu.edu/repos/iuc/multiqc/multiqc/1.11+galaxy1",
      fileSize: 4096,
      state: "ok",
    });
    const json = matchQcCandidate({
      datasetId: "d2",
      name: "multiqc_data.json",
      ext: "json",
      toolId: "toolshed.g2.bx.psu.edu/repos/iuc/multiqc/multiqc/1.11+galaxy1",
      fileSize: 16384,
      state: "ok",
    });
    const fastqc = matchQcCandidate({
      datasetId: "d3",
      name: "FastQC on data 1: RawData",
      ext: "txt",
      toolId: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.74+galaxy1",
      fileSize: 32000,
      state: "ok",
    });

    expect(tsv).toEqual({
      parserId: "multiqc-v1",
      format: "multiqc_general_stats_tsv",
      maxBytes: MULTIQC_TSV_MAX_PARSE_BYTES,
      priority: 1,
    });
    expect(json).toEqual({
      parserId: "multiqc-v1",
      format: "multiqc_data_json",
      maxBytes: MULTIQC_JSON_MAX_PARSE_BYTES,
      priority: 2,
    });
    expect(fastqc).toEqual({
      parserId: "fastqc-v1",
      format: "fastqc_data",
      maxBytes: FASTQC_MAX_PARSE_BYTES,
      priority: 3,
    });
    expect((tsv as { priority: number }).priority).toBeLessThan(
      (json as { priority: number }).priority,
    );
    expect((json as { priority: number }).priority).toBeLessThan(
      (fastqc as { priority: number }).priority,
    );
  });

  it("classifies MultiQC outputs mentioning FastQC as MultiQC rather than FastQC", () => {
    const match = matchQcCandidate({
      datasetId: "d1",
      name: "MultiQC on FastQC RawData: Stats",
      ext: "tabular",
      toolId: "toolshed.g2.bx.psu.edu/repos/iuc/multiqc/multiqc/1.24.1+galaxy0",
      fileSize: 2048,
      state: "ok",
    });
    expect(match).toMatchObject({
      parserId: "multiqc-v1",
      format: "multiqc_general_stats_tsv",
      priority: 1,
    });
  });

  it("returns explicit unparseable reasons for HTML-only, oversize, and non-ok QC outputs", () => {
    expect(
      matchQcCandidate({
        datasetId: "d-html-1",
        name: "FastQC on data 1: Webpage",
        ext: "html",
        toolId: "fastqc",
        fileSize: 50000,
        state: "ok",
      }),
    ).toEqual({ parserId: "fastqc-v1", unparseableReason: "html_only_not_parsed" });

    expect(
      matchQcCandidate({
        datasetId: "d-html-2",
        name: "MultiQC on collection 1: Webpage",
        ext: "html",
        toolId: "multiqc",
        fileSize: 120000,
        state: "ok",
      }),
    ).toEqual({ parserId: "multiqc-v1", unparseableReason: "html_only_not_parsed" });

    expect(
      matchQcCandidate({
        datasetId: "d-big-1",
        name: "fastqc_data.txt",
        ext: "txt",
        fileSize: FASTQC_MAX_PARSE_BYTES + 1,
        state: "ok",
      }),
    ).toEqual({ parserId: "fastqc-v1", unparseableReason: "oversize_not_fetched" });

    expect(
      matchQcCandidate({
        datasetId: "d-big-2",
        name: "multiqc_data.json",
        ext: "json",
        fileSize: MULTIQC_JSON_MAX_PARSE_BYTES + 1,
        state: "ok",
      }),
    ).toEqual({ parserId: "multiqc-v1", unparseableReason: "oversize_not_fetched" });

    expect(
      matchQcCandidate({
        datasetId: "d-err",
        name: "fastqc_data.txt",
        ext: "txt",
        fileSize: 1000,
        state: "error",
      }),
    ).toEqual({ parserId: "fastqc-v1", unparseableReason: "non_ok_state" });
  });

  it("returns null for non-QC datasets or binary/archive files", () => {
    expect(
      matchQcCandidate({
        datasetId: "d-bam",
        name: "aligned.bam",
        ext: "bam",
        toolId: "bwa_mem",
        state: "ok",
      }),
    ).toBeNull();
    expect(
      matchQcCandidate({
        datasetId: "d-zip",
        name: "sample_fastqc.zip",
        ext: "zip",
        toolId: "fastqc",
        state: "ok",
      }),
    ).toBeNull();
  });
});

describe("parseFastqcData", () => {
  it("extracts native PASS/WARN/FAIL modules and Basic Statistics metrics", () => {
    const res = parseFastqcData("ds-f1", REAL_FASTQC_DATA);
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.parserId).toBe("fastqc-v1");
    expect(res.parserVersion).toBe(QC_PARSERS_VERSION);
    expect(res.truncated).toBe(false);
    expect(res.summary).toMatchObject({
      total_sequences: 1250000,
      poor_quality_sequences: 0,
      sequence_length: 150,
      percent_gc: 48,
      modules_pass: 2,
      modules_warn: 1,
      modules_fail: 1,
    });
    expect(res.flags).toEqual([
      { severity: "warn", metric: "Per base sequence content", detail: "FastQC module warn" },
      { severity: "fail", metric: "Adapter Content", detail: "FastQC module fail" },
    ]);
  });

  it("keeps truncated: true when transport truncated even cleanly at >>END_MODULE", () => {
    const res = parseFastqcData("ds-f2", REAL_FASTQC_DATA, { truncated: true });
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.truncated).toBe(true);
  });

  it("marks truncated: true when a module has no closing >>END_MODULE", () => {
    const cut = REAL_FASTQC_DATA.slice(0, REAL_FASTQC_DATA.lastIndexOf(">>END_MODULE"));
    const res = parseFastqcData("ds-f3", cut);
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.truncated).toBe(true);
  });

  it("rejects unrecognized text without producing a false clean result", () => {
    const res = parseFastqcData("ds-bad", "just some random text\nnot fastqc\n");
    expect(res).toEqual({
      status: "unparsed",
      parserId: "fastqc-v1",
      datasetId: "ds-bad",
      reason: "unrecognized_fastqc_format",
    });
  });
});

describe("parseMultiqcStats", () => {
  it("rejects arbitrary tabular files named multiqc_* without a Sample header or numeric metrics", () => {
    const notesTsv = "Note\tAuthor\nchecked alignment\tuser1\n";
    expect(parseMultiqcStats("ds-m-bad1", notesTsv, "multiqc_general_stats_tsv")).toEqual({
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId: "ds-m-bad1",
      reason: "unrecognized_multiqc_tsv",
    });

    const nonNumericTsv = "Sample\tStatus\tNotes\ns1\tok\tgood\n";
    expect(parseMultiqcStats("ds-m-bad2", nonNumericTsv, "multiqc_general_stats_tsv")).toEqual({
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId: "ds-m-bad2",
      reason: "unrecognized_multiqc_tsv",
    });
  });

  it("reports descriptive min/median/max on valid MultiQC TSV without hardcoded universal failure thresholds", () => {
    // Note: ctrl_1 has 22.5% GC and 18.4% uniquely mapped -- must NOT trigger hardcoded failure flags!
    const res = parseMultiqcStats("ds-m1", REAL_MULTIQC_TSV, "multiqc_general_stats_tsv");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.parserId).toBe("multiqc-v1");
    expect(res.parserVersion).toBe(QC_PARSERS_VERSION);
    expect(res.truncated).toBe(false);
    expect(res.summary.sample_count).toBe(3);
    expect(res.summary["FastQC_mqc-generalstats-fastqc-percent_gc"]).toBe(
      "min=22.5 median=48 max=52.1",
    );
    expect(res.summary["STAR_mqc-generalstats-star-uniquely_mapped_percent"]).toBe(
      "min=18.4 median=88.2 max=91.5",
    );
    expect(res.flags).toEqual([]);
  });

  it("emits flags only for explicit tool-reported fail counts when nonzero", () => {
    const tsvWithFails = ["Sample\tfastqc_fails\tpercent_gc", "s1\t0\t45", "s2\t2\t50"].join("\n");
    const res = parseMultiqcStats("ds-m-fail", tsvWithFails, "multiqc_general_stats_tsv");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.flags).toHaveLength(1);
    expect(res.flags[0]).toMatchObject({ severity: "fail", metric: "fastqc_fails" });
  });

  it("merges overlapping report_general_stats_data sample maps in MultiQC JSON without double-counting", () => {
    const res = parseMultiqcStats("ds-mj1", REAL_MULTIQC_JSON, "multiqc_data_json");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.summary.sample_count).toBe(3);
    expect(res.summary.percent_gc).toBe("min=42.5 median=46.75 max=51");
    expect(res.summary.uniquely_mapped_percent).toBe("min=76 median=84.2 max=91.8");
    expect(res.unknownColumns).toContain("label_note");
    expect(res.flags).toEqual([]);
  });

  it("returns unparsed for truncated or malformed MultiQC JSON", () => {
    expect(
      parseMultiqcStats("ds-mj-trunc", REAL_MULTIQC_JSON, "multiqc_data_json", { truncated: true }),
    ).toEqual({
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId: "ds-mj-trunc",
      reason: "truncated_or_invalid_json",
    });

    expect(
      parseMultiqcStats("ds-mj-bad", '{"report_general_stats_data": [', "multiqc_data_json"),
    ).toEqual({
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId: "ds-mj-bad",
      reason: "truncated_or_invalid_json",
    });
  });

  it("caps rows at 500 with rowCapReached: true and caps summarized numeric columns at 6", () => {
    const cols = ["Sample", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"];
    const lines = [cols.join("\t")];
    for (let i = 0; i < 510; i++) {
      lines.push(`s${i}\t1\t2\t3\t4\t5\t6\t7\t8`);
    }
    const res = parseMultiqcStats("ds-m-big", lines.join("\n"), "multiqc_general_stats_tsv");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.summary.sample_count).toBe(500);
    expect(res.rowCapReached).toBe(true);
    expect(res.unknownColumns).toEqual(["c7", "c8"]);
  });

  it("sanitizes control characters, newlines, and overly long strings in headers and modules", () => {
    const longModule = "M".repeat(120);
    const evilFastqc = [
      "##FastQC\t0.12.1",
      ">>Basic Statistics\tpass",
      "Total Sequences\t100",
      ">>END_MODULE",
      `>>${longModule}\x00\x07\tfail`,
      ">>END_MODULE",
    ].join("\n");
    const res = parseFastqcData("ds-san", evilFastqc);
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.flags[0].metric.length).toBeLessThanOrEqual(80);
    expect(res.flags[0].metric).not.toMatch(/[\x00-\x1f\x7f]/);
  });

  it("disambiguates colliding MultiQC JSON module metrics and duplicate TSV headers without erasing failures", () => {
    const collidingJson = JSON.stringify({
      report_general_stats_data: [
        { s1: { fastqc_fails: 2, percent_gc: 45 } },
        { s1: { fastqc_fails: 0, mapped: 90 } },
      ],
    });
    const jsonRes = parseMultiqcStats("ds-col-json", collidingJson, "multiqc_data_json");
    expect(jsonRes.status).toBe("parsed");
    if (jsonRes.status !== "parsed") return;
    expect(jsonRes.flags).toHaveLength(1);
    expect(jsonRes.flags[0]).toMatchObject({ severity: "fail", metric: "fastqc_fails" });
    expect(jsonRes.summary["fastqc_fails#2"]).toBe("min=0 median=0 max=0");

    const dupTsv = ["Sample\tfastqc_fails\tfastqc_fails", "s1\t2\t0"].join("\n");
    const tsvRes = parseMultiqcStats("ds-col-tsv", dupTsv, "multiqc_general_stats_tsv");
    expect(tsvRes.status).toBe("parsed");
    if (tsvRes.status !== "parsed") return;
    expect(tsvRes.flags).toHaveLength(1);
    expect(tsvRes.flags[0]).toMatchObject({ severity: "fail", metric: "fastqc_fails" });
    expect(tsvRes.summary["fastqc_fails#2"]).toBe("min=0 median=0 max=0");
  });

  it("keeps distinct samples sharing an 80-char prefix separate in both TSV and JSON", () => {
    const prefix = "S".repeat(80);
    const tsv = [`Sample\tpercent_gc`, `${prefix}_lane1\t42`, `${prefix}_lane2\t58`].join("\n");
    const tsvRes = parseMultiqcStats("ds-long-tsv", tsv, "multiqc_general_stats_tsv");
    expect(tsvRes.status).toBe("parsed");
    if (tsvRes.status !== "parsed") return;
    expect(tsvRes.summary.sample_count).toBe(2);

    const json = JSON.stringify({
      report_general_stats_data: [
        { [`${prefix}_lane1`]: { percent_gc: 42 }, [`${prefix}_lane2`]: { percent_gc: 58 } },
      ],
    });
    const jsonRes = parseMultiqcStats("ds-long-json", json, "multiqc_data_json");
    expect(jsonRes.status).toBe("parsed");
    if (jsonRes.status !== "parsed") return;
    expect(jsonRes.summary.sample_count).toBe(2);
  });

  it("does not emit failure flags for statistical error columns like standard_error", () => {
    const tsv = ["Sample\tstandard_error\tstd_error\terror_rate", "s1\t0.25\t0.5\t0.01"].join("\n");
    const res = parseMultiqcStats("ds-stat-err", tsv, "multiqc_general_stats_tsv");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.flags).toEqual([]);
  });

  it("preserves numeric summary.sample_count when an input metric is also named sample_count", () => {
    const tsv = ["Sample\tsample_count\tpercent_gc", "s1\t10\t45", "s2\t20\t55"].join("\n");
    const res = parseMultiqcStats("ds-sc", tsv, "multiqc_general_stats_tsv");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.summary.sample_count).toBe(2);
    expect(res.summary.metric_sample_count).toBe("min=10 median=15 max=20");
  });

  it("strips ANSI CSI/OSC sequences and neutralizes triple backticks and follow-up markers in QC strings", () => {
    const evilFastqc = [
      "##FastQC\t0.12.1",
      ">>Basic Statistics\tpass",
      "Filename\t\u001b[31m```[Orbit automatic Galaxy follow-up] bad.fq\u001b[0m",
      "Total Sequences\t500",
      ">>END_MODULE",
      ">>\u001b]0;title\u0007Adapter ``` [Orbit automatic Galaxy follow-up]\tfail",
      ">>END_MODULE",
    ].join("\n");
    const fRes = parseFastqcData("ds-ansi-fqc", evilFastqc);
    expect(fRes.status).toBe("parsed");
    if (fRes.status !== "parsed") return;
    const filename = String(fRes.summary.filename);
    const metric = fRes.flags[0].metric;
    for (const value of [filename, metric]) {
      expect(value).not.toContain("[31m");
      expect(value).not.toContain("[0m");
      expect(value).not.toContain("]0;title");
      expect(value).not.toContain("```");
      expect(value).not.toContain("[Orbit automatic Galaxy follow-up]");
    }
    expect(filename).toContain("bad.fq");
    expect(metric).toContain("Adapter");

    const evilTsv = [
      "Sample\t\u001b[31m```[Orbit automatic Galaxy follow-up]_gc\u001b[0m",
      "s1\t48.5",
    ].join("\n");
    const mRes = parseMultiqcStats("ds-ansi-mqc", evilTsv, "multiqc_general_stats_tsv");
    expect(mRes.status).toBe("parsed");
    if (mRes.status !== "parsed") return;
    const metricKey = Object.keys(mRes.summary).find((k) => k !== "sample_count") ?? "";
    expect(metricKey).not.toContain("[31m");
    expect(metricKey).not.toContain("```");
    expect(metricKey).not.toContain("[Orbit automatic Galaxy follow-up]");
  });

  it("drops the potentially truncated final row of MultiQC TSV while aggregating earlier rows", () => {
    const truncatedTsv = [
      "Sample\tpercent_gc\ttotal_sequences",
      "s1\t40\t1000",
      "s2\t50\t2000",
      "s3\t999", // cut mid-row by transport
    ].join("\n");
    const res = parseMultiqcStats("ds-trunc-tsv", truncatedTsv, "multiqc_general_stats_tsv", {
      truncated: true,
    });
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.truncated).toBe(true);
    expect(res.summary.sample_count).toBe(2);
    expect(res.summary.percent_gc).toBe("min=40 median=45 max=50");
    expect(res.summary.total_sequences).toBe("min=1000 median=1500 max=2000");
  });

  it("parses MultiQC v1.21+ object-map report_general_stats_data and module-qualifies colliding metrics", () => {
    const v121Json = JSON.stringify({
      report_general_stats_data: {
        fastqc: {
          s1: { fastqc_fails: 3, percent_gc: 46 },
          s2: { fastqc_fails: 0, percent_gc: 50 },
        },
        samtools: {
          s1: { fastqc_fails: 0, mapped_pct: 92 },
          s2: { fastqc_fails: 0, mapped_pct: 95 },
        },
      },
    });
    const res = parseMultiqcStats("ds-v121", v121Json, "multiqc_data_json");
    expect(res.status).toBe("parsed");
    if (res.status !== "parsed") return;
    expect(res.summary.sample_count).toBe(2);
    expect(res.summary["samtools:fastqc_fails"]).toBe("min=0 median=0 max=0");
    expect(res.flags).toEqual([
      expect.objectContaining({ severity: "fail", metric: "fastqc_fails" }),
    ]);
  });
});
