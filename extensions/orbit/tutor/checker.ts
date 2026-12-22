/**
 * Deterministic lesson step checker, messy-history link suggester, and
 * instructor condensed-history builder.
 *
 * Pure TypeScript with zero Node-only dependencies. The language model never
 * decides whether a step matches -- this module produces typed verdicts over
 * Galaxy's recorded jobs, form-labeled parameters, provenance, and text outputs.
 */

import { parseToolId } from "./gtn-parser";
import { parseStepOutput, summarizeMetrics } from "./parsers";
import { alignRowsToForm, compareWithForm, type FormMatch } from "./tool-form";
import type {
  CondensedHistoryRow,
  CriterionVerdict,
  GalaxyDisplayParameter,
  GalaxyHistoryItem,
  GalaxyJobSummary,
  GalaxyReadClient,
  GalaxyToolForm,
  GalaxyToolInput,
  LessonSetting,
  LessonSpec,
  LessonStep,
  OutputParserKind,
  ParsedOutputMetrics,
  StepLink,
  StepVerdict,
  StepVerdictStatus,
  SuggestedLink,
} from "./types";

export interface FlattenedParameter {
  /** Raw label path from root to leaf. */
  rawPath: string[];
  /** Normalized label path for version-tolerant matching. */
  normalizedPath: string[];
  /** Raw display value (scalar string or formatted representation). */
  displayValue: string | null;
  /** Raw parameter entry from Galaxy's `parameters_display`. */
  raw: GalaxyDisplayParameter;
  /** The tool-form input behind this row, when the form was available and lined up. */
  form?: FormMatch;
}

/**
 * Normalize a single tool-form label segment: strip repeat numbering prefixes
 * like `"1: 3' (End) Adapters"`, strip trailing colons/question marks, collapse
 * whitespace, and lowercase.
 */
export function normalizeLabelSegment(label: string): string {
  return label
    .replace(/^\d+\s*:\s*/, "")
    .replace(/[?:]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function formatDisplayValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => {
        if (item && typeof item === "object" && "name" in item) {
          const obj = item as { hid?: number; name?: string };
          return obj.hid !== undefined ? `${obj.hid}: ${obj.name}` : String(obj.name ?? "");
        }
        return formatDisplayValue(item) ?? "";
      })
      .filter(Boolean);
    return parts.join(", ");
  }
  if (typeof value === "object" && "name" in value) {
    const obj = value as { hid?: number; name?: string };
    return obj.hid !== undefined ? `${obj.hid}: ${obj.name}` : String(obj.name ?? "");
  }
  return String(value);
}

/**
 * Reconstruct nested label paths from Galaxy's `summarize_job_parameters`
 * `parameters` list (which encodes nesting via 1-based `depth`).
 */
export function buildParameterPaths(
  params: GalaxyDisplayParameter[],
  formInputs?: GalaxyToolInput[],
): FlattenedParameter[] {
  const forms = formInputs ? alignRowsToForm(params, formInputs) : undefined;
  const stack: { depth: number; label: string }[] = [];
  const results: FlattenedParameter[] = [];

  for (const [index, param] of params.entries()) {
    const depth = typeof param.depth === "number" && param.depth >= 1 ? param.depth : 1;
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }
    const rawPath = [...stack.map((s) => s.label), param.text];
    const normalizedPath = rawPath.map(normalizeLabelSegment);
    results.push({
      rawPath,
      normalizedPath,
      displayValue: formatDisplayValue(param.value),
      raw: param,
      form: forms?.get(index),
    });
    stack.push({ depth, label: param.text });
  }

  return results;
}

const BOOL_TRUE = new Set(["true", "yes", "on", "1"]);
const BOOL_FALSE = new Set(["false", "no", "off", "0"]);

export function normalizeSettingValue(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (BOOL_TRUE.has(collapsed)) return "true";
  if (BOOL_FALSE.has(collapsed)) return "false";
  // Numeric equivalence: "20" == "20.0", "0.10" == "0.1"
  if (/^-?\d+(?:\.\d+)?$/.test(collapsed)) {
    const n = Number(collapsed);
    if (Number.isFinite(n)) return String(n);
  }
  return collapsed;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function valuesMatch(expected: string, actual: string): boolean {
  const normExp = normalizeSettingValue(expected);
  const normAct = normalizeSettingValue(actual);
  if (!normExp || !normAct) return normExp === normAct;
  if (normExp === normAct) return true;

  // Handle multi-value select lists (e.g. "dot, kde") order-insensitively.
  if (normExp.includes(",") || normAct.includes(",")) {
    const expParts = normExp
      .split(",")
      .map((s) => normalizeSettingValue(s))
      .filter(Boolean)
      .sort();
    const actParts = normAct
      .split(",")
      .map((s) => normalizeSettingValue(s))
      .filter(Boolean)
      .sort();
    if (expParts.length > 0 && expParts.length === actParts.length) {
      return expParts.every((p, idx) => p === actParts[idx]);
    }
  }

  // Tolerate Galaxy display text wrapping a descriptive expected label on token boundaries
  // (e.g. expected "PlusPF" vs actual "Prebuilt Refseq indexes: PlusPF (2024-06-05)"),
  // without allowing substring false positives like "paired" matching "unpaired".
  if (normExp.length >= 4 && !/^-?\d+(?:\.\d+)?$/.test(normExp)) {
    const tokenRe = new RegExp(`(?:^|[\\s(:;,/-])${escapeRegExp(normExp)}(?:$|[\\s):;,/-])`);
    if (tokenRe.test(normAct)) return true;
  }
  return false;
}

/** How many of the tutorial's enclosing headings the form confirms, in order. */
function countConfirmedParents(labelPath: string[], form: FormMatch): number {
  let from = 0;
  let confirmed = 0;
  for (const label of labelPath.slice(0, -1)) {
    const number = label.match(/^(\d+)\s*:/)?.[1];
    const wanted = normalizeLabelSegment(label.replace(/^\s*\+?\s*insert\s+/i, ""));
    const at = form.parents.findIndex(
      (parent, i) =>
        i >= from &&
        parent.names.some((name) => normalizeLabelSegment(name) === wanted) &&
        (!number || !parent.instance || Number(number) === parent.instance),
    );
    if (at === -1) continue;
    from = at + 1;
    confirmed++;
  }
  return confirmed;
}

function findCandidates(
  setting: LessonSetting,
  withValues: FlattenedParameter[],
): FlattenedParameter[] {
  const targetPath = setting.labelPath.map(normalizeLabelSegment);
  const targetLeaf = targetPath[targetPath.length - 1];
  const leafHits = withValues.filter(
    (p) => p.normalizedPath[p.normalizedPath.length - 1] === targetLeaf,
  );

  if (leafHits.length > 0 && leafHits.every((p) => p.form)) {
    const scores = leafHits.map((p) => countConfirmedParents(setting.labelPath, p.form!));
    const best = Math.max(...scores);
    return leafHits.filter((_, i) => scores[i] === best);
  }

  const exact = leafHits.filter(
    (p) =>
      p.normalizedPath.length === targetPath.length &&
      p.normalizedPath.every((seg, i) => seg === targetPath[i]),
  );
  if (exact.length > 0) return exact;
  if (targetPath.length >= 2) {
    const parent = targetPath[targetPath.length - 2];
    const suffix = leafHits.filter((p) => p.normalizedPath[p.normalizedPath.length - 2] === parent);
    if (suffix.length > 0) return suffix;
  }
  return leafHits;
}

/**
 * Whether two values that are not equal as text can still be called different
 * without the form. Any other text might be a case value shown for an option label.
 */
function isPlainlyDifferent(expected: string, actual: string): boolean {
  const comparable = /^(?:true|false|-?\d+(?:\.\d+)?)$/;
  return (
    comparable.test(normalizeSettingValue(expected)) &&
    comparable.test(normalizeSettingValue(actual))
  );
}

export interface MatchSettingOptions {
  /** Report a mismatch the tool form cannot confirm as `not_checkable`. */
  requireForm?: boolean;
  /** Position among lesson settings with the same label path (repeat blocks). */
  occurrence?: { index: number; total: number };
}

/**
 * Match a reviewed `LessonSetting` against the flattened `parameters_display`
 * entries of a Galaxy job.
 *
 * With the tool form, rows are told apart by the section, repeat and conditional
 * names the tutorial quotes. Without it we try the exact normalized path, then a
 * two-segment suffix, then a unique leaf label.
 *
 * A missing or ambiguous label always returns `not_checkable` -- never `differs`.
 * A `not_checkable` verdict that carries `actual` is a mismatch we saw but could
 * not confirm.
 */
export function matchSetting(
  setting: LessonSetting,
  flattened: FlattenedParameter[],
  options: MatchSettingOptions = {},
): CriterionVerdict {
  const base = {
    kind: "setting" as const,
    label: setting.labelPath.join(" > "),
    expected: setting.expectedValue,
  };
  let candidates = findCandidates(
    setting,
    flattened.filter((p) => p.displayValue !== null && !p.raw.error),
  );
  const { occurrence } = options;
  if (
    occurrence &&
    occurrence.total > 1 &&
    candidates.length === occurrence.total &&
    candidates.every((p) => p.form)
  ) {
    candidates = [candidates[occurrence.index]];
  }

  if (candidates.length === 0) {
    return {
      ...base,
      status: "not_checkable",
      note: "Parameter label not found in job display parameters (tool version or conditional branch may differ).",
    };
  }
  // Which dataset was used is lineage, which never decides a step's status.
  if (candidates.every((p) => /^data(?:_collection)?$/.test(p.form?.input.type ?? ""))) {
    return {
      ...base,
      status: "not_checkable",
      note: "This is a dataset input, so its value is not graded.",
    };
  }

  const compare = (param: FlattenedParameter): boolean | null => {
    const actual = param.displayValue ?? "";
    if (param.form) return compareWithForm(setting.expectedValue, actual, param.form.input);
    if (valuesMatch(setting.expectedValue, actual)) return true;
    return options.requireForm && !isPlainlyDifferent(setting.expectedValue, actual) ? null : false;
  };
  const results = candidates.map(compare);
  // Several rows are still conclusive when the form explains them all and they agree.
  const agreed =
    results.every((r) => r === results[0]) &&
    (candidates.length === 1 || candidates.every((p) => p.form));
  const actual = [...new Set(candidates.map((p) => p.displayValue ?? ""))].join(" / ");
  if (!agreed) {
    return {
      ...base,
      status: "not_checkable",
      // None of the rows has the expected value, so this may be a real mistake.
      ...(results.includes(true) ? {} : { actual }),
      note: `Ambiguous parameter match (${candidates.length} entries matched "${base.label}"); could not disambiguate.`,
    };
  }

  if (results[0] === null) {
    return {
      ...base,
      status: "not_checkable",
      actual,
      note: "Could not tell from the tool form whether this value is the one the tutorial names.",
    };
  }
  return { ...base, status: results[0] ? "matched" : "differs", actual, note: setting.note };
}

function checkToolRepo(
  step: LessonStep,
  jobToolId: string,
  jobToolVersion?: string,
): { verdict: CriterionVerdict; versionNote?: string } {
  const actual = parseToolId(jobToolId);
  const actualVersion = jobToolVersion || actual.version;
  const fallbackRepo = step.toolId ? parseToolId(step.toolId).repo : undefined;
  const fallbackTool = step.toolId ? parseToolId(step.toolId).tool : undefined;
  const expectedRepos = [
    ...(step.toolRepo ? [step.toolRepo.toLowerCase()] : []),
    ...(fallbackRepo ? [fallbackRepo.toLowerCase()] : []),
    ...(fallbackTool ? [fallbackTool.toLowerCase()] : []),
    ...(step.allowedAlternativeRepos ?? []).map((r) => r.toLowerCase()),
  ];

  const matched = expectedRepos.some(
    (repo) => actual.repo === repo || actual.tool === repo || actual.raw.toLowerCase() === repo,
  );

  if (!matched) {
    return {
      verdict: {
        kind: "tool",
        label: "Tool",
        status: "differs",
        expected: step.toolName || step.toolRepo || step.toolId,
        actual: actual.tool || actual.repo || jobToolId,
      },
    };
  }

  let versionNote: string | undefined;
  if (step.toolVersion && actualVersion && step.toolVersion !== actualVersion) {
    versionNote = `Tool version differs (lesson pinned ${step.toolVersion}, job ran ${actualVersion}); compared by tool repo.`;
  }

  return {
    verdict: {
      kind: "tool",
      label: "Tool",
      status: "matched",
      expected: step.toolName || step.toolRepo,
      actual: actualVersion
        ? `${actual.tool || actual.repo} (${actualVersion})`
        : actual.tool || actual.repo,
      note: versionNote,
    },
    versionNote,
  };
}

function collectJobInputDatasetIds(job: GalaxyJobSummary): Set<string> {
  const ids = new Set<string>();
  if (!job.inputs) return ids;
  for (const val of Object.values(job.inputs)) {
    if (val && typeof val === "object" && typeof val.id === "string") {
      ids.add(val.id);
    }
  }
  return ids;
}

/**
 * Pick the best dataset ID from a job's outputs to feed into a text report
 * parser. For example, if a learner linked FastQC's HTML report, locate the
 * sibling `text_file` output from the same job so we never parse HTML.
 */
function pickTextOutputDatasetId(
  parserKind: OutputParserKind,
  linkedDatasetId: string,
  linkedExtension: string | undefined,
  job: GalaxyJobSummary | undefined,
): string | null {
  if (parserKind === "generic") return null;

  const isHtml = (linkedExtension ?? "").toLowerCase() === "html";
  if (job?.outputs) {
    const entries = Object.entries(job.outputs);
    if (parserKind === "fastqc_data") {
      const textOut = entries.find(([key]) => /text|raw|data/i.test(key) && !/html/i.test(key));
      if (textOut?.[1]?.id) return textOut[1].id;
    } else if (parserKind === "cutadapt_report") {
      const reportOut = entries.find(([key]) => /report/i.test(key));
      if (reportOut?.[1]?.id) return reportOut[1].id;
    } else if (parserKind === "kraken2_report") {
      const reportOut = entries.find(([key]) => /report/i.test(key));
      if (reportOut?.[1]?.id) return reportOut[1].id;
    }
  }
  if (isHtml) return null;
  return linkedDatasetId;
}

/** The form of the version the job actually ran; a missing form only narrows what we can check. */
async function fetchToolForm(
  client: GalaxyReadClient,
  job: GalaxyJobSummary,
): Promise<GalaxyToolForm | null> {
  try {
    const form = await client.getTool?.(
      job.tool_id,
      job.tool_version || parseToolId(job.tool_id).version,
    );
    return Array.isArray(form?.inputs) ? form : null;
  } catch {
    return null;
  }
}

/**
 * Deterministically check a learner's linked dataset against one step of a
 * `LessonSpec`. Never uses an LLM.
 */
export async function checkLessonStep(
  client: GalaxyReadClient,
  lesson: LessonSpec,
  stepId: string,
  datasetId: string,
  existingLinks: Record<string, string> = {},
): Promise<StepVerdict> {
  const checkedAt = new Date().toISOString();
  const step = lesson.steps.find((s) => s.id === stepId);
  if (!step) {
    throw new Error(`Step "${stepId}" not found in lesson "${lesson.id}".`);
  }

  const dataset = await client.getDataset(datasetId);
  const criteria: CriterionVerdict[] = [];
  const notes: string[] = [];

  if (dataset.state === "error") {
    const jobId = dataset.creating_job ?? undefined;
    const failedJob = jobId ? await client.getJob(jobId).catch(() => null) : null;
    return {
      stepId: step.id,
      stepTitle: step.title,
      status: "failed_job",
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      jobId,
      jobState: "error",
      toolId: failedJob?.tool_id,
      toolVersion: failedJob?.tool_version,
      criteria: [],
      notes: [
        "Linked dataset is in error state; diagnose the failed job before checking settings.",
      ],
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  if (dataset.state && dataset.state !== "ok") {
    return {
      stepId: step.id,
      stepTitle: step.title,
      status: "not_checkable",
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      jobId: dataset.creating_job ?? undefined,
      jobState: dataset.state,
      criteria: [],
      notes: [
        `Linked dataset is not finished yet (state: ${dataset.state}); re-check once it completes.`,
      ],
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  // Upload step: verify format if specified.
  if (step.kind === "upload") {
    if (step.expectedFormats && step.expectedFormats.length > 0) {
      const actualExt = (dataset.extension ?? "").toLowerCase();
      const matched = step.expectedFormats.some((f) => f.toLowerCase() === actualExt);
      criteria.push({
        kind: "format",
        label: "Dataset format",
        status: actualExt ? (matched ? "matched" : "differs") : "not_checkable",
        expected: step.expectedFormats.join(" or "),
        actual: actualExt || undefined,
      });
    }
    const status: StepVerdictStatus = criteria.some((c) => c.status === "differs")
      ? "differs"
      : criteria.length === 0 || criteria.every((c) => c.status === "not_checkable")
        ? "not_checkable"
        : "matched";

    return {
      stepId: step.id,
      stepTitle: step.title,
      status,
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      criteria,
      notes,
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  // Resolve creating job.
  let jobId = dataset.creating_job ?? undefined;
  if (!jobId && dataset.history_id) {
    const prov = await client.getProvenance(dataset.history_id, dataset.id).catch(() => null);
    if (prov?.job_id) jobId = prov.job_id;
  }

  if (!jobId) {
    return {
      stepId: step.id,
      stepTitle: step.title,
      status: "not_checkable",
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      criteria: [],
      notes: ["Could not resolve the creating job for this dataset."],
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  const job = await client.getJob(jobId);
  if (job.state === "error") {
    return {
      stepId: step.id,
      stepTitle: step.title,
      status: "failed_job",
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      jobId: job.id,
      jobState: job.state,
      toolId: job.tool_id,
      toolVersion: job.tool_version,
      criteria: [],
      notes: ["Creating job failed; inspect stderr and job settings first."],
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  if (job.state && job.state !== "ok") {
    return {
      stepId: step.id,
      stepTitle: step.title,
      status: "not_checkable",
      datasetId: dataset.id,
      datasetName: dataset.name,
      datasetHid: dataset.hid,
      jobId: job.id,
      jobState: job.state,
      toolId: job.tool_id,
      toolVersion: job.tool_version,
      criteria: [],
      notes: [
        `Creating job is not finished yet (state: ${job.state}); re-check once it completes.`,
      ],
      questions: step.questions,
      misconceptions: step.misconceptions,
      checkedAt,
    };
  }

  // 1. Tool check
  const { verdict: toolVerdict, versionNote } = checkToolRepo(step, job.tool_id, job.tool_version);
  criteria.push(toolVerdict);
  if (versionNote) notes.push(versionNote);

  // 2. Settings check (only required and notable settings)
  const activeSettings = step.settings.filter((s) => s.importance !== "ignore");
  if (activeSettings.length > 0 && toolVerdict.status === "matched") {
    const display = await client.getJobParametersDisplay(job.id).catch(() => null);
    if (!display) {
      for (const setting of activeSettings) {
        criteria.push({
          kind: "setting",
          label: setting.labelPath.join(" > "),
          status: "not_checkable",
          expected: setting.expectedValue,
          note: "Could not fetch display parameters for this job.",
        });
      }
    } else {
      const form = await fetchToolForm(client, job);
      const flattened = buildParameterPaths(display.parameters, form?.inputs);
      const pathKey = (s: LessonSetting) => s.labelPath.join(" > ");
      for (const [i, setting] of activeSettings.entries()) {
        const samePath = (s: LessonSetting) => pathKey(s) === pathKey(setting);
        criteria.push(
          matchSetting(setting, flattened, {
            requireForm: true,
            occurrence: {
              index: activeSettings.slice(0, i).filter(samePath).length,
              total: activeSettings.filter(samePath).length,
            },
          }),
        );
      }
    }
  }

  // 3. Upstream input lineage check (informational -- never fails a step on its own)
  if (step.upstreamStepIds.length > 0) {
    const inputIds = collectJobInputDatasetIds(job);
    for (const upstreamId of step.upstreamStepIds) {
      const linkedUpstream = existingLinks[upstreamId];
      if (!linkedUpstream) continue;
      if (inputIds.size === 0) {
        criteria.push({
          kind: "input",
          label: `Input from ${upstreamId}`,
          status: "not_checkable",
          expected: linkedUpstream,
          note: "Job input references were not available.",
        });
      } else if (inputIds.has(linkedUpstream)) {
        criteria.push({
          kind: "input",
          label: `Input from ${upstreamId}`,
          status: "matched",
          expected: linkedUpstream,
          actual: linkedUpstream,
        });
      } else {
        const msg = `Job input did not directly reference the dataset linked to ${upstreamId} (informational).`;
        criteria.push({
          kind: "input",
          label: `Input from ${upstreamId}`,
          status: "not_checkable",
          expected: linkedUpstream,
          actual: [...inputIds].join(", "),
          note: msg,
        });
        notes.push(msg);
      }
    }
  }

  // 4. Text output metric extraction (reported, never graded against tutorial numbers)
  let outputMetrics: ParsedOutputMetrics | undefined;
  const textDatasetId = pickTextOutputDatasetId(
    step.outputParser,
    dataset.id,
    dataset.extension,
    job,
  );
  if (textDatasetId) {
    const text = await client.getDatasetText(textDatasetId).catch(() => "");
    const parsed = parseStepOutput(step.outputParser, text);
    if (parsed) {
      outputMetrics = parsed;
    } else if (step.outputParser !== "generic") {
      notes.push(`Could not parse ${step.outputParser} metrics from output dataset.`);
    }
  } else if (step.outputParser !== "generic") {
    notes.push(`No plain-text output found for ${step.outputParser}; skipped HTML report.`);
  }

  // Compute overall status:
  // - Any tool or setting difference -> differs
  // - Any required setting uncheckable (or all active settings uncheckable) -> not_checkable
  // - Any mismatch seen but not confirmed -> not_checkable, so a possible mistake never passes
  // - Otherwise matched if any criterion matched.
  const settingCriteria = criteria.filter((c) => c.kind === "setting");
  const requiredLabels = new Set(
    activeSettings.filter((s) => s.importance === "required").map((s) => s.labelPath.join(" > ")),
  );
  const hasDiff = criteria.some(
    (c) => (c.kind === "tool" || c.kind === "setting") && c.status === "differs",
  );
  const hasUncheckableRequired = settingCriteria.some(
    (c) => c.status === "not_checkable" && requiredLabels.has(c.label),
  );
  const allSettingsUncheckable =
    settingCriteria.length > 0 && settingCriteria.every((c) => c.status === "not_checkable");
  const hasUnconfirmedMismatch = settingCriteria.some(
    (c) => c.status === "not_checkable" && c.actual !== undefined,
  );
  const hasMatch = criteria.some((c) => c.status === "matched");
  const status: StepVerdictStatus = hasDiff
    ? "differs"
    : hasUncheckableRequired || allSettingsUncheckable || hasUnconfirmedMismatch
      ? "not_checkable"
      : hasMatch
        ? "matched"
        : "not_checkable";

  return {
    stepId: step.id,
    stepTitle: step.title,
    status,
    datasetId: dataset.id,
    datasetName: dataset.name,
    datasetHid: dataset.hid,
    jobId: job.id,
    jobState: job.state,
    toolId: job.tool_id,
    toolVersion: job.tool_version || parseToolId(job.tool_id).version,
    criteria,
    outputMetrics,
    notes,
    questions: step.questions,
    misconceptions: step.misconceptions,
    checkedAt,
  };
}

/**
 * Propose step-to-dataset links on a messy history (retries, detours, out-of-order
 * runs). Suggestions are never auto-applied; learners confirm them in the checklist.
 */
export async function suggestStepLinks(
  client: GalaxyReadClient,
  lesson: LessonSpec,
  historyId: string,
  existingLinks: Record<string, string> = {},
): Promise<SuggestedLink[]> {
  const [contents, jobs] = await Promise.all([
    client.getHistoryContents(historyId),
    client.listJobs(historyId),
  ]);

  const activeDatasets = contents.filter(
    (item) =>
      !item.deleted &&
      !item.purged &&
      item.visible !== false &&
      item.state === "ok" &&
      item.history_content_type !== "dataset_collection",
  );

  const jobsById = new Map<string, GalaxyJobSummary>(jobs.map((j) => [j.id, j]));
  const suggestions: SuggestedLink[] = [];

  for (const step of lesson.steps) {
    if (existingLinks[step.id]) continue;

    if (step.kind === "upload") {
      const candidates = activeDatasets.filter((ds) => {
        const job = ds.creating_job ? jobsById.get(ds.creating_job) : undefined;
        const toolLower = (job?.tool_id ?? "").toLowerCase();
        const isUploadJob =
          !job || toolLower.includes("upload") || toolLower.includes("__data_fetch__");
        if (!isUploadJob) return false;
        if (!step.expectedFormats || step.expectedFormats.length === 0) return true;
        const ext = (ds.extension ?? "").toLowerCase();
        return step.expectedFormats.some((f) => f.toLowerCase() === ext);
      });
      // Prefer earliest non-deleted uploaded dataset (lowest HID) for upload steps.
      const chosen = candidates.sort((a, b) => a.hid - b.hid)[0];
      if (chosen) {
        suggestions.push({
          stepId: step.id,
          stepTitle: step.title,
          datasetId: chosen.id,
          datasetHid: chosen.hid,
          datasetName: chosen.name,
          confidence: "medium",
          reason: `Matches expected format (${chosen.extension ?? "unknown"}) at HID ${chosen.hid}.`,
        });
      }
      continue;
    }

    const fallbackParsed = step.toolId ? parseToolId(step.toolId) : undefined;
    const expectedRepos = new Set(
      [
        step.toolRepo,
        fallbackParsed?.repo,
        fallbackParsed?.tool,
        ...(step.allowedAlternativeRepos ?? []),
      ]
        .filter((r): r is string => Boolean(r))
        .map((r) => r.toLowerCase()),
    );
    if (expectedRepos.size === 0) continue;

    const scored: {
      ds: GalaxyHistoryItem;
      job: GalaxyJobSummary;
      score: number;
      reason: string;
    }[] = [];
    for (const ds of activeDatasets) {
      const job = ds.creating_job ? jobsById.get(ds.creating_job) : undefined;
      if (!job || job.state !== "ok") continue;
      const parsed = parseToolId(job.tool_id);
      if (!expectedRepos.has(parsed.repo) && !expectedRepos.has(parsed.tool)) continue;

      let score = 10;
      const reasons = [`Created by ${parsed.tool || parsed.repo}`];

      // Lineage bonus if the job used a dataset already linked to an upstream step.
      const inputIds = collectJobInputDatasetIds(job);
      const linkedUpstreamMatch = step.upstreamStepIds.some(
        (upId) => existingLinks[upId] && inputIds.has(existingLinks[upId]),
      );
      if (linkedUpstreamMatch) {
        score += 10;
        reasons.push("uses linked upstream dataset");
      }

      // Prefer non-HTML text/report outputs when a text parser is configured.
      if (step.outputParser !== "generic" && (ds.extension ?? "").toLowerCase() !== "html") {
        score += 3;
      }

      // Tie-break by newest HID (most recent retry).
      scored.push({ ds, job, score, reason: reasons.join("; ") });
    }

    scored.sort((a, b) => b.score - a.score || b.ds.hid - a.ds.hid);
    const best = scored[0];
    if (best) {
      suggestions.push({
        stepId: step.id,
        stepTitle: step.title,
        datasetId: best.ds.id,
        datasetHid: best.ds.hid,
        datasetName: best.ds.name,
        jobId: best.job.id,
        toolId: best.job.tool_id,
        confidence: best.score >= 20 ? "high" : "medium",
        reason: `${best.reason} (HID ${best.ds.hid}).`,
      });
    }
  }

  return suggestions;
}

/**
 * Build the instructor-facing condensed history summary from lesson steps,
 * learner links, and deterministic checker verdicts.
 */
export function buildCondensedHistory(
  lesson: LessonSpec,
  links: Record<string, StepLink>,
  verdicts: Record<string, StepVerdict>,
): CondensedHistoryRow[] {
  return lesson.steps.map((step) => {
    const link = links[step.id];
    const verdict = verdicts[step.id];
    if (!link && !verdict) {
      return {
        stepIndex: step.index,
        stepId: step.id,
        stepTitle: step.title,
        status: "unlinked",
        differences: [],
      };
    }

    const hid = verdict?.datasetHid ?? link?.datasetHid;
    const name = verdict?.datasetName ?? link?.datasetName ?? link?.datasetId;
    const datasetLabel = hid !== undefined ? `HID ${hid}: ${name}` : name;

    const toolSummary = verdict?.toolId
      ? (() => {
          const p = parseToolId(verdict.toolId);
          const ver = verdict.toolVersion || p.version;
          return ver ? `${p.tool || p.repo} (${ver})` : p.tool || p.repo;
        })()
      : undefined;

    const differences = (verdict?.criteria ?? [])
      .filter((c) => c.status === "differs")
      .map((c) => `${c.label}: expected ${c.expected ?? "?"}, ran ${c.actual ?? "?"}`);

    return {
      stepIndex: step.index,
      stepId: step.id,
      stepTitle: step.title,
      status: verdict?.status ?? "not_checkable",
      datasetLabel,
      toolSummary,
      differences,
      metricsSummary: verdict?.outputMetrics ? summarizeMetrics(verdict.outputMetrics) : undefined,
    };
  });
}

export function formatCondensedHistoryMarkdown(
  lesson: LessonSpec,
  rows: CondensedHistoryRow[],
): string {
  const lines = [
    `## Lesson Progress: ${lesson.title}`,
    "",
    "| # | Step | Status | Linked Dataset | Tool | Differences | Report Metrics |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const row of rows) {
    const diffs = row.differences.length > 0 ? row.differences.join("; ") : "--";
    lines.push(
      `| ${row.stepIndex} | ${row.stepTitle} | ${row.status} | ${row.datasetLabel ?? "--"} | ${row.toolSummary ?? "--"} | ${diffs} | ${row.metricsSummary ?? "--"} |`,
    );
  }
  return lines.join("\n");
}
