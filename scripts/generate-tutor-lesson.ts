#!/usr/bin/env npx tsx
/**
 * Generate a draft instructor-reviewable `LessonSpec` JSON file from a local
 * GTN `tutorial.md` checkout.
 *
 * Usage:
 *   npx tsx scripts/generate-tutor-lesson.ts <path/to/tutorial.md> [--out lesson.json] [--tools-only]
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { parseGtnTutorialMarkdown } from "../extensions/orbit/tutor/gtn-parser";

function gitHead(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function findWorkflows(tutorialDir: string, repoRoot: string): string[] {
  const wfDir = resolve(tutorialDir, "workflows");
  if (!existsSync(wfDir)) return [];
  return readdirSync(wfDir)
    .filter((f) => f.endsWith(".ga"))
    .sort()
    .map((f) => relative(repoRoot, resolve(wfDir, f)));
}

function main() {
  const args = process.argv.slice(2);
  const tutorialPathArg = args.find((a) => !a.startsWith("--"));
  if (!tutorialPathArg) {
    console.error(
      "Usage: npx tsx scripts/generate-tutor-lesson.ts <path/to/tutorial.md> [--out lesson.json] [--tools-only]",
    );
    process.exit(2);
  }

  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const toolsOnly = args.includes("--tools-only");

  const tutorialPath = resolve(tutorialPathArg);
  const tutorialDir = dirname(tutorialPath);
  const tutorialSlug = basename(tutorialDir);
  const topicSlug = basename(dirname(dirname(tutorialDir)));
  const repoRoot = resolve(tutorialDir, "../../../..");

  const markdown = readFileSync(tutorialPath, "utf8");
  const gtnCommit = gitHead(tutorialDir);
  const workflows = findWorkflows(tutorialDir, repoRoot);

  const spec = parseGtnTutorialMarkdown(markdown, {
    topic: topicSlug,
    tutorial: tutorialSlug,
    gtnCommit,
    workflows: workflows.length > 0 ? workflows : undefined,
    toolsOnly,
  });

  const json = `${JSON.stringify(spec, null, 2)}\n`;
  if (outPath) {
    writeFileSync(resolve(outPath), json, "utf8");
    console.error(
      `Wrote ${spec.steps.length} steps to ${outPath} (GTN commit ${gtnCommit.slice(0, 12)})`,
    );
  } else {
    process.stdout.write(json);
  }
}

main();
