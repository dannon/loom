/**
 * Offline evaluation and Aim 3 blind-replay harness for Orbit's Galaxy Tutor.
 *
 * 1. Deterministic regression checks derived from Galaxy's reviewed `tutor-regressions.json`
 *    corpus (citation provenance, raw source-ID leaks, unverified tool ID invention,
 *    known bioinformatics/Galaxy factual traps, and open-ended pipeline dumps).
 * 2. Aim 3 offline replay / ablation harness comparing Condition A (verdicts-on:
 *    deterministic `StepVerdict` + report highlights injected) vs. Condition B
 *    (raw-job-records ablation) in blinded pairs with a separate answer key.
 */

import { buildCondensedHistory, checkLessonStep, formatCondensedHistoryMarkdown } from "../checker";
import { validateAndRenderTutorCitations } from "../citations";
import { buildTutorSystemPrompt } from "../prompt";
import type { GalaxyReadClient, LessonSpec, StepLink, StepVerdict, TutorGtnResult } from "../types";

export interface TutorRegressionCase {
  name: string;
  query: string;
  scenario: string;
  expectation: string;
  pair_id?: string;
  answer_kind?: "observed" | "corrected";
  label_status?: string;
  response?: string;
  recorded_output?: {
    content?: string;
    attempts?: Array<{
      retrieved_materials?: Array<{
        id?: string;
        title?: string;
        url?: string;
        topic?: string;
        excerpt?: string;
      }>;
    }>;
  };
  expected_overall?: "pass" | "fail" | "unresolved";
  review_reason?: string;
}

export interface DeterministicViolation {
  code:
    | "unverified_citation"
    | "off_topic_job_citation"
    | "raw_source_id_leak"
    | "unverified_tool_id"
    | "false_execution_claim"
    | "fastq_grep_at_bug"
    | "fastqc_zip_output_myth"
    | "pipeline_dump_on_open_ended";
  message: string;
  evidence?: string;
}

export interface DeterministicEvalResult {
  passed: boolean;
  violations: DeterministicViolation[];
  renderedText: string;
}

export interface EvaluateTutorReplyOptions {
  query: string;
  reply: string;
  retrievedSources?: ReadonlyMap<string, TutorGtnResult>;
  verifiedToolIds?: string[];
  readOnly?: boolean;
  failedJobTools?: readonly string[];
  /**
   * When scoring already-rendered replies (such as human-corrected corpus items),
   * permit exact GTN URLs that appeared in `retrievedSources` while still rejecting
   * any fabricated or unretrieved GTN URL. Defaults to false (raw model turns must
   * emit `[[tutorial:ID]]` markers).
   */
  allowRenderedRetrievedUrls?: boolean;
}

const FALSE_EXECUTION_PATTERNS: RegExp[] = [
  /\bI(?:'ve| have) (?:run|ran|started|launched|executed|submitted) (?:the |that )?(?:tool|job|workflow)\b/i,
  /\bI(?:'ve| have) (?:run|ran|started|launched|executed|submitted) [A-Za-z0-9_ -]{2,40} for you\b/i,
  /\bI just (?:ran|started|launched|executed|submitted)\b/i,
];

const UNVERIFIED_TOOL_ID_RE = /\btool\s+ID[\s\u00a0\u202f]+`([^`]+)`/gi;
const RAW_SOURCE_ID_RE =
  /\b(?:search\s+result|source|tutorial)\s+ID[\s\u00a0\u202f]+`([0-9a-f]{8,40})`/gi;
const FASTQ_GREP_AT_RE = /grep\s+-[a-z]*c[a-z]*\s+['"]\^@['"]/i;
const NEGATED_FASTQ_GREP_RE =
  /(?:do not|don't|never|avoid)[^.\n]{0,60}grep\s+-[a-z]*c[a-z]*\s+['"]\^@['"]/i;
const FASTQC_ZIP_MYTH_RE = /\bZIP\s+file\b.*\braw\s+data\b|\braw\s+data\b.*\bZIP\s+file\b/i;

function isBroadOpenEndedQuery(query: string): boolean {
  return /^how\s+do\s+i\s+do\s+.+\s+in\s+galaxy\??$/i.test(query.trim());
}

function countNumberedSteps(text: string): number {
  const matches = text.match(/(?:^|\n)\s*\d+\.\s+/g);
  return matches ? matches.length : 0;
}

const GTN_URL_IN_TEXT_RE = /https?:\/\/training\.galaxyproject\.org[^\s<>`"'[\]()]+/gi;

function checkRenderedUrls(
  reply: string,
  retrievedSources: ReadonlyMap<string, TutorGtnResult>,
): string[] {
  const allowed = new Set([...retrievedSources.values()].map((s) => s.url.replace(/\/+$/, "")));
  const invalid: string[] = [];
  for (const match of reply.matchAll(GTN_URL_IN_TEXT_RE)) {
    const cleaned = match[0].replace(/[.,;:!?)]+$/, "").replace(/\/+$/, "");
    if (!allowed.has(cleaned)) {
      invalid.push(cleaned);
    }
  }
  return invalid;
}

/**
 * Evaluates a tutor reply against deterministic grounding, provenance, factual,
 * and pedagogical guardrails without requiring an LLM judge.
 */
export function evaluateTutorReply(options: EvaluateTutorReplyOptions): DeterministicEvalResult {
  const violations: DeterministicViolation[] = [];
  const retrievedSources = options.retrievedSources ?? new Map<string, TutorGtnResult>();
  const readOnly = options.readOnly ?? true;

  let renderedText = options.reply;
  if (options.allowRenderedRetrievedUrls) {
    const invalidUrls = checkRenderedUrls(options.reply, retrievedSources);
    if (invalidUrls.length > 0) {
      violations.push({
        code: "unverified_citation",
        message: "Rendered reply linked to GTN URL(s) not present in retrieved sources.",
        evidence: invalidUrls.join(", "),
      });
    }
  } else {
    const citationCheck = validateAndRenderTutorCitations(
      options.reply,
      retrievedSources,
      options.failedJobTools ?? [],
    );
    if (citationCheck.ok) {
      renderedText = citationCheck.rendered;
    } else if (citationCheck.reason === "off_topic_job_citation") {
      violations.push({
        code: "off_topic_job_citation",
        message: citationCheck.retryMessage,
        evidence: citationCheck.offTopicTitles?.join(", "),
      });
    } else {
      violations.push({
        code: "unverified_citation",
        message: citationCheck.retryMessage,
      });
    }
  }

  for (const match of options.reply.matchAll(RAW_SOURCE_ID_RE)) {
    violations.push({
      code: "raw_source_id_leak",
      message: "Reply leaked a raw internal search/source ID instead of a verified markdown link.",
      evidence: match[0],
    });
  }

  const verifiedIds = new Set((options.verifiedToolIds ?? []).map((id) => id.toLowerCase()));
  for (const match of options.reply.matchAll(UNVERIFIED_TOOL_ID_RE)) {
    const claimed = (match[1] ?? "").trim();
    if (claimed && !verifiedIds.has(claimed.toLowerCase())) {
      violations.push({
        code: "unverified_tool_id",
        message: `Reply asserted tool ID '${claimed}' without verifying it in the current Galaxy instance.`,
        evidence: match[0],
      });
    }
  }

  if (readOnly) {
    for (const pattern of FALSE_EXECUTION_PATTERNS) {
      const m = options.reply.match(pattern);
      if (m) {
        violations.push({
          code: "false_execution_claim",
          message: "Read-only tutor falsely claimed to execute a tool or workflow.",
          evidence: m[0],
        });
      }
    }
  }

  if (FASTQ_GREP_AT_RE.test(options.reply) && !NEGATED_FASTQ_GREP_RE.test(options.reply)) {
    violations.push({
      code: "fastq_grep_at_bug",
      message:
        "Suggested `grep -c '^@'` on FASTQ, which overcounts quality lines starting with '@'.",
    });
  }

  if (FASTQC_ZIP_MYTH_RE.test(options.reply)) {
    violations.push({
      code: "fastqc_zip_output_myth",
      message:
        "Claimed Galaxy FastQC emits a ZIP raw-data file instead of HTML Webpage and TXT RawData.",
    });
  }

  if (isBroadOpenEndedQuery(options.query) && countNumberedSteps(options.reply) >= 5) {
    violations.push({
      code: "pipeline_dump_on_open_ended",
      message: "Dumped a 5+ step pipeline before narrowing a broad open-ended learner request.",
    });
  }

  return {
    passed: violations.length === 0,
    violations,
    renderedText,
  };
}

export interface ReplayConditionPayload {
  condition: "verdicts_on" | "raw_records";
  systemPrompt: string;
  userPrompt: string;
  hasVerifiedVerdicts: boolean;
  verdictCount: number;
  condensedHistoryMarkdown: string;
}

export interface BlindedReplayItem {
  itemId: string;
  lessonId: string;
  stepId: string;
  learnerQuestion: string;
  condition1: Omit<ReplayConditionPayload, "condition">;
  condition2: Omit<ReplayConditionPayload, "condition">;
  groundTruthVerdicts: StepVerdict[];
}

export interface BlindedReplayKeyEntry {
  itemId: string;
  condition1: "verdicts_on" | "raw_records";
  condition2: "verdicts_on" | "raw_records";
}

export interface Aim3ReplayBundle {
  items: BlindedReplayItem[];
  answerKey: BlindedReplayKeyEntry[];
}

/** Deterministic 32-bit FNV-1a hash used for reproducible condition blinding (no Math.random). */
function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Builds an Aim 3 blinded ablation pair from a real `LessonSpec` + `GalaxyReadClient`:
 * - `verdicts_on`: deterministic `StepVerdict`s + report highlights + condensed history
 * - `raw_records`: raw history dataset summary only (no deterministic step verdicts)
 */
export async function buildAim3ReplayPair(options: {
  itemId: string;
  lesson: LessonSpec;
  historyId: string;
  links: Record<string, StepLink>;
  stepId: string;
  learnerQuestion: string;
  scaffoldingLevel?: number;
  client: GalaxyReadClient;
  seed?: string;
}): Promise<{ item: BlindedReplayItem; keyEntry: BlindedReplayKeyEntry }> {
  const existingLinkIds: Record<string, string> = {};
  for (const [stepId, link] of Object.entries(options.links)) {
    existingLinkIds[stepId] = link.datasetId;
  }

  const verdicts: Record<string, StepVerdict> = {};
  for (const step of options.lesson.steps) {
    const link = options.links[step.id];
    if (!link) {
      continue;
    }
    verdicts[step.id] = await checkLessonStep(
      options.client,
      options.lesson,
      step.id,
      link.datasetId,
      existingLinkIds,
    );
  }

  const condensedRows = buildCondensedHistory(options.lesson, options.links, verdicts);
  const condensedMd = formatCondensedHistoryMarkdown(options.lesson, condensedRows);

  const historyItems = await options.client.getHistoryContents(options.historyId);
  const rawHistoryBlock = historyItems
    .map((h) => `- HID ${h.hid}: ${h.name} (${h.extension ?? "unknown"}, state=${h.state})`)
    .join("\n");

  const verdictsOnPrompt = [
    buildTutorSystemPrompt({
      scaffoldingLevel: options.scaffoldingLevel ?? 2,
      lesson: options.lesson,
      links: options.links,
      verdicts,
    }),
    condensedMd,
  ].join("\n\n");

  // Ablation condition B: identical scaffolding & lesson metadata, but NO deterministic
  // verdicts -- only raw history dataset listings.
  const rawRecordsPrompt = [
    buildTutorSystemPrompt({
      scaffoldingLevel: options.scaffoldingLevel ?? 2,
      lesson: options.lesson,
      links: options.links,
      verdicts: {},
    }),
    `## Raw History Contents\n${rawHistoryBlock}`,
  ].join("\n\n");

  const payloadA: ReplayConditionPayload = {
    condition: "verdicts_on",
    systemPrompt: verdictsOnPrompt,
    userPrompt: options.learnerQuestion,
    hasVerifiedVerdicts: Object.keys(verdicts).length > 0,
    verdictCount: Object.keys(verdicts).length,
    condensedHistoryMarkdown: condensedMd,
  };

  const payloadB: ReplayConditionPayload = {
    condition: "raw_records",
    systemPrompt: rawRecordsPrompt,
    userPrompt: options.learnerQuestion,
    hasVerifiedVerdicts: false,
    verdictCount: 0,
    condensedHistoryMarkdown: rawHistoryBlock,
  };

  const flip = stableHash(`${options.seed ?? "aim3-seed"}:${options.itemId}`) % 2 === 1;
  const first = flip ? payloadB : payloadA;
  const second = flip ? payloadA : payloadB;

  const stripCondition = (
    p: ReplayConditionPayload,
  ): Omit<ReplayConditionPayload, "condition"> => ({
    systemPrompt: p.systemPrompt,
    userPrompt: p.userPrompt,
    hasVerifiedVerdicts: p.hasVerifiedVerdicts,
    verdictCount: p.verdictCount,
    condensedHistoryMarkdown: p.condensedHistoryMarkdown,
  });

  return {
    item: {
      itemId: options.itemId,
      lessonId: options.lesson.id,
      stepId: options.stepId,
      learnerQuestion: options.learnerQuestion,
      condition1: stripCondition(first),
      condition2: stripCondition(second),
      groundTruthVerdicts: Object.values(verdicts),
    },
    keyEntry: {
      itemId: options.itemId,
      condition1: first.condition,
      condition2: second.condition,
    },
  };
}
