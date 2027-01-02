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
import { assignRuns } from "./run-assignment";
import {
  alignRowsToForm,
  compareWithForm,
  listFormInputs,
  looseWords,
  offersValue,
  type FormMatch,
  withoutLooseSpaces,
} from "./tool-form";
import type {
  CondensedHistoryRow,
  CriterionVerdict,
  GalaxyDatasetDetails,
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
 * like `"1: 3' (End) Adapters"`, strip markup, outer quotes and trailing
 * colons/question marks, collapse whitespace, and lowercase.
 */
export function normalizeLabelSegment(label: string): string {
  return (
    label
      .replace(/^\d+\s*:\s*/, "")
      // Lessons lose this markup and a closing quote ("default is 'resfinder") when parsed.
      .replace(/[`*]/g, "")
      .replace(/^["']+|["'?:]+$/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
  );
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
    // Galaxy sends no label for an unlabelled conditional that was added after the job ran.
    const label = param.text ?? "";
    const rawPath = [...stack.map((s) => s.label), label];
    const normalizedPath = rawPath.map(normalizeLabelSegment);
    results.push({
      rawPath,
      normalizedPath,
      displayValue: formatDisplayValue(param.value),
      raw: param,
      form: forms?.get(index),
    });
    stack.push({ depth, label });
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
  if (withoutLooseSpaces(normExp) === withoutLooseSpaces(normAct)) return true;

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

interface Heading {
  name: string;
  /** The repeat block it names, as in "2: Replacement". */
  instance?: number;
}

/**
 * The headings a tutorial puts above a setting. One repeat block is written in several ways:
 * `In "Replacement"` around `In "1: Replacement"`, `"1. Replacement"`, or `"Insert Replacement"`.
 */
function headingsAbove(labelPath: string[]): Heading[] {
  const headings: Heading[] = [];
  for (const label of labelPath.slice(0, -1)) {
    const [, number, text] = label.match(/^\s*(?:(\d+)\s*[:.]\s*(?=\D))?(.*)$/s) ?? [];
    const name = normalizeLabelSegment((text ?? label).replace(/^\s*\+?\s*insert\s+/i, ""));
    const outer = headings[headings.length - 1];
    // The outer heading names the same repeat; only the inner one says which block.
    if (number && outer?.name === name && outer.instance === undefined) headings.pop();
    headings.push({ name, instance: number ? Number(number) : undefined });
  }
  return headings;
}

/** How many of the tutorial's enclosing headings the form confirms, in order. */
function countConfirmedParents(headings: Heading[], form: FormMatch): number {
  let from = 0;
  let confirmed = 0;
  for (const { name: wanted, instance } of headings) {
    const at = form.parents.findIndex(
      (parent, i) =>
        i >= from &&
        parent.names.some((name) => normalizeLabelSegment(name) === wanted) &&
        (!instance || !parent.instance || instance === parent.instance),
    );
    if (at === -1) continue;
    from = at + 1;
    confirmed++;
  }
  return confirmed;
}

function findCandidates(
  setting: LessonSetting,
  flattened: FlattenedParameter[],
  ignoreNumbers = false,
): FlattenedParameter[] {
  const withValues = flattened.filter((p) => p.displayValue !== null && !p.raw.error);
  const targetPath = setting.labelPath.map(normalizeLabelSegment);
  const targetLeaf = targetPath[targetPath.length - 1];
  const leafHits = withValues.filter(
    (p) => p.normalizedPath[p.normalizedPath.length - 1] === targetLeaf,
  );

  if (leafHits.length > 0 && leafHits.every((p) => p.form)) {
    const headings = headingsAbove(setting.labelPath).map((h) =>
      ignoreNumbers ? { name: h.name } : h,
    );
    const scores = leafHits.map((p) => countConfirmedParents(headings, p.form!));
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
  /** Position among the lesson's settings for the same parameter (repeat blocks). */
  occurrence?: { index: number; total: number };
  /** Go by that position even where the tutorial numbers its blocks. */
  ignoreNumbers?: boolean;
}

function isDatasetInput(input: GalaxyToolInput | undefined): boolean {
  return input?.type === "data" || input?.type === "data_collection";
}

const INPUT_NOT_CHECKED_NOTE =
  "Only the tool and its settings were checked, not which dataset it ran on.";
const NO_SETTINGS_NOTE = "The lesson names no settings for this step, so none were checked.";
const ONLY_TOOL_CHECKED_NOTE =
  "Only the tool was checked, because the lesson names no settings. Which dataset it ran on was not checked.";
const DATASET_INPUT_NOTE = "This is a dataset input, so its value is not graded.";
const MAX_SETTINGS_IN_NOTE = 3;

/** Names the settings that could not be checked, as the step may still match without them. */
function uncheckedSettingsNote(criteria: CriterionVerdict[]): string | undefined {
  const labels = criteria
    .filter((c) => c.kind === "setting" && c.status === "not_checkable")
    .filter((c) => c.note !== DATASET_INPUT_NOTE)
    .map((c) => `"${c.label}"`);
  if (labels.length === 0) return undefined;
  const more = labels.length - MAX_SETTINGS_IN_NOTE;
  const listed =
    labels.slice(0, MAX_SETTINGS_IN_NOTE).join(", ") + (more > 0 ? ` and ${more} more` : "");
  return `Could not check ${labels.length === 1 ? "this setting" : "these settings"}: ${listed}.`;
}

/** The job rows this setting may refer to: one when it is clear, several when it is not. */
function selectRows(
  setting: LessonSetting,
  flattened: FlattenedParameter[],
  { occurrence, ignoreNumbers }: MatchSettingOptions,
): FlattenedParameter[] {
  const candidates = findCandidates(setting, flattened, ignoreNumbers);
  if (occurrence && occurrence.total > 1 && candidates.length > 1) {
    const blocks = findCandidates(setting, flattened, true);
    if (blocks.length === occurrence.total && blocks.every((p) => p.form)) {
      return [blocks[occurrence.index]];
    }
  }
  return candidates;
}

/** Whether the row has the tutorial's value; `null` when that cannot be told. */
function compareRow(
  { expectedValue }: LessonSetting,
  param: FlattenedParameter,
  requireForm: boolean,
): boolean | null {
  const actual = param.displayValue ?? "";
  if (param.form) return compareWithForm(expectedValue, actual, param.form.input);
  if (valuesMatch(expectedValue, actual)) return true;
  return requireForm && !isPlainlyDifferent(expectedValue, actual) ? null : false;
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
  return gradeRows(setting, selectRows(setting, flattened, options), options.requireForm ?? false);
}

function gradeRows(
  setting: LessonSetting,
  candidates: FlattenedParameter[],
  requireForm: boolean,
): CriterionVerdict {
  const base = {
    kind: "setting" as const,
    label: setting.labelPath.join(" > "),
    expected: setting.expectedValue,
  };
  if (candidates.length === 0) {
    return {
      ...base,
      status: "not_checkable",
      note: "Parameter label not found in job display parameters (tool version or conditional branch may differ).",
    };
  }
  // Which dataset was used is judged by lineage, not by its name.
  if (candidates.every((p) => isDatasetInput(p.form?.input))) {
    return {
      ...base,
      status: "not_checkable",
      note: DATASET_INPUT_NOTE,
    };
  }

  const results = candidates.map((param) => compareRow(setting, param, requireForm));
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
  const accepted = acceptedTools(step);
  // Passing on the repo alone would let any tool of a toolkit stand in for the one named.
  const isAnyToolFine =
    !namedTool(step) ||
    (step.allowedAlternativeRepos ?? []).some((r) => r.toLowerCase() === actual.repo);
  const matched =
    accepted.has(actual.tool) ||
    accepted.has(actual.raw.toLowerCase()) ||
    (isAnyToolFine && accepted.has(actual.repo));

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

const quoteTitles = (titles: string[]) => titles.map((title) => `"${title}"`).join(" and ");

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

/** Whether these files went into different inputs of the tool, where swapping them can matter. */
async function fillSeveralInputs(
  client: GalaxyReadClient,
  job: GalaxyJobSummary,
  ids: Set<string>,
): Promise<boolean> {
  if (ids.size < 2) return false;
  const form = await fetchToolForm(client, job);
  if (!form) return true;
  // Files given to one input are listed as `input1` and `input2`, just like two inputs.
  const names = new Set(listFormInputs(form.inputs ?? []).map((input) => input.name));
  const filled = Object.entries(job.inputs ?? {}).filter(
    ([name, value]) => ids.has(value?.id ?? "") && names.has(name.split("|").pop()),
  );
  return filled.length > 1;
}

interface UsedInputs {
  ids: string[];
  /** Whether another output of the same format was used: a mix-up the tool would not notice. */
  maybeMixedUp: boolean;
}

/** The inputs that are the linked dataset, or another output of the run that made it. */
async function inputsFrom(
  client: GalaxyReadClient,
  linkedId: string,
  inputIds: Set<string>,
): Promise<UsedInputs> {
  const isLinkedUsed = inputIds.has(linkedId);
  const exact = { ids: isLinkedUsed ? [linkedId] : [], maybeMixedUp: false };
  if (exact.ids.length === inputIds.size) return exact;
  const read = (id: string) => client.getDataset(id).catch(() => null);
  const linked = await read(linkedId);
  const producerId = linked?.creating_job;
  if (!producerId) return exact;
  const producer = await client.getJob(producerId).catch(() => null);
  // Files fetched by one upload job are unrelated, so there only the exact file counts.
  if (!producer || isUploadTool(producer.tool_id)) return exact;
  const siblings: GalaxyDatasetDetails[] = [];
  await inBatches([...inputIds], async (id) => {
    const dataset = id === linkedId ? null : await read(id);
    if (dataset?.creating_job === producerId) siblings.push(dataset);
  });
  return {
    ids: [...exact.ids, ...siblings.map((d) => d.id)],
    maybeMixedUp: !isLinkedUsed && siblings.some((d) => d.extension === linked.extension),
  };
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

/** Whether each value the tutorial gives for a repeated setting is in some block of its own. */
function valuesInOtherBlocks(settings: LessonSetting[], flattened: FlattenedParameter[]): boolean {
  const rows = findCandidates(settings[0], flattened, true);
  return settings.every(({ expectedValue }) => {
    const at = rows.findIndex(
      (p) => p.form && compareWithForm(expectedValue, p.displayValue ?? "", p.form.input),
    );
    if (at !== -1) rows.splice(at, 1);
    return at !== -1;
  });
}

const leafOf = ({ labelPath }: LessonSetting) =>
  normalizeLabelSegment(labelPath[labelPath.length - 1]);

function hasInputLabelled(inputs: GalaxyToolInput[], label: string): boolean {
  return inputs.some((input) => {
    const shown = input.type === "conditional" ? input.test_param : input;
    if (normalizeLabelSegment(shown?.label || shown?.name || "") === label) return true;
    const nested = [...(input.inputs ?? []), ...(input.cases ?? []).flatMap((c) => c.inputs ?? [])];
    return hasInputLabelled(nested, label);
  });
}

/** Labels of the settings the tutorial lists under this one, up to its next mention. */
function labelsNestedUnder(settings: LessonSetting[], index: number): string[] {
  const { labelPath } = settings[index];
  const labels: string[] = [];
  for (const setting of settings.slice(index + 1)) {
    const isBelow =
      setting.labelPath.length > labelPath.length &&
      labelPath.every((label, i) => setting.labelPath[i] === label);
    if (!isBelow) break;
    labels.push(leafOf(setting));
  }
  return labels;
}

/**
 * Narrow down settings whose label fits several rows by what the tutorial says about the
 * step's other settings. Edits `rows` and returns the settings that now have a row of their own.
 */
function settleRows(
  settings: LessonSetting[],
  groups: number[][],
  rows: FlattenedParameter[][],
  flattened: FlattenedParameter[],
): Set<number> {
  const settled = new Set<number>();
  const settle = (i: number, row: FlattenedParameter) => {
    rows[i] = [row];
    settled.add(i);
  };
  const isTied = (i: number) => rows[i].length > 1 && rows[i].every((p) => p.form);

  // The form is searched and not the job, because a nested row is gone when the learner
  // picked another branch.
  for (const i of settings.keys()) {
    if (!isTied(i)) continue;
    const nested = labelsNestedUnder(settings, i);
    if (nested.length === 0) continue;
    const fitting = rows[i].filter((p) => {
      const inside = (p.form?.cases ?? []).flatMap((c) => c.inputs ?? []);
      return nested.every((label) => hasInputLabelled(inside, label));
    });
    if (fitting.length === 1) settle(i, fitting[0]);
  }

  // A tutorial can put a list under the wrong heading, which sends two settings to one row.
  // Only the options can show that, and only when every setting ends up with its own row.
  for (const group of groups) {
    const shared = rows[group[0]][0];
    if (group.length < 2 || group.some((i) => rows[i].length !== 1 || rows[i][0] !== shared)) {
      continue;
    }
    const sameLabel = flattened.filter(
      (p) =>
        p.displayValue !== null &&
        p.form &&
        p.normalizedPath[p.normalizedPath.length - 1] === leafOf(settings[group[0]]),
    );
    const offering = group.map((i) =>
      sameLabel.filter((p) => offersValue(settings[i].expectedValue, p.form!.input)),
    );
    if (
      offering.every((hits) => hits.length === 1) &&
      new Set(offering.map(([hit]) => hit)).size === group.length
    ) {
      group.forEach((i, k) => settle(i, offering[k][0]));
    }
  }

  // What the other settings leave over: a heading the form does not confirm is then clear.
  for (let changed = true; changed;) {
    changed = false;
    for (const group of groups) {
      if (group.length !== 1 || !isTied(group[0])) continue;
      const [i] = group;
      const owned = new Set(rows.flatMap((r, k) => (k !== i && r.length === 1 ? r : [])));
      const left = rows[i].filter((p) => !owned.has(p));
      if (left.length !== 1) continue;
      settle(i, left[0]);
      changed = true;
    }
  }
  return settled;
}

/**
 * Settings with the same label whose values cannot all be in the job. Each one alone may find
 * its value in some row, but two of them cannot both mean the same row.
 */
function settingsWithoutOwnRow(settings: LessonSetting[], rows: FlattenedParameter[][]): number[] {
  const byLeaf = new Map<string, number[]>();
  for (const [i, setting] of settings.entries()) {
    byLeaf.set(leafOf(setting), [...(byLeaf.get(leafOf(setting)) ?? []), i]);
  }
  // Without the form a value we cannot explain is no evidence, and one setting's own value in
  // another's row would hide it.
  const mayHold = (setting: LessonSetting, row: FlattenedParameter): boolean => {
    const holds = compareRow(setting, row, true);
    return row.form ? holds !== false : holds === true;
  };
  const crowded: number[] = [];
  for (const group of byLeaf.values()) {
    // With fewer rows than settings the tutorial names a row twice, so sharing is expected.
    if (group.length < 2 || new Set(group.flatMap((i) => rows[i])).size < group.length) continue;
    const ownerOf = new Map<FlattenedParameter, number>();
    const place = (i: number, tried: Set<FlattenedParameter>): boolean =>
      rows[i].some((row) => {
        if (tried.has(row) || !mayHold(settings[i], row)) return false;
        tried.add(row);
        const owner = ownerOf.get(row);
        if (owner !== undefined && !place(owner, tried)) return false;
        ownerOf.set(row, i);
        return true;
      });
    if (!group.map((i) => place(i, new Set())).every(Boolean)) crowded.push(...group);
  }
  return crowded;
}

/** Settings with the same key are the same parameter, in one or several repeat blocks. */
function settingKey(labelPath: string[]): string {
  const names = headingsAbove(labelPath).map((h) => h.name);
  return JSON.stringify([...names, normalizeLabelSegment(labelPath[labelPath.length - 1])]);
}

interface GradedSetting extends LessonSetting {
  /** The tutorial's own label path, when the field it means had to be guessed. */
  tutorialPath?: string[];
}

// One or two words ("Outputs", "Output format") turn up in labels of unrelated fields.
const MIN_SHORTENED_WORDS = 3;

/**
 * Give settings whose label the form does not have the label of the one field they can mean:
 * tutorials leave off the end of a long label, and tool updates change its punctuation.
 */
function withFormLabels(settings: LessonSetting[], fields: GalaxyToolInput[]): GradedSetting[] {
  const leaves = new Set(settings.map(leafOf));
  const labels = new Map(
    fields.map((f) => [normalizeLabelSegment(f.label || f.name || ""), f.label || f.name || ""]),
  );
  const datasets = new Set(
    fields.filter(isDatasetInput).map((f) => normalizeLabelSegment(f.label || f.name || "")),
  );
  const findMeant = (leaf: string): string | undefined => {
    const text = looseWords(leaf);
    if (labels.has(leaf) || !text) return undefined;
    const holding = [...labels.keys()].filter((l) => ` ${looseWords(l)} `.includes(` ${text} `));
    const same = holding.filter((l) => looseWords(l) === text);
    if (same.length === 0 && text.split(" ").length < MIN_SHORTENED_WORDS) return undefined;
    const [meant, ...others] = same.length > 0 ? same : holding;
    return others.length > 0 || datasets.has(meant) ? undefined : meant;
  };
  const meantBy = new Map([...leaves].map((leaf) => [leaf, findMeant(leaf)]));
  return settings.map((setting) => {
    const meant = meantBy.get(leafOf(setting));
    // A field that another of the step's settings names is taken.
    const isTaken = [...leaves].some(
      (leaf) => leaf !== leafOf(setting) && (leaf === meant || meantBy.get(leaf) === meant),
    );
    if (meant === undefined || isTaken) return setting;
    const { labelPath } = setting;
    return {
      ...setting,
      labelPath: [...labelPath.slice(0, -1), labels.get(meant)!],
      tutorialPath: labelPath,
    };
  });
}

/** Report a guessed field under the tutorial's label, and never as a mistake. */
function gradeGuessedLabel(setting: GradedSetting, verdict: CriterionVerdict): CriterionVerdict {
  if (!setting.tutorialPath) return verdict;
  const named = { ...verdict, label: setting.tutorialPath.join(" > ") };
  if (verdict.status !== "differs") return named;
  const field = setting.labelPath[setting.labelPath.length - 1];
  return {
    ...named,
    status: "not_checkable",
    note: `The tutorial's label is not in the tool form; this is the value of "${field}", which may be another setting.`,
  };
}

/**
 * The step's settings, plus those the tutorial marks with a dataset icon by mistake
 * (`{% icon param-file %} *"threshold"*: `0.8``). The text cannot tell a value from a
 * dataset's name, so only a form that never uses the label for a dataset settles it.
 */
function settingsToGrade(step: LessonStep, form: GalaxyToolForm | null): GradedSetting[] {
  const listedSettings = step.settings.filter((s) => s.importance !== "ignore");
  if (!form) return listedSettings;
  const fields = listFormInputs(form.inputs ?? []);
  const settings = withFormLabels(listedSettings, fields);
  // Blocks are paired by order, which is lost between the step's two lists.
  const listed = new Set(step.settings.map((s) => settingKey(s.labelPath)));
  const mismarked = step.inputs.flatMap(({ labelPath, description }): LessonSetting[] => {
    const value = plainValue(description);
    if (value === undefined || listed.has(settingKey(labelPath))) return [];
    const label = normalizeLabelSegment(labelPath[labelPath.length - 1]);
    const named = fields.filter((f) => normalizeLabelSegment(f.label || f.name || "") === label);
    if (named.length === 0 || named.some(isDatasetInput)) return [];
    return [{ labelPath, expectedValue: value, importance: "notable" }];
  });
  return [...settings, ...mismarked];
}

/** The value, when a description is nothing but one quoted value, a number or yes/no. */
function plainValue(description: string): string | undefined {
  const text = description.trim();
  return (
    text.match(/^`([^`]+)`$/)?.[1].trim() ??
    text.match(/^(?:yes|no|true|false|-?\d+(?:\.\d+)?)$/i)?.[0]
  );
}

function gradeSettings(
  settings: GradedSetting[],
  flattened: FlattenedParameter[],
): CriterionVerdict[] {
  const groups = new Map<string, number[]>();
  settings.forEach(({ labelPath }, i) => {
    const key = settingKey(labelPath);
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });

  const rows: FlattenedParameter[][] = [];
  for (const group of groups.values()) {
    // Numbers that repeat (copied blocks) or are partly missing cannot say which block is meant.
    const numbers = group.map((i) =>
      JSON.stringify(headingsAbove(settings[i].labelPath).map((h) => h.instance)),
    );
    const byNumber =
      new Set(numbers).size === group.length &&
      group.every((i) => headingsAbove(settings[i].labelPath).some((h) => h.instance));
    group.forEach((i, index) => {
      rows[i] = selectRows(settings[i], flattened, {
        occurrence: { index, total: group.length },
        ignoreNumbers: group.length > 1 && !byNumber,
      });
    });
  }
  const settled = settleRows(settings, [...groups.values()], rows, flattened);
  const verdicts = settings.map((setting, i) => gradeRows(setting, rows[i], true));

  for (const group of groups.values()) {
    // Adding the same blocks in another order is often fine, so do not call it a mistake. The
    // tutorial may give the setting for only some of the blocks.
    if (
      !group.some((i) => settled.has(i)) &&
      group.some((i) => verdicts[i].status === "differs") &&
      valuesInOtherBlocks(
        group.map((i) => settings[i]),
        flattened,
      )
    ) {
      for (const i of group.filter((g) => verdicts[g].status === "differs")) {
        verdicts[i] = {
          ...verdicts[i],
          status: "not_checkable",
          note: "The tutorial's value is in the job, but in a different block; the blocks may be in another order.",
        };
      }
    }
  }
  for (const i of settingsWithoutOwnRow(settings, rows)) {
    // Which of them is wrong is unknown, so this only keeps the step from passing.
    if (verdicts[i].status !== "not_checkable" || rows[i].length < 2) continue;
    verdicts[i].actual ??= [...new Set(rows[i].map((p) => p.displayValue ?? ""))].join(" / ");
  }
  return verdicts.map((verdict, i) => gradeGuessedLabel(settings[i], verdict));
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

  const titleOf = (id: string) => lesson.steps.find((s) => s.id === id)?.title ?? id;
  if (dataset.file_size === 0 && !dataset.purged) {
    notes.push("This output is empty, so find out why before using it.");
  }
  const sharing = Object.keys(existingLinks).filter(
    (id) => id !== stepId && existingLinks[id] === dataset.id,
  );
  if (sharing.length > 0) {
    notes.push(`This dataset is also linked to ${quoteTitles(sharing.map(titleOf))}.`);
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
    if (status === "matched") {
      notes.push("Only the format was checked, not which file this is.");
    }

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
  const mayHaveMismarked = step.inputs.some((i) => plainValue(i.description) !== undefined);
  if ((activeSettings.length > 0 || mayHaveMismarked) && toolVerdict.status === "matched") {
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
      criteria.push(...gradeSettings(settingsToGrade(step, form), flattened));
    }
  }

  // 3. Upstream input check. A run on another file is never called wrong, because the learner
  // may have good reasons for it, but the step is not passed either.
  const checkedInputs = new Set<string>();
  if (step.upstreamStepIds.length > 0) {
    const inputIds = collectJobInputDatasetIds(job);
    for (const upstreamId of step.upstreamStepIds) {
      const linkedUpstream = existingLinks[upstreamId];
      if (!linkedUpstream) continue;
      const used = await inputsFrom(client, linkedUpstream, inputIds);
      for (const id of used.ids) checkedInputs.add(id);
      if (inputIds.size === 0) {
        criteria.push({
          kind: "input",
          label: `Input from ${upstreamId}`,
          status: "not_checkable",
          expected: linkedUpstream,
          note: "Job input references were not available.",
        });
      } else if (used.ids.length > 0) {
        criteria.push({
          kind: "input",
          label: `Input from ${upstreamId}`,
          status: "matched",
          expected: linkedUpstream,
          actual: used.ids.includes(linkedUpstream) ? linkedUpstream : used.ids.join(", "),
        });
        if (used.maybeMixedUp) {
          notes.push(
            `This run used another output of "${titleOf(upstreamId)}" than the linked one, so check that it is the right one.`,
          );
        }
      } else {
        const msg = `This run did not use the dataset linked to "${titleOf(upstreamId)}", so check that it had the right input.`;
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
  // - Any required setting uncheckable (or all gradable settings uncheckable) -> not_checkable
  // - Any mismatch seen but not confirmed, or a run on another file -> not_checkable, so a
  //   possible mistake never passes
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
  // Tutorials often list a dataset among the settings. A step with nothing else to grade is
  // judged by its tool, like a step without settings.
  const gradable = settingCriteria.filter((c) => c.note !== DATASET_INPUT_NOTE);
  const allSettingsUncheckable =
    gradable.length > 0 && gradable.every((c) => c.status === "not_checkable");
  const hasUnconfirmedMismatch = settingCriteria.some(
    (c) => c.status === "not_checkable" && c.actual !== undefined,
  );
  const hasOtherInput = criteria.some(
    (c) => c.kind === "input" && c.status === "not_checkable" && c.actual !== undefined,
  );
  const hasMatch = criteria.some((c) => c.status === "matched");
  const status: StepVerdictStatus = hasDiff
    ? "differs"
    : hasUncheckableRequired || allSettingsUncheckable || hasUnconfirmedMismatch || hasOtherInput
      ? "not_checkable"
      : hasMatch
        ? "matched"
        : "not_checkable";
  if (status === "matched" && (step.inputs.length > 0 || step.upstreamStepIds.length > 0)) {
    if (!criteria.some((c) => c.kind === "input" && c.status === "matched")) {
      notes.push(settingCriteria.length > 0 ? INPUT_NOT_CHECKED_NOTE : ONLY_TOOL_CHECKED_NOTE);
    } else if (checkedInputs.size < collectJobInputDatasetIds(job).size) {
      const unlinked = step.upstreamStepIds.filter((id) => !existingLinks[id]).map(titleOf);
      const hint = unlinked.length > 0 ? ` Link ${quoteTitles(unlinked)} to check the rest.` : "";
      notes.push(`Not every input of this run was checked.${hint}`);
    } else if (await fillSeveralInputs(client, job, checkedInputs)) {
      notes.push("The right files were used, but which input each one went into was not checked.");
    }
  }
  const unchecked = uncheckedSettingsNote(settingCriteria);
  if (unchecked) notes.push(unchecked);
  if (
    status === "matched" &&
    settingCriteria.length === 0 &&
    !notes.includes(ONLY_TOOL_CHECKED_NOTE)
  ) {
    notes.push(NO_SETTINGS_NOTE);
  }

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

/** Lowercased repo and tool names whose jobs can satisfy this step. */
function acceptedTools(step: LessonStep): Set<string> {
  const parsed = step.toolId ? parseToolId(step.toolId) : undefined;
  const accepted = new Set(
    [step.toolRepo, parsed?.repo, parsed?.tool, ...(step.allowedAlternativeRepos ?? [])]
      .filter((r): r is string => Boolean(r))
      .map((r) => r.toLowerCase()),
  );
  // Tutorials still name the old upload tool, but Galaxy now runs uploads with another one.
  if (accepted.has("upload1")) accepted.add("__data_fetch__");
  return accepted;
}

/** The tool a step names, without its repo: one repo can hold many unrelated tools. */
function namedTool(step: LessonStep): string | undefined {
  return step.toolId ? parseToolId(step.toolId).tool : undefined;
}

function isUploadTool(toolId: string): boolean {
  return /upload|__data_fetch__/i.test(toolId);
}

interface CandidateRun {
  job: GalaxyJobSummary;
  /** Usable outputs, oldest first. */
  datasets: GalaxyHistoryItem[];
  accepts: (step: LessonStep) => boolean;
}

/** Where the run of a step sits, in the tutorial and in the history. */
interface Placed {
  step: number;
  hid: number;
}

const FETCH_BATCH = 8;

/** A long history can hold hundreds of runs; do not ask Galaxy for all of them at once. */
async function inBatches<T>(items: T[], read: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += FETCH_BATCH) {
    await Promise.all(items.slice(i, i + FETCH_BATCH).map(read));
  }
}

interface RunParameters {
  flattened: FlattenedParameter[];
  form: GalaxyToolForm | null;
}

/** Display rows of each job, read with its tool form. Jobs we cannot read are left out. */
async function fetchRunParameters(
  client: GalaxyReadClient,
  jobs: GalaxyJobSummary[],
): Promise<Map<string, RunParameters>> {
  const forms = new Map<string, Promise<GalaxyToolForm | null>>();
  const results = new Map<string, RunParameters>();
  const read = async (job: GalaxyJobSummary) => {
    const display = await client.getJobParametersDisplay(job.id).catch(() => null);
    if (!display) return;
    const formKey = `${job.tool_id} ${job.tool_version ?? ""}`;
    if (!forms.has(formKey)) forms.set(formKey, fetchToolForm(client, job));
    const form = (await forms.get(formKey)) ?? null;
    results.set(job.id, {
      flattened: buildParameterPaths(display.parameters, form?.inputs),
      form,
    });
  };
  await inBatches(jobs, read);
  return results;
}

/** Whether a dataset the step names is what this run was given in that field. */
function usesNamedInput(step: LessonStep, { flattened }: RunParameters): boolean {
  return step.inputs.some(({ labelPath, description }) => {
    const label = normalizeLabelSegment(labelPath[labelPath.length - 1]);
    const names = [...description.matchAll(/`([^`]+)`/g)].map((m) => normalizeSettingValue(m[1]));
    return flattened.some(
      (p) =>
        p.normalizedPath[p.normalizedPath.length - 1] === label &&
        (!p.form || isDatasetInput(p.form.input)) &&
        // Shown as "3: reads.fastq", with several datasets on one line or on a line each.
        (p.displayValue ?? "")
          .split(/, |\n/)
          .some((shown) => names.includes(normalizeSettingValue(shown.replace(/^\s*\d+:\s/, "")))),
    );
  });
}

function versionOf(job: GalaxyJobSummary): string | undefined {
  return job.tool_version || parseToolId(job.tool_id).version;
}

// A confirmed difference outweighs lineage: tutorials name the tool an input came from
// more reliably than which run of it.
const RUN_SCORE = {
  matched: 2,
  differs: -4,
  unconfirmed: -1,
  confirmedUpstream: 3,
  suggestedUpstream: 1,
};

/**
 * Propose step-to-dataset links on a messy history (retries, detours, out-of-order
 * runs). Suggestions are never auto-applied; learners confirm them in the checklist.
 *
 * Runs of one tool are told apart by their settings, then by which upstream outputs
 * they used, then by their place in the history among the other steps' runs, and last by
 * the dataset names and tool version the tutorial gives. A lone run with wrong settings is
 * still suggested, because the learner needs it linked to be told what differs. A run that
 * contradicts a step is withheld only when another step already has a run and this one matches
 * more of that step, or as much and was made at that point. So is a failed attempt at another
 * step, made at that point, when this step's settings say nothing.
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

  const activeDatasets = contents
    .filter(
      (item) =>
        !item.deleted &&
        !item.purged &&
        item.visible !== false &&
        item.state === "ok" &&
        item.history_content_type !== "dataset_collection",
    )
    .sort((a, b) => a.hid - b.hid);

  const jobsById = new Map<string, GalaxyJobSummary>(jobs.map((j) => [j.id, j]));
  const suggestions = new Map<string, SuggestedLink>();

  // Prefer the earliest uploaded dataset (lowest HID) for upload steps.
  for (const step of lesson.steps) {
    if (step.kind !== "upload" || existingLinks[step.id]) continue;
    const chosen = activeDatasets.find((ds) => {
      const job = ds.creating_job ? jobsById.get(ds.creating_job) : undefined;
      if (job && !isUploadTool(job.tool_id)) return false;
      if (!step.expectedFormats || step.expectedFormats.length === 0) return true;
      const ext = (ds.extension ?? "").toLowerCase();
      return step.expectedFormats.some((f) => f.toLowerCase() === ext);
    });
    if (chosen) {
      suggestions.set(step.id, {
        stepId: step.id,
        stepTitle: step.title,
        datasetId: chosen.id,
        datasetHid: chosen.hid,
        datasetName: chosen.name,
        confidence: "medium",
        reason: `Matches expected format (${chosen.extension ?? "unknown"}) at HID ${chosen.hid}.`,
      });
    }
  }

  const creatingJob = new Map<string, string>();
  for (const item of contents) {
    if (item.creating_job && item.history_content_type !== "dataset_collection") {
      creatingJob.set(item.id, item.creating_job);
    }
  }
  const linkedIds = new Set(Object.values(existingLinks));
  const linkedJobs = new Set([...linkedIds].map((id) => creatingJob.get(id)));

  const steps = lesson.steps.filter((s) => s.kind !== "upload" && !existingLinks[s.id]);
  const namedTools = new Set(lesson.steps.map(namedTool));
  const runsByJob = new Map<string, CandidateRun>();
  for (const ds of activeDatasets) {
    const job = ds.creating_job ? jobsById.get(ds.creating_job) : undefined;
    if (!job || job.state !== "ok" || linkedJobs.has(job.id)) continue;
    const run = runsByJob.get(job.id);
    if (run) {
      run.datasets.push(ds);
      continue;
    }
    const { repo, tool } = parseToolId(job.tool_id);
    runsByJob.set(job.id, {
      job,
      datasets: [ds],
      accepts: (step) => {
        const accepted = acceptedTools(step);
        const alternatives = step.allowedAlternativeRepos ?? [];
        if (accepted.has(tool) || alternatives.some((r) => r.toLowerCase() === repo)) return true;
        // Tools get renamed within a repo, so the repo is enough, unless the lesson uses this
        // very tool elsewhere: then it is not another name for the one this step asks for.
        return accepted.has(repo) && (!namedTool(step) || !namedTools.has(tool));
      },
    });
  }
  const runs = [...runsByJob.values()];
  const candidates = steps.map((step) => runs.map((run) => run.accepts(step)));

  // The job list has no inputs, which tell what a run was made from.
  const wanted = runs.filter((_, r) => candidates.some((row) => row[r]));
  await inBatches(wanted, async (run) => {
    const details = await client.getJob(run.job.id).catch(() => null);
    if (!details) return;
    run.job = { ...run.job, ...details };
    jobsById.set(run.job.id, run.job);
  });

  // Settings are only worth fetching for runs that something else competes with.
  const isContested = (r: number) => {
    const wanting = candidates.filter((row) => row[r]);
    return wanting.length > 1 || wanting.some((row) => row.filter(Boolean).length > 1);
  };
  const parameters = await fetchRunParameters(
    client,
    runs.filter((_, r) => isContested(r)).map((run) => run.job),
  );
  // A learner who ran one version throughout did not pick it for the step that pins it.
  const versionsRun = new Map<string, Set<string>>();
  for (const job of [...jobsById.values()].filter((j) => j.state === "ok")) {
    const { tool } = parseToolId(job.tool_id);
    const version = versionOf(job);
    // The job list leaves out the version of built-in tools.
    if (version) versionsRun.set(tool, (versionsRun.get(tool) ?? new Set()).add(version));
  }
  const hasPinnedVersion = (step: LessonStep, job: GalaxyJobSummary): boolean =>
    (versionsRun.get(parseToolId(job.tool_id).tool)?.size ?? 0) > 1 &&
    step.toolVersion !== undefined &&
    versionOf(job) === step.toolVersion;

  const grades = steps.map((step, s) => {
    return runs.map((run, r) => {
      const read = candidates[s][r] ? parameters.get(run.job.id) : undefined;
      const criteria = read ? gradeSettings(settingsToGrade(step, read.form), read.flattened) : [];
      return {
        matched: criteria.filter((c) => c.status === "matched").length,
        differs: criteria.filter((c) => c.status === "differs").length,
        unconfirmed: criteria.filter((c) => c.status === "not_checkable" && c.actual !== undefined)
          .length,
        clues: candidates[s][r]
          ? Number(read !== undefined && usesNamedInput(step, read)) +
            Number(hasPinnedVersion(step, run.job))
          : 0,
      };
    });
  });

  const inputIds = runs.map((run) => collectJobInputDatasetIds(run.job));
  const usesDataset = (r: number, datasetId: string | undefined): boolean => {
    if (!datasetId) return false;
    if (inputIds[r].has(datasetId)) return true;
    // The linked dataset may be a sibling (a report) of the output that was used.
    const producer = jobsById.get(creatingJob.get(datasetId) ?? "");
    // Files fetched by one upload job are unrelated, so there only the exact file counts.
    if (!producer || isUploadTool(producer.tool_id)) return false;
    return [...inputIds[r]].some((id) => creatingJob.get(id) === producer.id);
  };

  const settingsScore = (s: number, r: number): number => {
    const { matched, differs, unconfirmed } = grades[s][r];
    return (
      matched * RUN_SCORE.matched +
      differs * RUN_SCORE.differs +
      unconfirmed * RUN_SCORE.unconfirmed
    );
  };

  const indexOf = new Map(lesson.steps.map((step, i) => [step.id, i]));
  const placeOf = (s: number, r: number): Placed => ({
    step: indexOf.get(steps[s].id)!,
    hid: runs[r].datasets[0].hid,
  });
  const linkedPlaces = contents.flatMap(({ id, hid }): Placed[] =>
    lesson.steps.flatMap((step, i) => (existingLinks[step.id] === id ? [{ step: i, hid }] : [])),
  );

  /** Whether the run is this step's by its settings or tool alone, so others can be placed by it. */
  const isClear = (s: number, r: number): boolean =>
    (!isContested(r) || (grades[s][r].matched > 0 && grades[s][r].differs === 0)) &&
    steps.every(
      (_, other) =>
        other === s || !candidates[other][r] || settingsScore(other, r) < settingsScore(s, r),
    );

  let anchors = linkedPlaces;
  /** How many of the anchors the run is on the right side of, if it belongs to this step. */
  const countInOrder = (s: number, r: number, among = anchors): number => {
    const { step, hid } = placeOf(s, r);
    return among.filter((a) => a.step !== step && a.step < step === a.hid < hid).length;
  };
  /** Whether the runs of the remaining steps place this run at `other` rather than at `s`. */
  const isPlacedAt = (other: number, s: number, r: number): boolean => {
    const own = [indexOf.get(steps[s].id), indexOf.get(steps[other].id)];
    const rest = anchors.filter((a) => !own.includes(a.step));
    return countInOrder(other, r, rest) > countInOrder(s, r, rest);
  };
  // Learners do work out of order, so all anchors together (at most one per step) weigh less
  // than one point, even counted double and summed over the two pairs of a swap.
  const pointWeight = 4 * lesson.steps.length + 1;
  // Learners rename datasets and use other versions, so these clues (at most two
  // per run, counted double like the order) only settle what order leaves open. Weights stay
  // whole, because assignRuns needs equal totals to compare as equal.
  const orderUnit = 9;

  const assignExcept = (withheld: Set<string>) =>
    assignRuns(steps.length, runs.length, (s, r) => {
      if (!candidates[s][r] || withheld.has(`${s} ${r}`)) return null;
      let score = settingsScore(s, r);
      for (const id of steps[s].upstreamStepIds) {
        if (usesDataset(r, existingLinks[id])) score += RUN_SCORE.confirmedUpstream;
        else if (usesDataset(r, suggestions.get(id)?.datasetId)) {
          score += RUN_SCORE.suggestedUpstream;
        }
      }
      // Two steps with the same settings score the same whichever gets the good run and whichever
      // the failed attempt. Made at the same point, the good run belongs to the step done there.
      const weight = grades[s][r].differs === 0 ? 2 : 1;
      return (
        (score * pointWeight + weight * countInOrder(s, r)) * orderUnit +
        weight * grades[s][r].clues
      );
    });

  /** Whether the run looks like a spare attempt at another step, which has a run already. */
  const isSpareAttempt = (s: number, r: number, assigned: Map<number, number>): boolean => {
    const here = grades[s][r];
    // A step whose settings say nothing about the run gives no reason to call it this step's own.
    const isSilent = here.matched === 0 && here.differs === 0;
    if (here.differs === 0 && !isSilent) return false;
    return [...assigned].some(([other, chosen]) => {
      if (other === s || !candidates[other][r]) return false;
      const there = grades[other][r];
      // It may still be this step's only attempt, so where the settings do not favour the other
      // step, it takes both a better run there and the history order to rule that out.
      const isBeaten = () =>
        settingsScore(other, chosen) > settingsScore(other, r) && isPlacedAt(other, s, r);
      if (isSilent) return there.differs > 0 && isBeaten();
      // A step that lists few settings contradicts nothing, which does not make the run its
      // own; one that lists many can match more and still contradict the run more.
      if (there.differs > here.differs) return false;
      return there.matched === here.matched ? isBeaten() : there.matched > here.matched;
    });
  };

  const assign = (): Map<number, number> => {
    const withheld = new Set<string>();
    // Each pass withholds at least one more pair, so this ends.
    for (;;) {
      const assigned = assignExcept(withheld);
      const spare = [...assigned].filter(([s, r]) => isSpareAttempt(s, r, assigned));
      if (spare.length === 0) return assigned;
      for (const [s, r] of spare) withheld.add(`${s} ${r}`);
    }
  };

  const suggestRun = (step: LessonStep, s: number, r: number): SuggestedLink => {
    const { job, datasets } = runs[r];
    // Prefer non-HTML text/report outputs when a text parser is configured.
    const readable = datasets.filter((ds) => (ds.extension ?? "").toLowerCase() !== "html");
    const usable = step.outputParser !== "generic" && readable.length > 0 ? readable : datasets;
    const ds = usable[usable.length - 1];
    const parsed = parseToolId(job.tool_id);
    const { matched, differs } = grades[s][r];
    const reasons = [`Created by ${parsed.tool || parsed.repo}`];
    const usesLinked = step.upstreamStepIds.some((id) => usesDataset(r, existingLinks[id]));
    if (usesLinked) reasons.push("uses linked upstream dataset");
    if (matched > 0) reasons.push(`settings matching the tutorial: ${matched}`);
    if (differs > 0) reasons.push(`settings that differ: ${differs}`);
    return {
      stepId: step.id,
      stepTitle: step.title,
      datasetId: ds.id,
      datasetHid: ds.hid,
      datasetName: ds.name,
      jobId: job.id,
      toolId: job.tool_id,
      confidence: usesLinked ? "high" : "medium",
      reason: `${reasons.join("; ")} (HID ${ds.hid}).`,
    };
  };

  // Which upstream run a step used, and which runs came before and after it, is only known
  // once those other steps have a run, so repeat with the previous round's suggestions. The
  // cap covers rounds that alternate.
  let previous = "";
  for (let round = 0; round < 4; round++) {
    const assigned = assign();
    const current = JSON.stringify([...assigned].sort(([a], [b]) => a - b));
    if (current === previous) break;
    previous = current;
    anchors = [
      ...linkedPlaces,
      ...[...assigned].filter(([s, r]) => isClear(s, r)).map(([s, r]) => placeOf(s, r)),
    ];
    for (const [s, step] of steps.entries()) {
      const r = assigned.get(s);
      if (r === undefined) suggestions.delete(step.id);
      else suggestions.set(step.id, suggestRun(step, s, r));
    }
  }

  return lesson.steps.flatMap((step) => suggestions.get(step.id) ?? []);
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
