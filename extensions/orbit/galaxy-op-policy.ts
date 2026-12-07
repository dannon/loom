/**
 * What the brain layers on a galaxy-ops operation it does not own: policy, never behaviour.
 *
 * An operation does what Galaxy does; a policy decides whether this call should go out at all
 * (`check`), what it waits behind or rewrites on the way (`around`), and what the model is told
 * when Galaxy refuses it (`refused`). Keeping the two apart is what lets a bridging op be deleted
 * when galaxy-ops ships the same operation without the brain losing what it adds.
 *
 * Policies see the tool's arguments as the model sent them: snake_case, after pi's validation.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { galaxyArtifactUrl } from "../../shared/galaxy-artifact-links.js";
import { pageContentProblem } from "../../shared/galaxy-page-cells.js";
import { malformedObjectIds } from "../../shared/malformed-object-ids.js";
import { sectionsHeaded } from "../../shared/markdown-sections.js";
import { pageContentHash } from "../../shared/page-content-hash.js";
import { installedCapabilityProfile } from "../../shared/capability-profile-installed.js";
import { ELISION_MARKER } from "../../shared/record-excerpt.js";
import { utf8ByteLength } from "../../shared/truncate-middle.js";
import { galaxyGet, getGalaxyConfig } from "./galaxy-api";
import { galaxyOutputStore } from "./galaxy-output-store";
import { malformedIdsRefusal, pageBody } from "./galaxy-page-ops";
import {
  extractDatasetRefs,
  formatPreflightAdvisories,
  formatPreflightRefusal,
  hasStaticKeyOrShapeError,
  preflightToolRun,
  type DataTableLookupResult,
  type PreflightResult,
} from "./galaxy-preflight";
import {
  cacheRawToolSchema,
  captureSchemaCacheFence,
  fetchCachedDataTable,
  fetchCachedDatatypeGraph,
  fetchCachedToolSchema,
  fetchInputDatasetFacts,
  resetGalaxySchemaCaches,
} from "./galaxy-schema-cache";
import {
  formatCompactSchemaProjection,
  matchesSchemaKey,
  normalizeToolInputs,
  projectToolSchema,
  type ProjectedToolSchema,
} from "./galaxy-schema-projector";
import type { RecordStore } from "./record-store";
import {
  installedRecordStore,
  NEW_NOTEBOOK_PAGE,
  recordPageFor,
  withRecordLock,
} from "./record-store-seam";

export type GalaxyOpArgs = Record<string, unknown>;

export interface GalaxyOpPolicy {
  /**
   * Fills in what the model left out, before pi validates the arguments. Synchronous and
   * side-effect free: it runs on every call, refused or not.
   */
  prepare?(args: GalaxyOpArgs): GalaxyOpArgs;
  /** The brain's refusal before the operation runs, or undefined to let it run. */
  check?(args: GalaxyOpArgs, call: { signal: AbortSignal }): Promise<string | undefined>;
  /** Runs the call; `call` sends `args`, or the arguments it is given in their place. */
  around?<T>(
    call: (sent?: GalaxyOpArgs) => Promise<T>,
    args: GalaxyOpArgs,
    ctx: { signal: AbortSignal },
  ): Promise<T>;
  /** A replacement for Galaxy's refusal message, when the policy has something to add. */
  refused?(message: string, args: GalaxyOpArgs): string | undefined;
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  !!value && typeof value === "object" && !Array.isArray(value);

// A lookup the deadline cut short is not a lookup that failed: failing open there would let the
// call run after the model was told its result is unknown.
function rethrowIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}

/**
 * `work`, given up on once `signal` aborts. The deadline only stops waiting for a call; a
 * transport that ignores its signal leaves the call itself pending, and a lock held across it
 * would never be released.
 */
function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(signal.reason);
    signal.addEventListener("abort", abandon, { once: true });
    work().then(
      (value) => {
        signal.removeEventListener("abort", abandon);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abandon);
        reject(error);
      },
    );
  });
}

// ── run_tool: input keys Galaxy would not read ───────────────────────────────────────────────────

/**
 * Whether Galaxy's legacy tool state reads `key` for these declared inputs: a parameter by its
 * name, a repeat's instance as `name_N|`, a conditional or section member as `name|`, the way
 * Galaxy's `_populate_state_legacy` builds its keys.
 */
function reads(declared: unknown, key: string): boolean {
  return (Array.isArray(declared) ? declared : []).filter(isRow).some((p) => {
    const name = String(p.name ?? "");
    if (!name) return false;
    if (p.type === "repeat" || p.type === "upload_dataset") {
      const instance = key.match(/^(.+?)_\d+\|(.+)$/);
      return instance?.[1] === name && reads(p.inputs, instance[2]);
    }
    if (p.type === "conditional") {
      const test = isRow(p.test_param) ? p.test_param.name : undefined;
      if (key === test) return true;
      const rest = key.startsWith(`${name}|`) ? key.slice(name.length + 1) : undefined;
      return (
        rest !== undefined &&
        (rest === test ||
          (Array.isArray(p.cases) ? p.cases : []).some((c) => isRow(c) && reads(c.inputs, rest)))
      );
    }
    if (p.type === "section") {
      return key.startsWith(`${name}|`) && reads(p.inputs, key.slice(name.length + 1));
    }
    return key === name;
  });
}

/** The keys Galaxy reads for these declared inputs, a repeat shown by its first instance. */
function keysOf(declared: unknown, prefix = ""): string[] {
  return (Array.isArray(declared) ? declared : []).filter(isRow).flatMap((p) => {
    const key = `${prefix}${String(p.name)}`;
    if (p.type === "repeat" || p.type === "upload_dataset") return keysOf(p.inputs, `${key}_0|`);
    if (p.type === "conditional") {
      const test = isRow(p.test_param) ? String(p.test_param.name) : "";
      const cases = (Array.isArray(p.cases) ? p.cases : [])
        .filter(isRow)
        .flatMap((c) => keysOf(c.inputs, `${key}|`));
      return [`${key}|${test}`, ...new Set(cases)];
    }
    return p.type === "section" ? keysOf(p.inputs, `${key}|`) : [key];
  });
}

/**
 * A refusal for run_tool input keys the tool does not declare. Galaxy drops a key it does not
 * read without a word and runs the tool on its defaults, so a misspelt parameter becomes a job
 * that answers a different question. Anything this cannot establish -- a failed lookup, a schema
 * for another tool or version, a tool with no declared inputs -- is left for Galaxy to decide.
 */
export async function unreadInputs(
  args: GalaxyOpArgs,
  { signal }: { signal: AbortSignal },
): Promise<string | undefined> {
  const { tool_id: toolId, tool_version: version, inputs } = args;
  if (!isRow(inputs) || typeof toolId !== "string" || !toolId) return undefined;
  const pinned = typeof version === "string" && version ? version : undefined;
  let schema: unknown;
  try {
    schema = await galaxyGet(
      `/tools/${encodeURIComponent(toolId)}?io_details=true${pinned ? `&tool_version=${encodeURIComponent(pinned)}` : ""}`,
      signal,
    );
  } catch {
    rethrowIfAborted(signal);
    return undefined;
  }
  if (!isRow(schema) || !Array.isArray(schema.inputs) || schema.inputs.length === 0) {
    return undefined;
  }
  // Galaxy expands a short id and serves its newest version when the one asked for is missing;
  // a schema for another tool or version says nothing about this call.
  const id = String(schema.id ?? "");
  if (!(id === toolId || id.startsWith(`${toolId}/`))) return undefined;
  if (pinned && schema.version !== pinned) return undefined;
  const unread = Object.keys(inputs).filter(
    (key) =>
      !key.startsWith("__") && !key.endsWith("|__identifier__") && !reads(schema.inputs, key),
  );
  if (unread.length === 0) return undefined;
  const list = (keys: string[]) => keys.map((k) => JSON.stringify(k)).join(", ");
  return (
    `Refused: ${toolId} has no input at ${list(unread)}, so Galaxy would drop ` +
    `${unread.length > 1 ? "them" : "it"} and run the tool without saying so. The keys it ` +
    `reads are ${list(keysOf(schema.inputs))}. A repeat takes one key prefix per instance ` +
    `(\`name_0|\`, \`name_1|\`), a conditional or section member is \`name|member\`, and a ` +
    `parameter that takes several datasets takes them under its own key as {"values": [...]}.`
  );
}

// ── run_tool preflight & tool schema compaction ──────────────────────────────────────────────────

const TOOL_DETAILS_COMPACT_BYTES = 12_000;
// Hard ceiling on the entire compacted `get_tool_details` `env.data` object so the outer
// envelope stays well below `GALAXY_SPILL_BYTES` (20 KiB) and never hides `full_schema_output_id`.
const TOOL_DETAILS_COMPACT_MAX_BYTES = 16_000;
const TOOL_DESCRIPTION_MAX_BYTES = 512;

function capStringUtf8(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const enc = new TextEncoder();
  const buf = enc.encode(text);
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return `${new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf.subarray(0, end))}...`;
}

function sliceArrayToBudget<T>(
  items: readonly T[],
  maxBytes: number,
): { kept: T[]; omitted: number } {
  const kept: T[] = [];
  let bytes = 2; // "[]"
  for (const item of items) {
    const size = utf8ByteLength(JSON.stringify(item)) + (kept.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) break;
    kept.push(item);
    bytes += size;
  }
  return { kept, omitted: items.length - kept.length };
}

function buildBoundedCompactToolDetails(
  raw: Row,
  projected: ProjectedToolSchema,
  outputId: string,
): Row {
  const description =
    typeof raw.description === "string"
      ? capStringUtf8(raw.description, TOOL_DESCRIPTION_MAX_BYTES)
      : undefined;
  const pointerHint = `Use galaxy_read_output({ outputId: ${JSON.stringify(outputId)}, pointer: "/inputs" }) to inspect the raw schema.`;

  // Cap auxiliary arrays so a tool with dozens of conditionals/repeats cannot push the compacted
  // envelope past the 20 KiB spill threshold.
  const condSlice = sliceArrayToBudget(projected.conditionals, 2_500);
  const repSlice = sliceArrayToBudget(projected.repeats, 1_000);
  const ptrSlice = sliceArrayToBudget(projected.truncatedChoicesPointers, 1_500);

  const assemble = (
    projMaxBytes: number,
    includeAux: boolean,
  ): { data: Row; serializedBytes: number } => {
    const compact = formatCompactSchemaProjection(projected, { outputId, maxBytes: projMaxBytes });
    const data: Row = {
      id: projected.toolId || raw.id,
      name: projected.name ?? raw.name,
      version: projected.toolVersion || raw.version,
      ...(description !== undefined ? { description } : {}),
      projected_schema: compact.text,
      overflowed: compact.overflowed,
      omitted_param_count: compact.omittedParamCount,
      conditionals: includeAux ? condSlice.kept : [],
      ...(includeAux && condSlice.omitted > 0
        ? { conditionals_omitted: condSlice.omitted }
        : !includeAux && projected.conditionals.length > 0
          ? { conditionals_omitted: projected.conditionals.length }
          : {}),
      repeats: includeAux ? repSlice.kept : [],
      ...(includeAux && repSlice.omitted > 0
        ? { repeats_omitted: repSlice.omitted }
        : !includeAux && projected.repeats.length > 0
          ? { repeats_omitted: projected.repeats.length }
          : {}),
      truncated_choices_pointers: includeAux ? ptrSlice.kept : [],
      ...(includeAux && ptrSlice.omitted > 0
        ? { truncated_choices_pointers_omitted: ptrSlice.omitted }
        : !includeAux && projected.truncatedChoicesPointers.length > 0
          ? { truncated_choices_pointers_omitted: projected.truncatedChoicesPointers.length }
          : {}),
      full_schema_output_id: outputId,
      full_schema_pointer_hint: pointerHint,
    };
    return { data, serializedBytes: utf8ByteLength(JSON.stringify(data)) };
  };

  let projBudget = 9_000;
  let attempt = assemble(projBudget, true);
  while (attempt.serializedBytes > TOOL_DETAILS_COMPACT_MAX_BYTES && projBudget > 512) {
    const overshoot = attempt.serializedBytes - TOOL_DETAILS_COMPACT_MAX_BYTES;
    projBudget = Math.max(512, projBudget - Math.max(overshoot + 256, 512));
    attempt = assemble(projBudget, true);
  }
  if (attempt.serializedBytes > TOOL_DETAILS_COMPACT_MAX_BYTES) {
    attempt = assemble(Math.min(projBudget, 4_000), false);
  }
  return attempt.data;
}

/**
 * Passing preflight advisories (warnings + skipped checks) keyed by the exact `args` object
 * shared between `run_tool.check` and `run_tool.around`.
 */
const runToolPreflight = new WeakMap<GalaxyOpArgs, PreflightResult>();

async function preflightRunTool(
  args: GalaxyOpArgs,
  { signal }: { signal: AbortSignal },
): Promise<string | undefined> {
  const { tool_id: rawToolId, tool_version: version, inputs: rawInputs } = args;
  if (!isRow(rawInputs) || typeof rawToolId !== "string" || !rawToolId) return undefined;
  const toolId = rawToolId;
  const inputs = rawInputs;
  const pinned = typeof version === "string" && version ? version : undefined;
  const initialCreds = getGalaxyConfig();

  const credsChanged = (): boolean => {
    if (!initialCreds) return false;
    const current = getGalaxyConfig();
    return (
      current === null || current.url !== initialCreds.url || current.apiKey !== initialCreds.apiKey
    );
  };

  const recordSchemaSkip = (reason: string): undefined => {
    runToolPreflight.set(args, {
      ok: true,
      errors: [],
      warnings: [],
      checksSkipped: [{ check: "schema", reason }],
    });
    return undefined;
  };

  async function evaluate(bypassCache: boolean): Promise<{
    result: PreflightResult | null;
    usedCacheForError: boolean;
    schemaSkippedReason?: string;
  }> {
    const schemaRes = await fetchCachedToolSchema(toolId, pinned, { signal, bypassCache });
    if (credsChanged()) {
      return {
        result: null,
        usedCacheForError: false,
        schemaSkippedReason: "Galaxy server or credentials changed during preflight",
      };
    }
    if (!schemaRes.entry) {
      return {
        result: null,
        usedCacheForError: false,
        schemaSkippedReason: schemaRes.skippedReason ?? "Tool schema unavailable",
      };
    }
    const schema = schemaRes.entry.projected;

    // Check flat/nested conflicts and key/branch validity before fetching dataset/table metadata.
    const normalized = normalizeToolInputs(inputs, schema);
    if (hasStaticKeyOrShapeError(schema, normalized)) {
      const earlyResult = preflightToolRun({ schema, inputs, datasets: new Map() });
      if (!earlyResult.ok) {
        const usedCacheForError = schemaRes.fromCache;
        return {
          result: usedCacheForError
            ? { ...earlyResult, usedCachedRefusalSource: true }
            : earlyResult,
          usedCacheForError,
        };
      }
    }

    const refs = extractDatasetRefs(normalized.flat);
    let needsDatatypes = false;
    const neededTables = new Set<string>();

    for (const [key, value] of Object.entries(normalized.flat)) {
      const match = matchesSchemaKey(schema, key, normalized.flat);
      if (!match.matched || match.inactiveBranchHint !== undefined) continue;
      for (const p of match.params) {
        if (p.accepts && p.accepts.length > 0 && !p.accepts.includes("data")) {
          if (refs.some((r) => r.key === key)) needsDatatypes = true;
        }
        if (p.dataTable) {
          const hasConcreteString =
            (typeof value === "string" && value.trim() !== "") ||
            (Array.isArray(value) && value.some((v) => typeof v === "string" && v.trim() !== ""));
          if (hasConcreteString) neededTables.add(p.dataTable);
        }
      }
    }

    const [datasetRes, datatypeRes, tableEntries] = await Promise.all([
      refs.length > 0
        ? fetchInputDatasetFacts(refs, signal)
        : Promise.resolve({ datasets: new Map(), skipped: [] }),
      needsDatatypes
        ? fetchCachedDatatypeGraph({ signal, bypassCache })
        : Promise.resolve({ graph: null, fromCache: false }),
      Promise.all(
        [...neededTables].map(
          async (name) =>
            [name, await fetchCachedDataTable(name, { signal, bypassCache })] as const,
        ),
      ),
    ]);

    if (credsChanged()) {
      return {
        result: null,
        usedCacheForError: false,
        schemaSkippedReason: "Galaxy server or credentials changed during preflight",
      };
    }

    const dataTables = new Map<string, DataTableLookupResult>();
    const tableFromCache = new Map<string, boolean>();
    for (const [name, fetched] of tableEntries) {
      dataTables.set(name, fetched.result);
      tableFromCache.set(name, fetched.fromCache);
    }

    const result = preflightToolRun({
      schema,
      inputs,
      datasets: datasetRes.datasets,
      datatypes: datatypeRes.graph,
      dataTables,
      skippedChecks: datasetRes.skipped,
    });

    const usedCacheForError =
      !result.ok &&
      result.errors.some((e) => {
        if (
          e.code === "unknown_key" ||
          e.code === "inactive_branch_key" ||
          e.code === "conflicting_input_shape" ||
          e.code === "collection_shape_mismatch"
        ) {
          return schemaRes.fromCache;
        }
        if (e.code === "datatype_mismatch") {
          return schemaRes.fromCache || datatypeRes.fromCache;
        }
        if (e.code === "reference_index_missing") {
          const match = matchesSchemaKey(schema, e.key, normalized.flat);
          const cachedTable = match.params.some(
            (p) => p.dataTable !== undefined && tableFromCache.get(p.dataTable) === true,
          );
          return schemaRes.fromCache || cachedTable;
        }
        return false;
      });

    return {
      result: usedCacheForError ? { ...result, usedCachedRefusalSource: true } : result,
      usedCacheForError,
    };
  }

  let outcome = await evaluate(false);
  // Never emit a refusal backed by a cached schema, datatype graph, or data table without one
  // cache-bypassing refetch first.
  if (outcome.result && !outcome.result.ok && outcome.usedCacheForError) {
    outcome = await evaluate(true);
  }
  if (!outcome.result) {
    return recordSchemaSkip(outcome.schemaSkippedReason ?? "Tool schema unavailable");
  }
  if (!outcome.result.ok) {
    return formatPreflightRefusal(toolId, outcome.result);
  }
  if (outcome.result.warnings.length > 0 || outcome.result.checksSkipped.length > 0) {
    runToolPreflight.set(args, outcome.result);
  }
  return undefined;
}

function attachRunToolAdvisories<T>(env: T, args: GalaxyOpArgs): T {
  const preflight = runToolPreflight.get(args);
  if (!preflight) return env;
  const advisories = formatPreflightAdvisories(preflight);
  if (!advisories || !isRow(env) || env.success === false) return env;
  const extra: Row = {};
  if (preflight.warnings.length > 0) extra.preflight_warnings = preflight.warnings;
  if (preflight.checksSkipped.length > 0) extra.preflight_skipped = preflight.checksSkipped;
  const nextMessage =
    typeof env.message === "string" && env.message ? `${env.message}\n${advisories}` : advisories;
  const nextData = isRow(env.data) ? { ...env.data, ...extra } : env.data;
  return { ...env, ...extra, message: nextMessage, data: nextData } as T;
}

// ── pages: what the model was shown, and section edits against the page as it is now ────────────

/**
 * Page bodies this session's model was shown, keyed by page and the content_hash it saw with
 * them. Enough to tell whether a section the model is rewriting moved since it read the page.
 */
const shown = new Map<string, string>();
const SHOWN_KEPT = 20;
const shownKey = (pageId: string, hash: string) => JSON.stringify([pageId, hash]);

function remember(pageId: string, body: string, claimed: unknown): void {
  const hash = pageContentHash(body);
  // A body that does not hash to what the model was told is not what it saw.
  if (typeof claimed === "string" && claimed !== hash) return;
  const key = shownKey(pageId, hash);
  shown.delete(key);
  shown.set(key, body);
  if (shown.size > SHOWN_KEPT) shown.delete(shown.keys().next().value!);
}

/** Forget every page body; a new session's model has been shown none. */
export function resetShownPages(): void {
  shown.clear();
}

/** Keep the page a successful call answered with as what the model was shown. */
function shownPage<T>(env: T, args: GalaxyOpArgs): T {
  const { success, data } = (env ?? {}) as { success?: unknown; data?: unknown };
  if (
    success === true &&
    isRow(data) &&
    typeof args.page_id === "string" &&
    (data.content_editor != null || data.content != null)
  ) {
    remember(args.page_id, pageBody(data as Parameters<typeof pageBody>[0]), data.content_hash);
  }
  return env;
}

/**
 * A section edit's arguments against the page as it is now. Orbit writes into the record page
 * itself (the poller's job blocks, the session's own lines), so a hash the model read before one
 * of those writes no longer matches. When the model's read is known and the sections it replaces
 * are unchanged since, the edit is just as right against the current page, and is sent with the
 * current hash. Anything else goes as given, and the bridge refuses a stale hash. A hash the
 * model did not send is never supplied.
 */
async function againstCurrent(args: GalaxyOpArgs, signal: AbortSignal): Promise<GalaxyOpArgs> {
  const { expect_hash: read, section_heading: heading, page_id: pageId } = args;
  if (typeof read !== "string" || typeof heading !== "string" || typeof pageId !== "string") {
    return args;
  }
  if (args.content != null) return args;
  const base = shown.get(shownKey(pageId, read));
  if (base === undefined) return args;
  let current: string;
  try {
    const page = await galaxyGet<Parameters<typeof pageBody>[0] | null>(
      `/pages/${encodeURIComponent(pageId)}`,
      signal,
    );
    current = pageBody(page ?? {});
  } catch {
    rethrowIfAborted(signal);
    return args;
  }
  const now = pageContentHash(current);
  if (now === read) return args;
  const same =
    JSON.stringify(sectionsHeaded(base, heading)) ===
    JSON.stringify(sectionsHeaded(current, heading));
  return same ? { ...args, expect_hash: now } : args;
}

const HEADING_LINE = /^#{1,6}\s+\S/;

/** A refusal for a section edit that would leave its text without a heading on the page. */
function headingless(args: GalaxyOpArgs): string | undefined {
  if (args.section_heading == null) return undefined;
  const heading = String(args.section_heading);
  // No heading line on a page holds a newline, so such a heading never matches and the edit
  // would land at the end of the page.
  if (heading.includes("\n")) {
    return (
      `Refused: section_heading is one line, the heading line exactly as the page writes it ` +
      `(such as "## Results"). Everything under it goes in section_content.`
    );
  }
  if (!HEADING_LINE.test(heading)) {
    return (
      `Refused: section_heading is the heading line itself, exactly as the page writes it ` +
      `(such as ${JSON.stringify(`## ${heading.trim()}`)}), not the bare title. A line the page ` +
      `does not hold as a heading adds the text at the end of the page under no heading.`
    );
  }
  // Leaves the pair refusal to the bridge, which says what is missing.
  if (args.section_content == null) return undefined;
  // Only blank lines are skipped: an indented heading line is not a heading to markdown, so the
  // section would merge into the one above it.
  const first = String(args.section_content)
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .split("\n")[0];
  if (HEADING_LINE.test(first)) return undefined;
  return (
    `Refused: section_content replaces the whole section, its heading line included, so it ` +
    `starts with ${JSON.stringify(heading)}. Without that line the page loses the heading.`
  );
}

// One of the record's own typed blocks, as the decoded record the model is shown spells it.
const TYPED_FENCE = /^\s*```(?:loom|orbit)-[\w-]+\s*$/m;

/**
 * A refusal for page text Galaxy would not take (a fence it has no cell for), before it is sent.
 * On the record page a typed block copied from the record excerpt is the likely cause, and
 * Galaxy's own advice (switch to ~~~) would leave a dead block in the record.
 */
function unrenderable(field: string, text: unknown, pageId?: unknown): string | undefined {
  const problem = typeof text === "string" ? pageContentProblem(text) : undefined;
  if (!problem) return undefined;
  if (pageId !== undefined && recordPageStore(pageId) && TYPED_FENCE.test(String(text))) {
    return (
      `Refused: ${field} holds one of the record's typed blocks (a \`\`\`orbit-... fence). ` +
      `Orbit writes those itself and puts back any a write leaves out, so leave them out of ` +
      `update_page, and record a run with galaxy_job_record or galaxy_invocation_record instead.`
    );
  }
  return `Refused: ${field} holds a block Galaxy won't accept. ${problem}`;
}

/**
 * The page a successful create_page answered with, its browser URL beside its id, so the model
 * links the page it made instead of guessing Galaxy's route for it.
 */
function linkedPage<T>(env: T): T {
  const { success, data } = (env ?? {}) as { success?: unknown; data?: unknown };
  if (success !== true || !isRow(data) || typeof data.id !== "string") return env;
  // The normalized server root every request uses: a pasted `/api` root would link a dead page.
  const url = galaxyArtifactUrl(getGalaxyConfig()?.url, "page", data.id);
  return url ? ({ ...env, data: { ...data, url } } as T) : env;
}

/** The record page's store when `pageId` names it, or stands in for it, else null. */
function recordPageStore(pageId: unknown) {
  return recordPageFor(installedRecordStore(), pageId);
}

// galaxy-grant.ts reads the profile through its env fallback, which this module's graph must not
// reach; a read-only shell installs its profile.
const readOnlyLaunch = () => installedCapabilityProfile()?.galaxy === "read";

/**
 * The conversation's notebook page, for an update_page that leaves page_id out: its id, or the
 * stand-in until the page exists. Only where the record is a page the conversation may write.
 */
function notebookPageArgs(args: GalaxyOpArgs): GalaxyOpArgs {
  if (args.page_id != null && args.page_id !== "") return args;
  const store = installedRecordStore();
  if (store?.kind !== "page" || readOnlyLaunch()) return args;
  return { ...args, page_id: store.pageId ?? NEW_NOTEBOOK_PAGE };
}

/**
 * Makes the notebook page for the write that stands in for it, once nothing has refused that
 * write, so a refused first write leaves no page behind. A refusal when it can't be made.
 */
async function madeNotebookPage(args: GalaxyOpArgs): Promise<string | undefined> {
  if (args.page_id !== NEW_NOTEBOOK_PAGE) return undefined;
  const store = installedRecordStore();
  let problem = "this conversation keeps no notebook";
  if (store?.kind === "page" && store.open && !readOnlyLaunch()) {
    try {
      await store.open();
      if (store.pageId !== undefined) {
        const refused = await unseenRecord(store);
        if (refused === undefined) madeFor.set(args, store);
        return refused;
      }
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
  }
  return (
    `Refused: the notebook page could not be made, so nothing was written. ${problem.replace(/\.?$/, ".")} ` +
    `Keep the findings in your reply until it can be.`
  );
}

/**
 * A refusal when the page this write stood in for was there already -- found again by its slug, or
 * made by another writer first -- and holds a record: the model was shown none of it, so a whole
 * page from it would replace that record, and the evidence gate judged it against an empty one.
 */
async function unseenRecord(store: { pageId?: string; read(): Promise<{ content: string }> }) {
  const held = await store.read().then(
    ({ content }) => content.trim() !== "",
    () => true,
  );
  if (!held) return undefined;
  return (
    `Refused: this conversation's notebook page already exists (\`${store.pageId}\`) and holds a ` +
    `record you haven't been shown, so nothing was written. Read it with get_page and write again ` +
    `with page_id "${store.pageId}".`
  );
}

/**
 * The record a stand-in write made its page on, by the call's arguments: a conversation switch
 * while the write waits installs another record, and the write still belongs to this one.
 */
const madeFor = new WeakMap<GalaxyOpArgs, RecordStore>();

/** The arguments with the stand-in replaced by the notebook page made for them. */
function onNotebookPage(args: GalaxyOpArgs): GalaxyOpArgs {
  if (args.page_id !== NEW_NOTEBOOK_PAGE) return args;
  const pageId = madeFor.get(args)?.pageId;
  return pageId === undefined ? args : { ...args, page_id: pageId };
}

/** A write the policy refuses after the checks have run, in the envelope a check's refusal gets. */
const refusedWrite = (message: string) => ({
  data: undefined,
  success: false as const,
  message,
  errorKind: "validation" as const,
});

/**
 * Sends a write to the record page with the run blocks it would drop put back, read from the
 * record under the lock the poller writes it under. Without its blocks' run summaries when Galaxy
 * refuses the page with them, as the page store's own writes fall back.
 */
async function withRunBlocks<T>(
  store: RecordStore,
  args: GalaxyOpArgs,
  send: (args: GalaxyOpArgs) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (!store.keepBlocks) return send(args);
  if (typeof args.content !== "string" && typeof args.section_content !== "string") {
    return send(args);
  }
  let kept: Awaited<ReturnType<NonNullable<RecordStore["keepBlocks"]>>>;
  try {
    kept = await store.keepBlocks(args);
  } catch (err) {
    rethrowIfAborted(signal);
    const why = err instanceof Error ? err.message : String(err);
    return refusedWrite(
      `Refused: the notebook page couldn't be read to keep its run blocks, so nothing was ` +
        `written (${why.replace(/\.$/, "")}). Try the write again.`,
    ) as T;
  }
  if ("refusal" in kept) return refusedWrite(kept.refusal) as T;
  if (kept.args === args) return send(args);
  const env = await send(kept.args);
  const { success, errorKind } = (env ?? {}) as { success?: unknown; errorKind?: unknown };
  const summarized =
    kept.args.content !== kept.plain.content ||
    kept.args.section_content !== kept.plain.section_content;
  return success === false && errorKind === "validation" && summarized ? send(kept.plain) : env;
}

/**
 * Keyed by operation name. These are the brain's own checks; Galaxy's server validation stays
 * the backstop for anything they do not cover.
 */
export const GALAXY_OP_POLICY: Record<string, GalaxyOpPolicy> = {
  run_tool: {
    check: preflightRunTool,
    around: async (call, args) => attachRunToolAdvisories(await call(), args),
  },
  get_tool_details: {
    around: async (call, args) => {
      const fence = captureSchemaCacheFence();
      const env = await call();
      if (
        args.io_details !== true ||
        !isRow(env) ||
        env.success !== true ||
        !isRow(env.data) ||
        typeof args.tool_id !== "string" ||
        !args.tool_id
      ) {
        return env;
      }
      const version =
        typeof args.tool_version === "string" && args.tool_version ? args.tool_version : undefined;
      const cached = cacheRawToolSchema(args.tool_id, version, env.data, fence);
      const rawJson = JSON.stringify(env.data);
      if (utf8ByteLength(rawJson) <= TOOL_DETAILS_COMPACT_BYTES) {
        return env;
      }
      const outputId = galaxyOutputStore().put(rawJson, "get_tool_details");
      const projected = cached?.projected ?? projectToolSchema(env.data);
      const compactedData = buildBoundedCompactToolDetails(env.data, projected, outputId);
      return { ...env, data: compactedData } as typeof env;
    },
  },
  get_tool_input_template: {
    around: async (call, args, { signal }) => {
      const env = await call();
      if (
        !isRow(env) ||
        env.success !== true ||
        !isRow(env.data) ||
        typeof args.tool_id !== "string" ||
        !args.tool_id
      ) {
        return env;
      }
      const { entry } = await fetchCachedToolSchema(args.tool_id, undefined, { signal });
      if (!entry || entry.projected.conditionals.length === 0) return env;
      const outputId = galaxyOutputStore().put(
        JSON.stringify(entry.raw),
        "get_tool_input_template",
      );
      const condSlice = sliceArrayToBudget(entry.projected.conditionals, 2_500);
      return {
        ...env,
        data: {
          ...env.data,
          conditional_branches: condSlice.kept,
          ...(condSlice.omitted > 0
            ? {
                conditional_branches_omitted: condSlice.omitted,
                conditional_branches_pointer_hint: `Use galaxy_read_output({ outputId: ${JSON.stringify(outputId)}, pointer: "/inputs" }) to inspect all ${entry.projected.conditionals.length} conditional branches.`,
              }
            : {}),
          full_schema_output_id: outputId,
        },
      } as typeof env;
    },
  },
  create_page: {
    check: async (args) => {
      const unaccepted = unrenderable("content", args.content);
      if (unaccepted) return unaccepted;
      const found = malformedObjectIds(typeof args.content === "string" ? args.content : null);
      return found.length > 0 ? malformedIdsRefusal(found) : undefined;
    },
    around: async (call) => linkedPage(await call()),
  },
  get_page: {
    around: async (call, args) => shownPage(await call(), args),
  },
  update_page: {
    // Leaving page_id out writes the conversation's notebook page, made by the first such write.
    prepare: notebookPageArgs,
    check: async (args) => {
      // Orbit shows the model a head-and-tail excerpt of the record; content copied from it
      // would replace the middle of the page with the marker.
      if (typeof args.content === "string" && args.content.includes(ELISION_MARKER)) {
        return (
          `Refused: this content still holds the record excerpt's elision marker ` +
          `(${ELISION_MARKER}), so writing it would delete the part of the page the excerpt ` +
          `left out. Rewrite the section you mean with section_heading and section_content instead.`
        );
      }
      // The excerpt cuts by length, so one section can straddle the cut.
      if (
        typeof args.section_content === "string" &&
        args.section_content.includes(ELISION_MARKER)
      ) {
        return (
          `Refused: this section_content still holds the record excerpt's elision marker ` +
          `(${ELISION_MARKER}), so writing it would delete the part of the section the excerpt ` +
          `left out. Read the page with get_page and rewrite the section from what it holds.`
        );
      }
      return (
        unrenderable("content", args.content, args.page_id) ??
        unrenderable("section_content", args.section_content, args.page_id) ??
        headingless(args) ??
        (await madeNotebookPage(args))
      );
    },
    around: async (call, args, { signal }) => {
      const store = madeFor.get(args) ?? recordPageStore(args.page_id);
      const run = async () => {
        const target = onNotebookPage(args);
        const sent = await againstCurrent(target, signal);
        const send = (to: GalaxyOpArgs) => call(to === args ? undefined : to);
        return shownPage(
          await (store ? withRunBlocks(store, sent, send, signal) : send(sent)),
          target,
        );
      };
      // The bridge reads the page and then writes it. On the record page the poller writes
      // under this lock, so holding it closes that window; a file record has no page id. The
      // lock ends with the deadline, not with a request that may never come back.
      return store ? withRecordLock(store.key, () => untilAborted(signal, run)) : run();
    },
  },
  // A revert rewrites the record page too, so it waits its turn behind the record's writers.
  revert_page_revision: {
    around: async (call, args, { signal }) => {
      const store = recordPageStore(args.page_id);
      return store ? withRecordLock(store.key, () => untilAborted(signal, () => call())) : call();
    },
  },
};

/** The policy's session state: a new session forgets the pages the last one was shown. */
export function registerGalaxyOpPolicy(pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    resetShownPages();
    resetGalaxySchemaCaches();
  });
}
