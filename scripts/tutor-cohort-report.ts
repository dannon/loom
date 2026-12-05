#!/usr/bin/env npx tsx
/**
 * Aggregate multiple student lesson submissions into an instructor condensed
 * cohort report for BioDIGS office-hours triage and Aim 3 evaluation.
 *
 * Usage:
 *   npx tsx scripts/tutor-cohort-report.ts <lesson.json> <submissions.json> [--out report.md]
 *
 * `submissions.json` may be either an array of `StudentLessonSubmission` objects
 * or an object `{ submissions: StudentLessonSubmission[] }`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildCohortSummary,
  formatCohortSummaryMarkdown,
  type StudentLessonSubmission,
} from "../extensions/orbit/tutor/cohort";
import type { LessonSpec } from "../extensions/orbit/tutor/types";

function parseSubmissions(raw: unknown): StudentLessonSubmission[] {
  if (Array.isArray(raw)) {
    return raw as StudentLessonSubmission[];
  }
  if (
    raw &&
    typeof raw === "object" &&
    Array.isArray((raw as { submissions?: unknown }).submissions)
  ) {
    return (raw as { submissions: StudentLessonSubmission[] }).submissions;
  }
  throw new Error("submissions.json must be a JSON array or an object with a `submissions` array");
}

function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a, idx) => !a.startsWith("--") && args[idx - 1] !== "--out");
  if (positional.length < 2) {
    console.error(
      "Usage: npx tsx scripts/tutor-cohort-report.ts <lesson.json> <submissions.json> [--out report.md]",
    );
    process.exit(2);
  }

  const [lessonPath, submissionsPath] = positional;
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;

  const lesson = JSON.parse(readFileSync(resolve(lessonPath!), "utf8")) as LessonSpec;
  const submissions = parseSubmissions(JSON.parse(readFileSync(resolve(submissionsPath!), "utf8")));

  const summary = buildCohortSummary(lesson, submissions);
  const markdown = formatCohortSummaryMarkdown(summary);

  if (outPath) {
    writeFileSync(resolve(outPath), markdown, "utf8");
    console.error(
      `Wrote cohort report for ${summary.totalStudents} students across ${summary.totalSteps} steps to ${outPath}`,
    );
  } else {
    process.stdout.write(markdown);
  }
}

main();
