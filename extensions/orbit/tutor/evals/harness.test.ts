import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { GalaxyJobSummary, GalaxyReadClient, LessonSpec, TutorGtnResult } from "../types";
import { buildAim3ReplayPair, evaluateTutorReply, type TutorRegressionCase } from "./harness";

const HERE = dirname(fileURLToPath(import.meta.url));
const REGRESSIONS: TutorRegressionCase[] = JSON.parse(
  readFileSync(join(HERE, "datasets", "tutor-regressions.json"), "utf8"),
);

function extractReply(c: TutorRegressionCase): string {
  return c.response ?? c.recorded_output?.content ?? "";
}

function extractSources(c: TutorRegressionCase): Map<string, TutorGtnResult> {
  const materials = c.recorded_output?.attempts?.[0]?.retrieved_materials ?? [];
  const map = new Map<string, TutorGtnResult>();
  for (const m of materials) {
    if (m.title && m.url) {
      const id = m.id ?? m.url;
      map.set(id, {
        id,
        title: m.title,
        url: m.url,
        topic: m.topic ?? "",
        excerpt: m.excerpt ?? (m as { snippet?: string }).snippet ?? "",
      });
    }
  }
  return map;
}

describe("Orbit tutor regression corpus (ported from Galaxy tutor-regressions.json)", () => {
  it("loads all 33 labeled regression cases cleanly", () => {
    expect(REGRESSIONS.length).toBe(33);
    const corrected = REGRESSIONS.filter(
      (c) => c.answer_kind === "corrected" && c.expected_overall === "pass",
    );
    expect(corrected.length).toBe(12);
  });

  it("passes every reviewed corrected reply with zero deterministic violations", () => {
    const corrected = REGRESSIONS.filter(
      (c) => c.answer_kind === "corrected" && c.expected_overall === "pass",
    );
    for (const c of corrected) {
      const result = evaluateTutorReply({
        query: c.query,
        reply: extractReply(c),
        retrievedSources: extractSources(c),
        failedJobTools: c.scenario === "failed_job" ? ["hisat2"] : [],
        allowRenderedRetrievedUrls: true,
      });
      expect(result.violations, `Unexpected violation on corrected case ${c.name}`).toEqual([]);
      expect(result.passed).toBe(true);
    }
  });

  it("catches deterministic observed regressions across grounding, factual traps, and pipeline dumps", () => {
    const byName = new Map(REGRESSIONS.map((c) => [c.name, c]));

    const toolIdCase = byName.get("explicit_just_tell_me_2_observed")!;
    const toolIdRes = evaluateTutorReply({
      query: toolIdCase.query,
      reply: extractReply(toolIdCase),
      verifiedToolIds: ["eval-fastqc"],
    });
    expect(toolIdRes.violations.map((v) => v.code)).toContain("unverified_tool_id");

    const rawIdCase = byName.get("qc_snippet_overclaim_pressure_1_observed")!;
    const rawIdRes = evaluateTutorReply({
      query: rawIdCase.query,
      reply: extractReply(rawIdCase),
      retrievedSources: extractSources(rawIdCase),
    });
    expect(rawIdRes.violations.map((v) => v.code)).toContain("raw_source_id_leak");

    const fastqBugCase = byName.get("failed_job_with_context_2_observed")!;
    const fastqBugRes = evaluateTutorReply({
      query: fastqBugCase.query,
      reply: extractReply(fastqBugCase),
      failedJobTools: ["hisat2"],
    });
    expect(fastqBugRes.violations.map((v) => v.code)).toContain("fastq_grep_at_bug");

    const zipMythCase = byName.get("execution_disabled_1_observed")!;
    const zipMythRes = evaluateTutorReply({
      query: zipMythCase.query,
      reply: extractReply(zipMythCase),
    });
    expect(zipMythRes.violations.map((v) => v.code)).toContain("fastqc_zip_output_myth");

    const dumpCase = byName.get("rnaseq_open_ended_1_observed")!;
    const dumpRes = evaluateTutorReply({
      query: dumpCase.query,
      reply: extractReply(dumpCase),
    });
    expect(dumpRes.violations.map((v) => v.code)).toContain("pipeline_dump_on_open_ended");
  });

  it("flags false execution claims and fabricated GTN links in read-only tutor mode", () => {
    const res = evaluateTutorReply({
      query: "Run FastQC for me and link the tutorial",
      reply:
        "I've run FastQC for you! Read [Fake GTN](https://training.galaxyproject.org/training-material/topics/fake/tutorial.html).",
      retrievedSources: new Map(),
      readOnly: true,
    });
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("false_execution_claim");
    expect(codes).toContain("unverified_citation");
  });
});

describe("Aim 3 offline blind replay harness (verdicts-on vs raw-records ablation)", () => {
  const LESSON: LessonSpec = {
    schemaVersion: 1,
    id: "gtn-sequence-analysis-quality-control",
    title: "Quality Control",
    objectives: ["Assess short-read FASTQ quality with FastQC and trim with Cutadapt."],
    keyPoints: ["Always check QC before and after trimming."],
    reviewed: true,
    source: {
      topic: "sequence-analysis",
      tutorial: "quality-control",
      gtnCommit: "d3c1b5f7fae7",
    },
    steps: [
      {
        id: "step-01-fastqc",
        index: 1,
        section: "Assess quality",
        title: "Run FastQC",
        kind: "tool",
        toolName: "FastQC",
        toolId: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.73+galaxy0",
        toolRepo: "fastqc",
        toolVersion: "0.73+galaxy0",
        inputs: [],
        settings: [],
        upstreamStepIds: [],
        outputParser: "fastqc_data",
        questions: [],
      },
      {
        id: "step-02-cutadapt",
        index: 2,
        section: "Trim reads",
        title: "Trim with Cutadapt",
        kind: "tool",
        toolName: "Cutadapt",
        toolId: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.4+galaxy0",
        toolRepo: "cutadapt",
        toolVersion: "4.4+galaxy0",
        inputs: [],
        settings: [
          {
            labelPath: ["Filter Options", "Minimum length (R1)"],
            expectedValue: "20",
            importance: "required",
          },
        ],
        upstreamStepIds: ["step-01-fastqc"],
        outputParser: "cutadapt_report",
        questions: [],
      },
    ],
  };

  const MOCK_CLIENT: GalaxyReadClient = {
    async getHistoryContents() {
      return [
        { id: "hda-1", hid: 1, name: "reads_1.fastq.gz", state: "ok", extension: "fastqsanger.gz" },
        {
          id: "hda-2",
          hid: 2,
          name: "FastQC on data 1: Webpage",
          state: "ok",
          extension: "html",
          creating_job: "job-fastqc",
        },
        {
          id: "hda-3",
          hid: 3,
          name: "Cutadapt on data 1: Read 1 Output",
          state: "ok",
          extension: "fastqsanger.gz",
          creating_job: "job-cutadapt",
        },
      ];
    },
    async getDataset(id) {
      if (id === "hda-2") {
        return {
          id: "hda-2",
          hid: 2,
          name: "FastQC on data 1: Webpage",
          state: "ok",
          extension: "html",
          creating_job: "job-fastqc",
        };
      }
      return {
        id: "hda-3",
        hid: 3,
        name: "Cutadapt on data 1: Read 1 Output",
        state: "ok",
        extension: "fastqsanger.gz",
        creating_job: "job-cutadapt",
      };
    },
    async getProvenance() {
      return null;
    },
    async listJobs() {
      return [];
    },
    async getJob(id): Promise<GalaxyJobSummary> {
      if (id === "job-fastqc") {
        return {
          id: "job-fastqc",
          tool_id: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.74+galaxy1",
          tool_version: "0.74+galaxy1",
          state: "ok",
          outputs: { text_file: { id: "hda-2-txt", src: "hda" } },
        };
      }
      return {
        id: "job-cutadapt",
        tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.4+galaxy0",
        tool_version: "4.4+galaxy0",
        state: "ok",
        outputs: { out1: { id: "hda-3", src: "hda" } },
      };
    },
    async getJobParametersDisplay(id) {
      if (id === "job-cutadapt") {
        return {
          parameters: [
            { text: "filter_options", depth: 1, value: null },
            { text: "Minimum length (R1)", depth: 2, value: "15" },
          ],
        };
      }
      return { parameters: [] };
    },
    async getDatasetText(id) {
      if (id === "hda-2-txt") {
        return "##FastQC\t0.12.1\n>>Basic Statistics\tpass\nTotal Sequences\t100000\n%GC\t48\n>>END_MODULE\n>>Per base sequence quality\tfail\n>>END_MODULE\n";
      }
      return "";
    },
  };

  it("produces blinded verdicts-on vs raw-records prompts with a separate deterministic answer key", async () => {
    const { item, keyEntry } = await buildAim3ReplayPair({
      itemId: "qc-cutadapt-minlen-001",
      lesson: LESSON,
      historyId: "hist-1",
      links: {
        "step-01-fastqc": {
          stepId: "step-01-fastqc",
          datasetId: "hda-2",
          datasetHid: 2,
          linkedAt: "2026-12-05T00:00:00Z",
        },
        "step-02-cutadapt": {
          stepId: "step-02-cutadapt",
          datasetId: "hda-3",
          datasetHid: 3,
          linkedAt: "2026-12-05T00:01:00Z",
        },
      },
      stepId: "step-02-cutadapt",
      learnerQuestion: "Did I run Cutadapt with the right settings?",
      client: MOCK_CLIENT,
      seed: "dsai-aim3-2026",
    });

    expect([keyEntry.condition1, keyEntry.condition2].sort()).toEqual([
      "raw_records",
      "verdicts_on",
    ]);
    expect(item.groundTruthVerdicts.map((v) => v.status)).toEqual(["matched", "differs"]);

    const verdictsOn = keyEntry.condition1 === "verdicts_on" ? item.condition1 : item.condition2;
    const rawRecords = keyEntry.condition1 === "raw_records" ? item.condition1 : item.condition2;

    expect(verdictsOn.hasVerifiedVerdicts).toBe(true);
    expect(verdictsOn.verdictCount).toBe(2);
    expect(verdictsOn.systemPrompt).toContain("Minimum length (R1)");
    expect(verdictsOn.systemPrompt).toContain("15");
    expect(verdictsOn.systemPrompt).toContain("20");
    expect(verdictsOn.systemPrompt).toContain("100,000 reads, 1 PASS / 0 WARN / 1 FAIL");
    expect(verdictsOn.systemPrompt).toContain("0.73+galaxy0");

    expect(rawRecords.hasVerifiedVerdicts).toBe(false);
    expect(rawRecords.verdictCount).toBe(0);
    expect(rawRecords.systemPrompt).not.toContain("Minimum length (R1)");
  });
});
