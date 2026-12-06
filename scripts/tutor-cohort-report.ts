#!/usr/bin/env npx tsx
/**
 * Aggregate multiple student lesson submissions into an instructor condensed
 * cohort report for BioDIGS office-hours triage and Aim 3 evaluation.
 *
 * Usage:
 *   npx tsx scripts/tutor-cohort-report.ts <lesson.json> <submissions.json> [--out report.md] [--verified-only]
 *
 * `submissions.json` may be an array (or `{ submissions: [...] }`) of either Orbit
 * `StudentLessonSubmission` records or exported Galaxy `LessonProgressReportResponse`
 * objects carrying `cohort_submission` / `lesson_state`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildCohortSummary,
  formatCohortSummaryMarkdown,
  normalizeStudentSubmissions,
} from "../extensions/orbit/tutor/cohort";
import type { LessonSpec } from "../extensions/orbit/tutor/types";

function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a, idx) => !a.startsWith("--") && args[idx - 1] !== "--out");
  if (positional.length < 2) {
    console.error(
      "Usage: npx tsx scripts/tutor-cohort-report.ts <lesson.json> <submissions.json> [--out report.md] [--verified-only]",
    );
    process.exit(2);
  }

  const [lessonPath, submissionsPath] = positional;
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const verifiedOnly = args.includes("--verified-only");

  const lesson = JSON.parse(readFileSync(resolve(lessonPath!), "utf8")) as LessonSpec;
  const allSubmissions = normalizeStudentSubmissions(
    JSON.parse(readFileSync(resolve(submissionsPath!), "utf8")),
  );
  const submissions = verifiedOnly
    ? allSubmissions.filter((s) => s.verified !== false)
    : allSubmissions;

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
