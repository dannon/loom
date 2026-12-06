/**
 * Pure-TypeScript cohort condensed aggregator for instructor office-hours triage
 * and Aim 3 evaluation. Zero Node-only imports so it runs in server, worker,
 * browser, and CLI contexts.
 */

import type {
  CriterionVerdict,
  LessonSpec,
  ParsedOutputMetrics,
  StepLink,
  StepVerdict,
  StepVerdictStatus,
} from "./types";

const VALID_STATUSES = new Set<StepVerdictStatus>([
  "matched",
  "differs",
  "not_checkable",
  "failed_job",
  "unlinked",
]);

export interface StudentLessonSubmission {
  /** Stable unique student/submission identifier (used for deduplication; falls back to submission index). */
  studentId?: string;
  /** Human-readable display label (e.g. anonymized handle or seat label). */
  studentLabel: string;
  historyId?: string;
  /** Whether verdicts came from authoritative server-side verification (false = browser preview). */
  verified?: boolean;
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
  studentId: string;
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
  studentId: string;
  studentLabel: string;
  historyId?: string;
  verified: boolean;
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
  verifiedStudents: number;
  totalSteps: number;
  students: CohortStudentSummary[];
  steps: CohortStepSummary[];
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function normalizeStatus(raw: unknown): StepVerdictStatus {
  if (typeof raw === "string" && VALID_STATUSES.has(raw as StepVerdictStatus)) {
    return raw as StepVerdictStatus;
  }
  return "not_checkable";
}

function normalizeLink(stepId: string, raw: unknown): StepLink | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const datasetId =
    typeof rec.datasetId === "string"
      ? rec.datasetId
      : typeof rec.dataset_id === "string"
        ? rec.dataset_id
        : "";
  if (!datasetId) return undefined;
  const hidRaw = rec.datasetHid ?? rec.dataset_hid;
  const nameRaw = rec.datasetName ?? rec.dataset_name;
  const linkedAtRaw = rec.linkedAt ?? rec.linked_at;
  return {
    stepId,
    datasetId,
    datasetHid: typeof hidRaw === "number" && Number.isFinite(hidRaw) ? hidRaw : undefined,
    datasetName: typeof nameRaw === "string" ? nameRaw : undefined,
    linkedAt: typeof linkedAtRaw === "string" ? linkedAtRaw : "",
  };
}

function normalizeCriteria(raw: unknown): CriterionVerdict[] {
  if (!Array.isArray(raw)) return [];
  const out: CriterionVerdict[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.label !== "string") continue;
    const status =
      rec.status === "matched" || rec.status === "differs" || rec.status === "not_checkable"
        ? rec.status
        : "not_checkable";
    const kind =
      rec.kind === "tool" || rec.kind === "setting" || rec.kind === "input" || rec.kind === "format"
        ? rec.kind
        : "setting";
    out.push({
      kind,
      label: rec.label,
      status,
      expected: typeof rec.expected === "string" ? rec.expected : undefined,
      actual: typeof rec.actual === "string" ? rec.actual : undefined,
      note: typeof rec.note === "string" ? rec.note : undefined,
    });
  }
  return out;
}

function normalizeVerdict(stepId: string, raw: unknown): StepVerdict | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const datasetId =
    typeof rec.datasetId === "string"
      ? rec.datasetId
      : typeof rec.dataset_id === "string"
        ? rec.dataset_id
        : "";
  const datasetName =
    typeof rec.datasetName === "string"
      ? rec.datasetName
      : typeof rec.dataset_name === "string"
        ? rec.dataset_name
        : datasetId;
  const notes = Array.isArray(rec.notes)
    ? rec.notes.filter((n): n is string => typeof n === "string")
    : [];
  return {
    stepId: typeof rec.stepId === "string" ? rec.stepId : stepId,
    stepTitle: typeof rec.stepTitle === "string" ? rec.stepTitle : stepId,
    status: normalizeStatus(rec.status),
    datasetId,
    datasetName,
    datasetHid:
      typeof rec.datasetHid === "number" && Number.isFinite(rec.datasetHid)
        ? rec.datasetHid
        : undefined,
    jobId: typeof rec.jobId === "string" ? rec.jobId : undefined,
    jobState: typeof rec.jobState === "string" ? rec.jobState : undefined,
    toolId: typeof rec.toolId === "string" ? rec.toolId : undefined,
    toolVersion: typeof rec.toolVersion === "string" ? rec.toolVersion : undefined,
    criteria: normalizeCriteria(rec.criteria),
    outputMetrics: asRecord(rec.outputMetrics) as ParsedOutputMetrics | undefined,
    notes,
    questions: Array.isArray(rec.questions) ? (rec.questions as StepVerdict["questions"]) : [],
    checkedAt: typeof rec.checkedAt === "string" ? rec.checkedAt : "",
  };
}

/**
 * Normalize raw JSON (either Orbit `StudentLessonSubmission` records or exported
 * Galaxy `LessonProgressReportResponse` / conversation `lesson_state` objects) into
 * safe `StudentLessonSubmission` objects that never crash aggregation or produce `NaN`.
 */
export function normalizeStudentSubmissions(raw: unknown): StudentLessonSubmission[] {
  const list = Array.isArray(raw)
    ? raw
    : asRecord(raw) && Array.isArray(asRecord(raw)!.submissions)
      ? (asRecord(raw)!.submissions as unknown[])
      : undefined;
  if (!list) {
    throw new Error(
      "Expected a JSON array of submissions or an object with a `submissions` array.",
    );
  }

  return list.map((item, idx) => {
    const rec = asRecord(item);
    if (!rec) {
      throw new Error(`Submission at index ${idx} must be a JSON object.`);
    }
    // Support Galaxy `LessonProgressReportResponse` carrying a `cohort_submission` bridge object.
    const nested = asRecord(rec.cohort_submission) ?? rec;
    const lessonState = asRecord(nested.lesson_state);

    const rawLinks = asRecord(nested.links) ?? asRecord(lessonState?.links) ?? {};
    const rawVerdicts =
      asRecord(nested.verified_verdicts) ??
      asRecord(nested.verdicts) ??
      asRecord(lessonState?.verdicts) ??
      {};

    const links: Record<string, StepLink> = {};
    for (const [stepId, val] of Object.entries(rawLinks)) {
      const normalized = normalizeLink(stepId, val);
      if (normalized) links[stepId] = normalized;
    }

    const verdicts: Record<string, StepVerdict> = {};
    for (const [stepId, val] of Object.entries(rawVerdicts)) {
      const normalized = normalizeVerdict(stepId, val);
      if (normalized) verdicts[stepId] = normalized;
    }

    const studentId =
      typeof nested.studentId === "string" && nested.studentId
        ? nested.studentId
        : typeof nested.student_id === "string" && nested.student_id
          ? nested.student_id
          : typeof rec.conversation_id === "string" && rec.conversation_id
            ? `conv:${rec.conversation_id}`
            : `submission-${idx + 1}`;
    const studentLabel =
      typeof nested.studentLabel === "string" && nested.studentLabel.trim()
        ? nested.studentLabel.trim()
        : typeof nested.student_label === "string" && nested.student_label.trim()
          ? nested.student_label.trim()
          : studentId;
    const historyId =
      typeof nested.historyId === "string"
        ? nested.historyId
        : typeof nested.history_id === "string"
          ? nested.history_id
          : undefined;
    // Never default unattested payloads to verified: require explicit `verified: true`.
    const verified = nested.verified === true;

    return {
      studentId,
      studentLabel,
      historyId,
      verified,
      links,
      verdicts,
    };
  });
}

function computeDistribution(values: number[]): NumericDistribution | undefined {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) return undefined;
  const mid = Math.floor(finite.length / 2);
  const lo = finite[mid - 1]!;
  const hi = finite[mid]!;
  const median = finite.length % 2 === 1 ? hi : lo + (hi - lo) / 2;
  return {
    count: finite.length,
    min: finite[0]!,
    median,
    max: finite[finite.length - 1]!,
  };
}

/**
 * Resolve a step's authoritative status and matching verdict.
 * A verdict is accepted ONLY when the step has a current link AND the verdict
 * specifies a non-empty matching `datasetId` (and matching `stepId` if set).
 */
function resolveBoundStep(
  submission: StudentLessonSubmission,
  stepId: string,
): { linked: boolean; status: StepVerdictStatus; verdict?: StepVerdict } {
  const link = submission.links?.[stepId];
  if (!link?.datasetId) {
    return { linked: false, status: "unlinked" };
  }
  const rawVerdict = submission.verdicts?.[stepId];
  if (!rawVerdict) {
    return { linked: true, status: "not_checkable" };
  }
  if (!rawVerdict.datasetId || rawVerdict.datasetId !== link.datasetId) {
    return { linked: true, status: "not_checkable" };
  }
  if (rawVerdict.stepId && rawVerdict.stepId !== stepId) {
    return { linked: true, status: "not_checkable" };
  }
  const status = normalizeStatus(rawVerdict.status);
  if (status === "unlinked") {
    return { linked: true, status: "not_checkable" };
  }
  return { linked: true, status, verdict: rawVerdict };
}

/** Context-safe Markdown escaping for inline text and table cells (neutralizes pipes, backticks, HTML, links). */
function escapeMdSafe(text: string): string {
  return text
    .replace(/\r\n?|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .trim();
}

/** Render a safe Markdown inline code span using a delimiter longer than any backtick run in `text`. */
function formatCodeSpan(text: string): string {
  const singleLine = text.replace(/\r\n?|\n/g, " ").trim();
  const runs = singleLine.match(/`+/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const delim = "`".repeat(maxRun + 1);
  const needsPad = singleLine.startsWith("`") || singleLine.endsWith("`");
  return needsPad ? `${delim} ${singleLine} ${delim}` : `${delim}${singleLine}${delim}`;
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString("en-US") : n.toFixed(1);
}

function formatStepMetricsCell(metrics: CohortStepMetricSummary): string {
  const parts: string[] = [];
  if (metrics.fastqcTotalSequences) {
    const d = metrics.fastqcTotalSequences;
    parts.push(
      `reads median ${formatNumber(Math.round(d.median))} (${formatNumber(d.min)}..${formatNumber(d.max)}, n=${d.count})`,
    );
  }
  if (metrics.fastqcPercentGc) {
    const d = metrics.fastqcPercentGc;
    parts.push(
      `GC ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%, n=${d.count})`,
    );
  }
  if (metrics.cutadaptWrittenPercent) {
    const d = metrics.cutadaptWrittenPercent;
    parts.push(
      `passing ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%, n=${d.count})`,
    );
  }
  if (metrics.cutadaptTooShortPercent) {
    const d = metrics.cutadaptTooShortPercent;
    parts.push(
      `too short ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%, n=${d.count})`,
    );
  }
  if (metrics.kraken2UnclassifiedPercent) {
    const d = metrics.kraken2UnclassifiedPercent;
    parts.push(
      `unclassified ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%, n=${d.count})`,
    );
  }
  if (metrics.kraken2ClassifiedPercent) {
    const d = metrics.kraken2ClassifiedPercent;
    parts.push(
      `classified ${d.median.toFixed(1)}% (${d.min.toFixed(1)}..${d.max.toFixed(1)}%, n=${d.count})`,
    );
  }
  return parts.length > 0 ? parts.join("; ") : "--";
}

export function buildCohortSummary(
  lesson: LessonSpec,
  submissions: StudentLessonSubmission[],
): CohortSummary {
  const explicitIds = new Set(
    submissions.map((s) => s.studentId?.trim()).filter((id): id is string => Boolean(id)),
  );
  let autoCounter = 0;
  const nextAutoId = (): string => {
    let candidate = `submission-${++autoCounter}`;
    while (explicitIds.has(candidate)) {
      candidate = `submission-${++autoCounter}`;
    }
    explicitIds.add(candidate);
    return candidate;
  };

  // Deduplicate repeated submissions for the same studentId so totals, step counts,
  // metrics, and divergences always describe the exact same student population.
  // Policy: prefer verified over unverified, then more linked steps, then later entry.
  const dedupedById = new Map<
    string,
    {
      studentId: string;
      studentLabel: string;
      verified: boolean;
      linkedCount: number;
      sub: StudentLessonSubmission;
    }
  >();
  for (const sub of submissions) {
    const studentId = sub.studentId?.trim() || nextAutoId();
    const studentLabel = sub.studentLabel?.trim() || studentId;
    const verified = sub.verified === true;
    const linkedCount = lesson.steps.filter((s) => Boolean(sub.links?.[s.id]?.datasetId)).length;
    const existing = dedupedById.get(studentId);
    const shouldReplace =
      !existing ||
      (verified && !existing.verified) ||
      (verified === existing.verified && linkedCount >= existing.linkedCount);
    if (shouldReplace) {
      dedupedById.set(studentId, { studentId, studentLabel, verified, linkedCount, sub });
    }
  }
  const keyedSubmissions = [...dedupedById.values()];

  const students: CohortStudentSummary[] = keyedSubmissions.map(
    ({ studentId, studentLabel, verified, sub }) => {
      let matchedCount = 0;
      let linkedCount = 0;
      let differsCount = 0;
      let failedCount = 0;
      let notCheckableCount = 0;
      let unlinkedCount = 0;

      for (const step of lesson.steps) {
        const { linked, status } = resolveBoundStep(sub, step.id);
        if (linked) linkedCount += 1;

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
        studentId,
        studentLabel,
        historyId: sub.historyId,
        verified,
        matchedCount,
        linkedCount,
        differsCount,
        failedCount,
        notCheckableCount,
        unlinkedCount,
        needsAttention: differsCount > 0 || failedCount > 0,
      };
    },
  );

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
      { label: string; expected?: string; actual?: string; students: Map<string, string> }
    >();

    const fastqcReads: number[] = [];
    const fastqcGc: number[] = [];
    const cutadaptWritten: number[] = [];
    const cutadaptTooShort: number[] = [];
    const krakenUnclassified: number[] = [];
    const krakenClassified: number[] = [];

    for (const { studentId, studentLabel, sub } of keyedSubmissions) {
      const { status, verdict } = resolveBoundStep(sub, step.id);
      counts[status] += 1;

      if (!verdict) continue;

      const criteria = Array.isArray(verdict.criteria) ? verdict.criteria : [];
      const notes = Array.isArray(verdict.notes) ? verdict.notes : [];
      const diffs = criteria.filter((c) => c && c.status === "differs");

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
            : (notes[0] ?? "Parameter or tool mismatch");
        flaggedStudents.push({
          studentId,
          studentLabel,
          status: "differs",
          reason,
        });
      } else if (status === "failed_job") {
        flaggedStudents.push({
          studentId,
          studentLabel,
          status: "failed_job",
          reason: notes[0] ?? `Job state: ${verdict.jobState ?? "error"}`,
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
            students: new Map<string, string>(),
          };
          divergenceMap.set(key, entry);
        }
        entry.students.set(studentId, studentLabel);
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
        const sortedLabels = [...entry.students.values()].sort((a, b) => a.localeCompare(b));
        return {
          label: entry.label,
          expected: entry.expected,
          actual: entry.actual,
          count: entry.students.size,
          students: sortedLabels,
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
    totalStudents: keyedSubmissions.length,
    verifiedStudents: students.filter((s) => s.verified).length,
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
  const unverifiedCount = summary.totalStudents - summary.verifiedStudents;

  const lines: string[] = [
    `# Cohort Condensed Report: ${escapeMdSafe(summary.lessonTitle)}`,
    "",
    `- **Lesson ID:** ${formatCodeSpan(summary.lessonId)}`,
    `- **Students:** ${summary.totalStudents} (${completedAll.length} matched all ${summary.totalSteps} steps; ${needsAttention.length} flagged for triage${unverifiedCount > 0 ? `; ${unverifiedCount} unverified preview(s)` : ""})`,
    "",
    "## Step Overview",
    "",
    "| # | Step | Matched | Differs | Failed | Not Checkable | Unlinked | Cohort Metrics (median [min..max, n]) |",
    "| - | - | - | - | - | - | - | - |",
  ];

  for (const step of summary.steps) {
    lines.push(
      `| ${step.stepIndex} | ${escapeMdSafe(step.stepTitle)} | ${step.counts.matched} | ${step.counts.differs} | ${step.counts.failed_job} | ${step.counts.not_checkable} | ${step.counts.unlinked} | ${escapeMdSafe(formatStepMetricsCell(step.metrics))} |`,
    );
  }

  const stepsWithIssues = summary.steps.filter(
    (s) => s.topDivergences.length > 0 || s.flaggedStudents.length > 0,
  );
  if (stepsWithIssues.length > 0) {
    lines.push("", "## Office-Hours Triage & Top Divergences");
    for (const step of stepsWithIssues) {
      lines.push("", `### Step ${step.stepIndex}: ${escapeMdSafe(step.stepTitle)}`);
      for (const div of step.topDivergences) {
        const detail =
          div.expected !== undefined && div.actual !== undefined
            ? `expected ${formatCodeSpan(div.expected)}, ran ${formatCodeSpan(div.actual)}`
            : "differs from lesson";
        lines.push(
          `- **${escapeMdSafe(div.label)}** (${div.count}/${summary.totalStudents}): ${detail} -- ${div.students.map(escapeMdSafe).join(", ")}`,
        );
      }
      const failed = step.flaggedStudents.filter((f) => f.status === "failed_job");
      for (const item of failed) {
        lines.push(
          `- **Failed job** (${escapeMdSafe(item.studentLabel)}): ${escapeMdSafe(item.reason)}`,
        );
      }
    }
  }

  if (summary.students.length > 0) {
    lines.push(
      "",
      "## Student Rollup",
      "",
      "| Student | Verified | Matched | Linked | Differs | Failed | Status |",
      "| - | - | - | - | - | - | - |",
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
        `| ${escapeMdSafe(student.studentLabel)} | ${student.verified ? "Yes" : "Preview only"} | ${student.matchedCount}/${summary.totalSteps} | ${student.linkedCount} | ${student.differsCount} | ${student.failedCount} | ${status} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
