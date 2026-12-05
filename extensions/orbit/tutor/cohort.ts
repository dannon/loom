/**
 * Pure-TypeScript cohort condensed aggregator for instructor office-hours triage
 * and Aim 3 evaluation. Zero Node-only imports so it runs in server, worker,
 * browser, and CLI contexts.
 */

import type { LessonSpec, StepLink, StepVerdict, StepVerdictStatus } from "./types";

export interface StudentLessonSubmission {
  studentLabel: string;
  historyId?: string;
  links: Record<string, StepLink>;
  verdicts: Record<string, StepVerdict>;
}

export interface CohortDivergenceSummary {
  label: string;
  expected?: string;
  actual?: string;
  count: number;
  students: string[];
}

export interface NumericDistribution {
  count: number;
  min: number;
  median: number;
  max: number;
}

export interface CohortStepMetricSummary {
  fastqcTotalSequences?: NumericDistribution;
  fastqcPercentGc?: NumericDistribution;
  cutadaptWrittenPercent?: NumericDistribution;
  cutadaptTooShortPercent?: NumericDistribution;
  kraken2UnclassifiedPercent?: NumericDistribution;
  kraken2ClassifiedPercent?: NumericDistribution;
}

export interface CohortFlaggedStudent {
  studentLabel: string;
  status: "differs" | "failed_job";
  reason: string;
}

export interface CohortStepSummary {
  stepIndex: number;
  stepId: string;
  stepTitle: string;
  toolName?: string;
  counts: Record<StepVerdictStatus, number>;
  flaggedStudents: CohortFlaggedStudent[];
  topDivergences: CohortDivergenceSummary[];
  metrics: CohortStepMetricSummary;
}

export interface CohortStudentSummary {
  studentLabel: string;
  historyId?: string;
  matchedCount: number;
  linkedCount: number;
  differsCount: number;
  failedCount: number;
  notCheckableCount: number;
  unlinkedCount: number;
  needsAttention: boolean;
}

export interface CohortSummary {
  lessonId: string;
  lessonTitle: string;
  totalStudents: number;
  totalSteps: number;
  students: CohortStudentSummary[];
  steps: CohortStepSummary[];
}

function computeDistribution(values: number[]): NumericDistribution | undefined {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) return undefined;
  const mid = Math.floor(finite.length / 2);
  const median = finite.length % 2 === 1 ? finite[mid]! : (finite[mid - 1]! + finite[mid]!) / 2;
  return {
    count: finite.length,
    min: finite[0]!,
    median,
    max: finite[finite.length - 1]!,
  };
}

function resolveStatus(submission: StudentLessonSubmission, stepId: string): StepVerdictStatus {
  const verdict = submission.verdicts[stepId];
  if (verdict) return verdict.status;
  return submission.links[stepId]?.datasetId ? "not_checkable" : "unlinked";
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString("en-US") : n.toFixed(1);
}

function formatStepMetricsCell(metrics: CohortStepMetricSummary): string {
  const parts: string[] = [];
  if (metrics.fastqcTotalSequences) {
    const d = metrics.fastqcTotalSequences;
    parts.push(
      `reads median ${formatNumber(Math.round(d.median))} (${formatNumber(d.min)}..${formatNumber(d.max)})`,
    );
  }
  if (metrics.fastqcPercentGc) {
    const d = metrics.fastqcPercentGc;
    parts.push(`GC ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%)`);
  }
  if (metrics.cutadaptWrittenPercent) {
    const d = metrics.cutadaptWrittenPercent;
    parts.push(`passing ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%)`);
  }
  if (metrics.kraken2UnclassifiedPercent) {
    const d = metrics.kraken2UnclassifiedPercent;
    parts.push(`unclassified ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%)`);
  }
  return parts.length > 0 ? parts.join("; ") : "--";
}

export function buildCohortSummary(
  lesson: LessonSpec,
  submissions: StudentLessonSubmission[],
): CohortSummary {
  const students: CohortStudentSummary[] = submissions.map((sub) => {
    let matchedCount = 0;
    let linkedCount = 0;
    let differsCount = 0;
    let failedCount = 0;
    let notCheckableCount = 0;
    let unlinkedCount = 0;

    for (const step of lesson.steps) {
      const status = resolveStatus(sub, step.id);
      const isLinked = Boolean(sub.links[step.id]?.datasetId || sub.verdicts[step.id]);
      if (isLinked) linkedCount += 1;

      switch (status) {
        case "matched":
          matchedCount += 1;
          break;
        case "differs":
          differsCount += 1;
          break;
        case "failed_job":
          failedCount += 1;
          break;
        case "not_checkable":
          notCheckableCount += 1;
          break;
        default:
          unlinkedCount += 1;
          break;
      }
    }

    return {
      studentLabel: sub.studentLabel,
      historyId: sub.historyId,
      matchedCount,
      linkedCount,
      differsCount,
      failedCount,
      notCheckableCount,
      unlinkedCount,
      needsAttention: differsCount > 0 || failedCount > 0,
    };
  });

  const steps: CohortStepSummary[] = lesson.steps.map((step) => {
    const counts: Record<StepVerdictStatus, number> = {
      matched: 0,
      differs: 0,
      not_checkable: 0,
      failed_job: 0,
      unlinked: 0,
    };
    const flaggedStudents: CohortFlaggedStudent[] = [];
    const divergenceMap = new Map<
      string,
      { label: string; expected?: string; actual?: string; students: Set<string> }
    >();

    const fastqcReads: number[] = [];
    const fastqcGc: number[] = [];
    const cutadaptWritten: number[] = [];
    const cutadaptTooShort: number[] = [];
    const krakenUnclassified: number[] = [];
    const krakenClassified: number[] = [];

    for (const sub of submissions) {
      const status = resolveStatus(sub, step.id);
      counts[status] += 1;

      const verdict = sub.verdicts[step.id];
      if (!verdict) continue;

      const diffs = verdict.criteria.filter((c) => c.status === "differs");
      if (status === "differs") {
        const reason =
          diffs.length > 0
            ? diffs
                .map((d) =>
                  d.expected !== undefined && d.actual !== undefined
                    ? `${d.label}: expected ${d.expected}, ran ${d.actual}`
                    : d.label,
                )
                .join("; ")
            : (verdict.notes[0] ?? "Parameter or tool mismatch");
        flaggedStudents.push({
          studentLabel: sub.studentLabel,
          status: "differs",
          reason,
        });
      } else if (status === "failed_job") {
        flaggedStudents.push({
          studentLabel: sub.studentLabel,
          status: "failed_job",
          reason: verdict.notes[0] ?? `Job state: ${verdict.jobState ?? "error"}`,
        });
      }

      for (const diff of diffs) {
        const key = `${diff.label}\u0000${diff.expected ?? ""}\u0000${diff.actual ?? ""}`;
        let entry = divergenceMap.get(key);
        if (!entry) {
          entry = {
            label: diff.label,
            expected: diff.expected,
            actual: diff.actual,
            students: new Set<string>(),
          };
          divergenceMap.set(key, entry);
        }
        entry.students.add(sub.studentLabel);
      }

      const m = verdict.outputMetrics;
      if (m?.kind === "fastqc_data") {
        if (typeof m.totalSequences === "number") fastqcReads.push(m.totalSequences);
        if (typeof m.percentGc === "number") fastqcGc.push(m.percentGc);
      } else if (m?.kind === "cutadapt_report") {
        if (typeof m.writtenPercent === "number") cutadaptWritten.push(m.writtenPercent);
        if (typeof m.tooShortPercent === "number") cutadaptTooShort.push(m.tooShortPercent);
      } else if (m?.kind === "kraken2_report") {
        if (typeof m.unclassifiedPercent === "number") {
          krakenUnclassified.push(m.unclassifiedPercent);
        }
        if (typeof m.classifiedPercent === "number") {
          krakenClassified.push(m.classifiedPercent);
        }
      }
    }

    const topDivergences: CohortDivergenceSummary[] = [...divergenceMap.values()]
      .map((entry) => {
        const sortedStudents = [...entry.students].sort((a, b) => a.localeCompare(b));
        return {
          label: entry.label,
          expected: entry.expected,
          actual: entry.actual,
          count: sortedStudents.length,
          students: sortedStudents,
        };
      })
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    return {
      stepIndex: step.index,
      stepId: step.id,
      stepTitle: step.title,
      toolName: step.toolName,
      counts,
      flaggedStudents,
      topDivergences,
      metrics: {
        fastqcTotalSequences: computeDistribution(fastqcReads),
        fastqcPercentGc: computeDistribution(fastqcGc),
        cutadaptWrittenPercent: computeDistribution(cutadaptWritten),
        cutadaptTooShortPercent: computeDistribution(cutadaptTooShort),
        kraken2UnclassifiedPercent: computeDistribution(krakenUnclassified),
        kraken2ClassifiedPercent: computeDistribution(krakenClassified),
      },
    };
  });

  return {
    lessonId: lesson.id,
    lessonTitle: lesson.title,
    totalStudents: submissions.length,
    totalSteps: lesson.steps.length,
    students,
    steps,
  };
}

export function formatCohortSummaryMarkdown(summary: CohortSummary): string {
  const needsAttention = summary.students.filter((s) => s.needsAttention);
  const completedAll = summary.students.filter(
    (s) => summary.totalSteps > 0 && s.matchedCount === summary.totalSteps,
  );

  const lines: string[] = [
    `# Cohort Condensed Report: ${summary.lessonTitle}`,
    "",
    `- **Lesson ID:** \`${summary.lessonId}\``,
    `- **Students:** ${summary.totalStudents} (${completedAll.length} matched all ${summary.totalSteps} steps; ${needsAttention.length} flagged for triage)`,
    "",
    "## Step Overview",
    "",
    "| # | Step | Matched | Differs | Failed | Unlinked | Cohort Metrics (median [min..max]) |",
    "| - | - | - | - | - | - | - |",
  ];

  for (const step of summary.steps) {
    lines.push(
      `| ${step.stepIndex} | ${escapeCell(step.stepTitle)} | ${step.counts.matched} | ${step.counts.differs} | ${step.counts.failed_job} | ${step.counts.unlinked} | ${escapeCell(formatStepMetricsCell(step.metrics))} |`,
    );
  }

  const stepsWithIssues = summary.steps.filter(
    (s) => s.topDivergences.length > 0 || s.flaggedStudents.length > 0,
  );
  if (stepsWithIssues.length > 0) {
    lines.push("", "## Office-Hours Triage & Top Divergences");
    for (const step of stepsWithIssues) {
      lines.push("", `### Step ${step.stepIndex}: ${step.stepTitle}`);
      for (const div of step.topDivergences) {
        const detail =
          div.expected !== undefined && div.actual !== undefined
            ? `expected \`${div.expected}\`, ran \`${div.actual}\``
            : "differs from lesson";
        lines.push(
          `- **${div.label}** (${div.count}/${summary.totalStudents}): ${detail} -- ${div.students.join(", ")}`,
        );
      }
      const failed = step.flaggedStudents.filter((f) => f.status === "failed_job");
      for (const item of failed) {
        lines.push(`- **Failed job** (${item.studentLabel}): ${item.reason}`);
      }
    }
  }

  if (summary.students.length > 0) {
    lines.push(
      "",
      "## Student Rollup",
      "",
      "| Student | Matched | Linked | Differs | Failed | Status |",
      "| - | - | - | - | - | - |",
    );
    for (const student of summary.students) {
      const status =
        student.failedCount > 0
          ? "Needs help (failed job)"
          : student.differsCount > 0
            ? "Needs review (diffs)"
            : student.matchedCount === summary.totalSteps && summary.totalSteps > 0
              ? "Complete"
              : "In progress";
      lines.push(
        `| ${escapeCell(student.studentLabel)} | ${student.matchedCount}/${summary.totalSteps} | ${student.linkedCount} | ${student.differsCount} | ${student.failedCount} | ${status} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
