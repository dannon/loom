import { describe, expect, it } from "vitest";
import {
  buildCohortSummary,
  formatCohortSummaryMarkdown,
  normalizeStudentSubmissions,
  type StudentLessonSubmission,
} from "./cohort";
import type { LessonSpec } from "./types";

const SAMPLE_LESSON: LessonSpec = {
  schemaVersion: 1,
  id: "gtn-biodigs-qc",
  title: "BioDIGS Quality Control",
  objectives: ["Inspect read quality", "Trim low-quality bases"],
  keyPoints: ["Verify adapter removal"],
  source: {
    topic: "sequence-analysis",
    tutorial: "quality-control",
    gtnCommit: "abc1234",
  },
  reviewed: true,
  steps: [
    {
      id: "step-01-fastqc",
      index: 1,
      section: "QC",
      title: "Run FastQC",
      kind: "tool",
      toolName: "FastQC",
      toolRepo: "fastqc",
      inputs: [],
      settings: [],
      upstreamStepIds: [],
      outputParser: "fastqc_data",
      questions: [],
    },
    {
      id: "step-02-cutadapt",
      index: 2,
      section: "Trimming",
      title: "Trim with Cutadapt",
      kind: "tool",
      toolName: "Cutadapt",
      toolRepo: "cutadapt",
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
    {
      id: "step-03-kraken2",
      index: 3,
      section: "Taxonomy",
      title: "Classify with Kraken2",
      kind: "tool",
      toolName: "Kraken2",
      toolRepo: "kraken2",
      inputs: [],
      settings: [],
      upstreamStepIds: ["step-02-cutadapt"],
      outputParser: "kraken2_report",
      questions: [],
    },
  ],
};

describe("buildCohortSummary and formatCohortSummaryMarkdown", () => {
  it("aggregates per-step counts, top parameter divergences, and metric distributions", () => {
    const submissions: StudentLessonSubmission[] = [
      {
        studentLabel: "student-a",
        links: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            datasetId: "d1",
            linkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            datasetId: "d2",
            linkedAt: "2026-12-05T00:00:00Z",
          },
          "step-03-kraken2": {
            stepId: "step-03-kraken2",
            datasetId: "d3",
            linkedAt: "2026-12-05T00:00:00Z",
          },
        },
        verdicts: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            stepTitle: "Run FastQC",
            status: "matched",
            datasetId: "d1",
            datasetName: "FastQC RawData",
            criteria: [],
            outputMetrics: {
              kind: "fastqc_data",
              totalSequences: 100000,
              percentGc: 51,
              modules: {},
              passCount: 9,
              warnCount: 1,
              failCount: 0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            stepTitle: "Trim with Cutadapt",
            status: "matched",
            datasetId: "d2",
            datasetName: "Cutadapt Report",
            criteria: [],
            outputMetrics: {
              kind: "cutadapt_report",
              paired: true,
              writtenPercent: 96.0,
              tooShortPercent: 4.0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
          "step-03-kraken2": {
            stepId: "step-03-kraken2",
            stepTitle: "Classify with Kraken2",
            status: "matched",
            datasetId: "d3",
            datasetName: "Kraken2 Report",
            criteria: [],
            outputMetrics: {
              kind: "kraken2_report",
              unclassifiedPercent: 18.5,
              classifiedPercent: 81.5,
              topDomains: [],
              topGenera: [],
              topSpecies: [],
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
        },
      },
      {
        studentLabel: "student-b",
        links: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            datasetId: "d4",
            linkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            datasetId: "d5",
            linkedAt: "2026-12-05T00:00:00Z",
          },
        },
        verdicts: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            stepTitle: "Run FastQC",
            status: "matched",
            datasetId: "d4",
            datasetName: "FastQC RawData",
            criteria: [],
            outputMetrics: {
              kind: "fastqc_data",
              totalSequences: 120000,
              percentGc: 53,
              modules: {},
              passCount: 9,
              warnCount: 1,
              failCount: 0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            stepTitle: "Trim with Cutadapt",
            status: "differs",
            datasetId: "d5",
            datasetName: "Cutadapt Report",
            criteria: [
              {
                kind: "setting",
                label: "Filter Options > Minimum length (R1)",
                status: "differs",
                expected: "20",
                actual: "0",
              },
            ],
            outputMetrics: {
              kind: "cutadapt_report",
              paired: true,
              writtenPercent: 99.0,
              tooShortPercent: 0.0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
        },
      },
      {
        studentLabel: "student-c",
        links: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            datasetId: "d6",
            linkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            datasetId: "d7",
            linkedAt: "2026-12-05T00:00:00Z",
          },
          "step-03-kraken2": {
            stepId: "step-03-kraken2",
            datasetId: "d8",
            linkedAt: "2026-12-05T00:00:00Z",
          },
        },
        verdicts: {
          "step-01-fastqc": {
            stepId: "step-01-fastqc",
            stepTitle: "Run FastQC",
            status: "matched",
            datasetId: "d6",
            datasetName: "FastQC RawData",
            criteria: [],
            outputMetrics: {
              kind: "fastqc_data",
              totalSequences: 80000,
              percentGc: 49,
              modules: {},
              passCount: 8,
              warnCount: 2,
              failCount: 0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
          "step-02-cutadapt": {
            stepId: "step-02-cutadapt",
            stepTitle: "Trim with Cutadapt",
            status: "differs",
            datasetId: "d7",
            datasetName: "Cutadapt Report",
            criteria: [
              {
                kind: "setting",
                label: "Filter Options > Minimum length (R1)",
                status: "differs",
                expected: "20",
                actual: "0",
              },
            ],
            outputMetrics: {
              kind: "cutadapt_report",
              paired: true,
              writtenPercent: 98.0,
              tooShortPercent: 0.0,
            },
            notes: [],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
          "step-03-kraken2": {
            stepId: "step-03-kraken2",
            stepTitle: "Classify with Kraken2",
            status: "failed_job",
            datasetId: "d8",
            datasetName: "Kraken2 Report",
            jobState: "error",
            criteria: [],
            notes: ["Out of memory loading database"],
            questions: [],
            checkedAt: "2026-12-05T00:00:00Z",
          },
        },
      },
    ];

    const summary = buildCohortSummary(SAMPLE_LESSON, submissions);
    expect(summary.totalStudents).toBe(3);
    expect(summary.totalSteps).toBe(3);

    const step1 = summary.steps[0]!;
    expect(step1.counts.matched).toBe(3);
    expect(step1.metrics.fastqcTotalSequences).toEqual({
      count: 3,
      min: 80000,
      median: 100000,
      max: 120000,
    });

    const step2 = summary.steps[1]!;
    expect(step2.counts).toEqual({
      matched: 1,
      differs: 2,
      not_checkable: 0,
      failed_job: 0,
      unlinked: 0,
    });
    expect(step2.topDivergences).toEqual([
      {
        label: "Filter Options > Minimum length (R1)",
        expected: "20",
        actual: "0",
        count: 2,
        students: ["student-b", "student-c"],
      },
    ]);
    expect(step2.metrics.cutadaptWrittenPercent?.median).toBe(98.0);

    const step3 = summary.steps[2]!;
    expect(step3.counts.matched).toBe(1);
    expect(step3.counts.failed_job).toBe(1);
    expect(step3.counts.unlinked).toBe(1);
    expect(step3.metrics.kraken2UnclassifiedPercent?.median).toBe(18.5);

    expect(summary.students.find((s) => s.studentLabel === "student-a")?.needsAttention).toBe(
      false,
    );
    expect(summary.students.find((s) => s.studentLabel === "student-b")?.needsAttention).toBe(true);
    expect(summary.students.find((s) => s.studentLabel === "student-c")?.failedCount).toBe(1);

    const md = formatCohortSummaryMarkdown(summary);
    expect(md).toContain("# Cohort Condensed Report: BioDIGS Quality Control");
    expect(md).toContain("Filter Options &gt; Minimum length (R1)** (2/3)");
    expect(md).toContain("student-b, student-c");
    expect(md).toContain("Out of memory loading database");
    expect(md).toContain("reads median 100,000 (80,000..120,000, n=3)");
    expect(md).toContain("passing 98.0% (96.0..99.0%, n=3)");
    expect(md).toContain("unclassified 18.5% (18.5..18.5%, n=1)");
    expect(md).toContain("| Not Checkable |");
    expect(md).not.toContain("\u2014");
  });

  it("handles duplicate labels, sparse/malformed verdicts, Galaxy exports, and safe Markdown escaping", () => {
    const raw = [
      {
        conversation_id: "conv-1",
        cohort_submission: {
          student_id: "u-1",
          student_label: "Alex <script>",
          verified: true,
          links: {
            "step-02-cutadapt": { dataset_id: "d-1", dataset_hid: 2 },
          },
          verified_verdicts: {
            "step-02-cutadapt": {
              status: "differs",
              datasetId: "d-1",
              criteria: [{ label: "Min `len`", status: "differs", expected: "20", actual: "0" }],
            },
          },
        },
      },
      {
        conversation_id: "conv-2",
        cohort_submission: {
          student_id: "u-2",
          student_label: "Alex <script>",
          verified: false,
          links: {
            "step-02-cutadapt": { dataset_id: "d-2", dataset_hid: 3 },
          },
          verdicts: {
            "step-02-cutadapt": {
              status: "differs",
              datasetId: "d-2",
              criteria: [{ label: "Min `len`", status: "differs", expected: "20", actual: "0" }],
            },
          },
        },
      },
      {
        // Sparse / malformed verdict + mismatched datasetId + unknown status: must not throw or NaN.
        studentLabel: "sparse-student",
        links: {
          "step-01-fastqc": { dataset_id: "d-real" },
          "step-03-kraken2": { dataset_id: "d-k2" },
        },
        verdicts: {
          "step-01-fastqc": { status: "not_a_real_status", datasetId: "d-real" },
          "step-02-cutadapt": { status: "matched", datasetId: "d-unlinked" },
          // Verdict with omitted datasetId must be rejected as not_checkable, never matched.
          "step-03-kraken2": { status: "matched" },
        },
      },
      {
        // Duplicate student_id for u-1 (older preview conversation) must deduplicate in favor of verified u-1.
        conversation_id: "conv-1-older",
        cohort_submission: {
          student_id: "u-1",
          student_label: "Alex <script>",
          verified: false,
          links: {},
          verdicts: {},
        },
      },
    ];

    const normalized = normalizeStudentSubmissions(raw);
    const summary = buildCohortSummary(SAMPLE_LESSON, normalized);

    expect(summary.totalStudents).toBe(3);
    // Omitted `verified` defaults to false, so only u-1 (explicitly verified: true) counts as verified.
    expect(summary.verifiedStudents).toBe(1);
    // Both distinct students named "Alex <script>" must be counted in divergence frequency.
    const step2 = summary.steps[1]!;
    expect(step2.topDivergences[0]?.count).toBe(2);
    // Unlinked step with stray verdict stays unlinked (never inflates linkedCount or matched).
    expect(step2.counts.unlinked).toBe(1);
    expect(step2.counts.matched).toBe(0);
    // Verdict with empty datasetId is rejected as not_checkable.
    expect(summary.steps[2]!.counts.matched).toBe(0);
    expect(summary.steps[2]!.counts.not_checkable).toBe(1);
    // Unknown status normalized to not_checkable, never NaN, and counts sum to 3.
    const step1 = summary.steps[0]!;
    expect(step1.counts.not_checkable).toBe(1);
    const step1Sum = Object.values(step1.counts).reduce((a, b) => a + b, 0);
    expect(step1Sum).toBe(3);

    const md = formatCohortSummaryMarkdown(summary);
    expect(md).toContain("Alex &lt;script&gt;");
    expect(md).toContain("Min \\`len\\`");
    expect(md).toContain("Preview only");
  });

  it("handles empty cohorts cleanly", () => {
    const summary = buildCohortSummary(SAMPLE_LESSON, []);
    expect(summary.totalStudents).toBe(0);
    const md = formatCohortSummaryMarkdown(summary);
    expect(md).toContain("0 (0 matched all 3 steps; 0 flagged for triage)");
  });
});
