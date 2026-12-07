/**
 * Pure, zero-dependency fidelity-critical preflight validator for Galaxy `run_tool` calls.
 *
 * Fail-closed on verified errors (bad keys, conflicting flat/nested shapes, errored/deleted/purged
 * datasets, confirmed datatype mismatches, confirmed collection shape mismatches, confirmed missing
 * tool_data entries); fail-open with explicit warnings or `checksSkipped` entries on ambiguous or
 * unavailable checks. Browser-safe by construction: imports only `./galaxy-schema-projector`.
 */

import {
  matchesSchemaKey,
  normalizeToolInputs,
  sliceSchemaForKeys,
  type NormalizedInputsResult,
  type ProjectedParam,
  type ProjectedToolSchema,
  type SchemaSlice,
} from "./galaxy-schema-projector";

export type DatasetSrc = "hda" | "ldda" | "hdca";
export type DatasetRefKey = `${DatasetSrc}:${string}`;

export function datasetRefKey(src: DatasetSrc, id: string): DatasetRefKey {
  return `${src}:${id}`;
}

export interface InputDatasetFact {
  id: string;
  src: DatasetSrc;
  state?: string;
  deleted?: boolean;
  purged?: boolean;
  fileSize?: number | null;
  ext?: string;
  dbkey?: string | null;
  collectionType?: string | null;
  elementCount?: number | null;
  elementDatatypes?: string[];
  elementErrorCount?: number;
}

export interface DatatypeGraph {
  extToClass: Record<string, string>;
  classToClasses: Record<string, string[]>;
  converters?: Array<{ source: string; target: string }>;
}

export type DataTableLookupResult =
  | { status: "available"; values: ReadonlySet<string>; authoritativeEmpty?: boolean }
  | { status: "unavailable"; reason: string };

export interface PreflightIssue {
  code:
    | "unknown_key"
    | "conflicting_input_shape"
    | "inactive_branch_key"
    | "dataset_state"
    | "dataset_empty"
    | "datatype_mismatch"
    | "collection_shape_mismatch"
    | "dbkey_conflict"
    | "dbkey_unset_for_data_table"
    | "reference_index_missing";
  severity: "error" | "warning";
  key: string;
  message: string;
}

export interface PreflightSkippedCheck {
  check: "schema" | "dataset_metadata" | "datatypes" | "collection_shape" | "tool_data";
  key?: string;
  reason: string;
}

export interface PreflightResult {
  ok: boolean;
  errors: PreflightIssue[];
  warnings: PreflightIssue[];
  checksSkipped: PreflightSkippedCheck[];
  targetedSlice?: SchemaSlice;
  usedCachedRefusalSource?: boolean;
}

export interface ExtractedDatasetRef {
  key: string;
  src: DatasetSrc;
  id: string;
  batch?: boolean;
}

type Row = Record<string, unknown>;

const VALID_SRCS: ReadonlySet<string> = new Set(["hda", "ldda", "hdca"]);
const TERMINAL_ERROR_STATES: ReadonlySet<string> = new Set([
  "error",
  "failed_metadata",
  "discarded",
]);
const NON_OK_WARN_STATES: ReadonlySet<string> = new Set([
  "paused",
  "new",
  "queued",
  "running",
  "upload",
  "setting_metadata",
]);
const STANDARD_STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "__rerun_remap_job_id__",
  "__job_resource",
  "__page__",
  "__use_cached_job__",
  "__workflow_invocation_uuid__",
  "__tags",
  "__input_ext",
  "__current_case__",
  "__index__",
  "chromInfo",
  "dbkey",
]);
const KNOWN_COLLECTION_RANKS: ReadonlySet<string> = new Set([
  "list",
  "paired",
  "paired_or_unpaired",
  "record",
  "sample_sheet",
]);
const COMPRESSED_ARCHIVE_CLASS = "galaxy.datatypes.binary.DynamicCompressedArchive";

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isStandardStructuralKey(key: string): boolean {
  return (
    STANDARD_STRUCTURAL_KEYS.has(key) ||
    key.startsWith("__job_resource|") ||
    key.endsWith("|__identifier__") ||
    key.endsWith("|__current_case__") ||
    key.endsWith("|__index__")
  );
}

function extractRefObj(value: unknown): { src: DatasetSrc; id: string } | null {
  if (!isRow(value)) return null;
  if (typeof value.src !== "string" || !VALID_SRCS.has(value.src)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  return { src: value.src as DatasetSrc, id: value.id };
}

/** Extract all `(key, src, id)` dataset/collection references from flattened tool inputs. */
export function extractDatasetRefs(flatInputs: Record<string, unknown>): ExtractedDatasetRef[] {
  const out: ExtractedDatasetRef[] = [];

  for (const [key, value] of Object.entries(flatInputs)) {
    const direct = extractRefObj(value);
    if (direct) {
      out.push({ key, src: direct.src, id: direct.id });
      continue;
    }

    if (isRow(value) && Array.isArray(value.values)) {
      const batch = value.batch === true ? true : undefined;
      for (const elem of value.values) {
        const ref = extractRefObj(elem);
        if (ref) {
          out.push({ key, src: ref.src, id: ref.id, ...(batch ? { batch: true } : {}) });
        }
      }
      continue;
    }

    if (Array.isArray(value)) {
      for (const elem of value) {
        const ref = extractRefObj(elem);
        if (ref) {
          out.push({ key, src: ref.src, id: ref.id });
        }
      }
    }
  }

  return out;
}

/**
 * Evaluate whether `ext` satisfies any accepted extension in `accepts` according to `graph`.
 * Returns `true` if compatible, `false` if provably incompatible, or `undefined` if unknown/cannot prove.
 */
function checkDatatypeCompatibility(
  ext: string,
  accepts: readonly string[],
  graph: DatatypeGraph,
): boolean | undefined {
  if (accepts.length === 0 || accepts.includes("data")) return true;
  const known = (e: string) => Object.hasOwn(graph.extToClass, e);
  if (!known(ext)) return undefined;

  const isA = (sub: string, sup: string): boolean => {
    const subClass = graph.extToClass[sub];
    const supClass = graph.extToClass[sup];
    if (!subClass || !supClass) return false;
    return subClass === supClass || (graph.classToClasses[subClass]?.includes(supClass) ?? false);
  };

  if (accepts.some((a) => isA(ext, a))) return true;
  if (graph.converters?.some((c) => isA(ext, c.source) && accepts.some((a) => isA(c.target, a)))) {
    return true;
  }

  // Missing converter list or an unrecognized accepted format prevents proving incompatibility.
  if (!graph.converters || !accepts.every(known)) return undefined;

  // Galaxy matches compressed subtypes by their uncompressed parent, which the class tree omits.
  const isCompressed = (e: string) =>
    graph.classToClasses[graph.extToClass[e]]?.includes(COMPRESSED_ARCHIVE_CLASS) === true;
  if (isCompressed(ext) && accepts.some(isCompressed)) return undefined;

  return false;
}

function isKnownCollectionType(collectionType: string): boolean {
  const parts = collectionType.split(":");
  return parts.length > 0 && parts.every((p) => KNOWN_COLLECTION_RANKS.has(p));
}

function isCollectionTypeCompatible(supplied: string, requiredTypes: readonly string[]): boolean {
  return requiredTypes.some((req) => supplied === req || supplied.endsWith(`:${req}`));
}

function isConcreteDbkey(dbkey: string | null | undefined): boolean {
  if (typeof dbkey !== "string") return false;
  const trimmed = dbkey.trim();
  return trimmed !== "" && trimmed !== "?" && trimmed.toLowerCase() !== "unspecified";
}

export function coveredByUnknownParamType(schema: ProjectedToolSchema, key: string): boolean {
  if (schema.unknownParamTypes.length === 0) return false;
  const unknownSet = new Set(schema.unknownParamTypes);
  for (const p of schema.params) {
    if (!unknownSet.has(p.type)) continue;
    if (key === p.key || key.startsWith(`${p.key}|`) || key.startsWith(`${p.key}_`)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether normalized inputs have a static shape, unknown-key, or inactive-branch error that
 * can be diagnosed without fetching dataset/datatype/tool_data metadata.
 */
export function hasStaticKeyOrShapeError(
  schema: ProjectedToolSchema,
  normalized: NormalizedInputsResult,
): boolean {
  if (normalized.conflicts.length > 0) return true;
  return Object.keys(normalized.flat).some((key) => {
    if (isStandardStructuralKey(key)) return false;
    const m = matchesSchemaKey(schema, key, normalized.flat);
    if (!m.matched) return !coveredByUnknownParamType(schema, key);
    return m.inactiveBranchHint !== undefined;
  });
}

/**
 * Pure fidelity-critical preflight validator for `run_tool`.
 */
export function preflightToolRun(args: {
  schema: ProjectedToolSchema;
  inputs: Record<string, unknown>;
  datasets: ReadonlyMap<DatasetRefKey, InputDatasetFact>;
  datatypes?: DatatypeGraph | null;
  dataTables?: ReadonlyMap<string, DataTableLookupResult>;
  skippedChecks?: PreflightSkippedCheck[];
}): PreflightResult {
  const { schema, inputs, datasets, datatypes, dataTables } = args;
  const errors: PreflightIssue[] = [];
  const warnings: PreflightIssue[] = [];
  const checksSkipped: PreflightSkippedCheck[] = [...(args.skippedChecks ?? [])];
  const skippedDedup = new Set<string>(
    checksSkipped.map((s) => `${s.check}\0${s.key ?? ""}\0${s.reason}`),
  );

  const addSkipped = (item: PreflightSkippedCheck): void => {
    const k = `${item.check}\0${item.key ?? ""}\0${item.reason}`;
    if (skippedDedup.has(k)) return;
    skippedDedup.add(k);
    checksSkipped.push(item);
  };

  const normalized = normalizeToolInputs(inputs, schema);
  for (const conflict of normalized.conflicts) {
    errors.push({
      code: "conflicting_input_shape",
      severity: "error",
      key: conflict.key,
      message: conflict.reason,
    });
  }

  const flat = normalized.flat;
  const invalidKeys: string[] = [];
  const matchedParamsByKey = new Map<string, ProjectedParam[]>();

  // 1. Validate keys and conditional branch activity.
  for (const key of Object.keys(flat)) {
    if (isStandardStructuralKey(key)) continue;
    const match = matchesSchemaKey(schema, key, flat);
    if (!match.matched) {
      if (coveredByUnknownParamType(schema, key)) {
        addSkipped({
          check: "schema",
          key,
          reason: `Key "${key}" falls under an unrecognized Galaxy parameter type`,
        });
        continue;
      }
      invalidKeys.push(key);
      errors.push({
        code: "unknown_key",
        severity: "error",
        key,
        message: `Tool "${schema.toolId}" has no input parameter at "${key}"`,
      });
      continue;
    }

    if (match.inactiveBranchHint !== undefined) {
      invalidKeys.push(key);
      errors.push({
        code: "inactive_branch_key",
        severity: "error",
        key,
        message: match.inactiveBranchHint,
      });
      continue;
    }

    matchedParamsByKey.set(key, match.params);
  }

  // 2. Validate dataset/collection references on matched keys.
  const refs = extractDatasetRefs(flat);
  const concreteDbkeys = new Set<string>();
  let hasUnsetDbkey = false;

  for (const ref of refs) {
    const activeParams = matchedParamsByKey.get(ref.key);
    if (!activeParams || activeParams.length === 0) continue;

    const refKey = datasetRefKey(ref.src, ref.id);
    const fact = datasets.get(refKey);
    const allCollectionParams = activeParams.every((p) => p.type === "data_collection");

    // Collection shape check when passing hda/ldda to data_collection does not even need metadata.
    if (allCollectionParams && (ref.src === "hda" || ref.src === "ldda")) {
      errors.push({
        code: "collection_shape_mismatch",
        severity: "error",
        key: ref.key,
        message: `Parameter "${ref.key}" expects a dataset collection (hdca), got ${ref.src}:${ref.id}`,
      });
    }

    if (!fact) {
      // Avoid duplicating if the fetcher already recorded a skip for this key (e.g. >16 cap).
      const alreadySkippedForKey = checksSkipped.some(
        (s) => s.check === "dataset_metadata" && s.key === ref.key,
      );
      if (!alreadySkippedForKey) {
        addSkipped({
          check: "dataset_metadata",
          key: ref.key,
          reason: `Metadata not available for ${refKey}`,
        });
      }
      continue;
    }

    // Track dbkey for non-blocking warnings.
    if (ref.src === "hda" || ref.src === "ldda") {
      const dbkey = fact.dbkey;
      if (typeof dbkey === "string" && isConcreteDbkey(dbkey)) {
        concreteDbkeys.add(dbkey.trim());
      } else if (dbkey === "?" || dbkey === "" || dbkey === null) {
        hasUnsetDbkey = true;
      }
    }

    // State & deleted/purged checks.
    if (fact.deleted === true || fact.purged === true) {
      errors.push({
        code: "dataset_state",
        severity: "error",
        key: ref.key,
        message: `Input ${refKey} is ${fact.purged ? "purged" : "deleted"} and cannot be used`,
      });
    } else if (ref.src === "hda" || ref.src === "ldda") {
      if (fact.state && TERMINAL_ERROR_STATES.has(fact.state)) {
        errors.push({
          code: "dataset_state",
          severity: "error",
          key: ref.key,
          message: `Input ${refKey} is in failed state "${fact.state}"`,
        });
      } else if (fact.state && NON_OK_WARN_STATES.has(fact.state)) {
        warnings.push({
          code: "dataset_state",
          severity: "warning",
          key: ref.key,
          message: `Input ${refKey} is currently "${fact.state}" (not yet ok)`,
        });
      }

      if (fact.state === "ok" && fact.fileSize === 0) {
        warnings.push({
          code: "dataset_empty",
          severity: "warning",
          key: ref.key,
          message: `Input ${refKey} is 0 bytes (empty)`,
        });
      }
    } else if (ref.src === "hdca") {
      if (fact.elementCount === 0) {
        warnings.push({
          code: "dataset_empty",
          severity: "warning",
          key: ref.key,
          message: `Input collection ${refKey} has 0 elements`,
        });
      }
      if ((fact.elementErrorCount ?? 0) > 0) {
        warnings.push({
          code: "dataset_state",
          severity: "warning",
          key: ref.key,
          message: `Input collection ${refKey} contains ${fact.elementErrorCount} errored element(s)`,
        });
      }
    }

    // Collection type shape check for data_collection params receiving hdca.
    if (allCollectionParams && ref.src === "hdca") {
      const requiredTypes = activeParams.flatMap((p) => p.collectionTypes ?? []);
      const allDeclareTypes = activeParams.every(
        (p) => p.collectionTypes && p.collectionTypes.length > 0,
      );
      if (allDeclareTypes && requiredTypes.length > 0) {
        if (!fact.collectionType) {
          addSkipped({
            check: "collection_shape",
            key: ref.key,
            reason: `Collection type unknown for ${refKey}`,
          });
        } else if (!isCollectionTypeCompatible(fact.collectionType, requiredTypes)) {
          if (isKnownCollectionType(fact.collectionType)) {
            errors.push({
              code: "collection_shape_mismatch",
              severity: "error",
              key: ref.key,
              message: `Collection ${refKey} has type "${fact.collectionType}", but "${ref.key}" requires [${requiredTypes.join(", ")}]`,
            });
          } else {
            addSkipped({
              check: "collection_shape",
              key: ref.key,
              reason: `Unrecognized collection_type "${fact.collectionType}" for ${refKey}`,
            });
          }
        }
      }
    }

    // Datatype compatibility check.
    const allHaveAccepts = activeParams.every((p) => p.accepts && p.accepts.length > 0);
    const unionAccepts = allHaveAccepts
      ? [...new Set(activeParams.flatMap((p) => p.accepts ?? []))]
      : [];
    if (unionAccepts.length > 0 && !unionAccepts.includes("data")) {
      const extsToCheck =
        ref.src === "hdca"
          ? (fact.elementDatatypes ?? []).filter((e) => typeof e === "string" && e.length > 0)
          : fact.ext
            ? [fact.ext]
            : [];
      if (extsToCheck.length > 0) {
        if (!datatypes) {
          addSkipped({
            check: "datatypes",
            key: ref.key,
            reason: "Galaxy datatype graph unavailable",
          });
        } else {
          for (const ext of extsToCheck) {
            const compat = checkDatatypeCompatibility(ext, unionAccepts, datatypes);
            if (compat === false) {
              errors.push({
                code: "datatype_mismatch",
                severity: "error",
                key: ref.key,
                message: `Input ${refKey} has datatype "${ext}", but "${ref.key}" accepts [${unionAccepts.join(", ")}]`,
              });
              break;
            } else if (compat === undefined) {
              addSkipped({
                check: "datatypes",
                key: ref.key,
                reason: `Cannot confirm datatype "${ext}" against [${unionAccepts.join(", ")}]`,
              });
            }
          }
        }
      }
    }
  }

  // 3. Validate reference index / tool_data parameters and dbkeyFilter warnings.
  const dbkeyFilterKeys: string[] = [];
  for (const [key, activeParams] of matchedParamsByKey.entries()) {
    for (const p of activeParams) {
      if (p.dbkeyFilter) dbkeyFilterKeys.push(key);
    }
    const tables = [
      ...new Set(activeParams.map((p) => p.dataTable).filter((t): t is string => !!t)),
    ];
    if (tables.length !== 1) continue;
    const tableName = tables[0];
    const rawVal = flat[key];
    const stringVals: string[] = [];
    if (typeof rawVal === "string" && rawVal.trim() !== "") {
      stringVals.push(rawVal);
    } else if (Array.isArray(rawVal)) {
      for (const item of rawVal) {
        if (typeof item === "string" && item.trim() !== "") stringVals.push(item);
      }
    }
    if (stringVals.length === 0) continue;

    const lookup = dataTables?.get(tableName);
    if (!lookup) {
      addSkipped({
        check: "tool_data",
        key,
        reason: `Data table "${tableName}" not fetched`,
      });
      continue;
    }
    if (lookup.status === "unavailable") {
      addSkipped({
        check: "tool_data",
        key,
        reason: `Data table "${tableName}" unavailable (${lookup.reason})`,
      });
      continue;
    }
    if (lookup.values.size === 0 && !lookup.authoritativeEmpty) {
      addSkipped({
        check: "tool_data",
        key,
        reason: `Data table "${tableName}" returned empty without confirmation`,
      });
      continue;
    }
    for (const val of stringVals) {
      if (!lookup.values.has(val)) {
        errors.push({
          code: "reference_index_missing",
          severity: "error",
          key,
          message:
            lookup.values.size === 0
              ? `Reference value ${JSON.stringify(val)} for "${key}" is not installed (data table "${tableName}" is empty on this server)`
              : `Reference value ${JSON.stringify(val)} for "${key}" was not found in data table "${tableName}"`,
        });
      }
    }
  }

  // 4. Non-blocking dbkey warnings.
  if (concreteDbkeys.size > 1) {
    warnings.push({
      code: "dbkey_conflict",
      severity: "warning",
      key: "dbkey",
      message: `Input datasets carry different reference genomes (dbkeys: ${[...concreteDbkeys].sort().join(", ")})`,
    });
  }
  if (hasUnsetDbkey && dbkeyFilterKeys.length > 0) {
    warnings.push({
      code: "dbkey_unset_for_data_table",
      severity: "warning",
      key: dbkeyFilterKeys[0],
      message: `Input dataset has unset dbkey ("?") while "${dbkeyFilterKeys[0]}" filters options by dbkey`,
    });
  }

  const targetedSlice =
    invalidKeys.length > 0 ? sliceSchemaForKeys(schema, invalidKeys, flat) : undefined;

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    checksSkipped,
    ...(targetedSlice !== undefined ? { targetedSlice } : {}),
  };
}

/** Format a blocking preflight refusal message for the model. */
export function formatPreflightRefusal(
  toolId: string,
  result: PreflightResult,
  opts?: { outputId?: string },
): string {
  const unknownKeyErrors = result.errors.filter((e) => e.code === "unknown_key");
  const otherErrors = result.errors.filter((e) => e.code !== "unknown_key");
  const parts: string[] = [];

  if (unknownKeyErrors.length > 0) {
    const badList = unknownKeyErrors.map((e) => JSON.stringify(e.key)).join(", ");
    const plural = unknownKeyErrors.length > 1;
    let headline =
      `Refused: ${toolId} has no input at ${badList}, so Galaxy would drop ` +
      `${plural ? "them" : "it"} and run the tool without saying so.`;
    if (result.targetedSlice) {
      const suggestionText = result.targetedSlice.suggestions
        .filter((s) => unknownKeyErrors.some((e) => e.key === s.provided) && s.nearest.length > 0)
        .map(
          (s) =>
            `${JSON.stringify(s.provided)} -> ${s.nearest.map((n) => JSON.stringify(n)).join(", ")}`,
        )
        .join("; ");
      if (suggestionText) headline += ` Nearest valid keys: ${suggestionText}.`;
      const activeKeys = [
        ...new Set(result.targetedSlice.activeBranchParams.map((p) => p.key)),
      ].slice(0, 12);
      if (activeKeys.length > 0) {
        headline += ` Active keys include: ${activeKeys.map((k) => JSON.stringify(k)).join(", ")}.`;
      }
    }
    headline +=
      " A repeat takes one key prefix per instance (`name_0|`, `name_1|`), and a conditional or section member is `name|member`.";
    parts.push(headline);
  }

  if (otherErrors.length > 0) {
    const prefix =
      parts.length === 0 ? `Refused: ${toolId} preflight failed:` : "Additional issues:";
    const detail = otherErrors.map((e) => `[${e.code}] ${e.message}`).join("; ");
    parts.push(`${prefix} ${detail}.`);
  }

  if (result.targetedSlice && result.targetedSlice.relevantConditionals.length > 0) {
    const conds = result.targetedSlice.relevantConditionals
      .slice(0, 4)
      .map(
        (c) => `${c.discriminatorKey} (${c.cases.map((k) => JSON.stringify(k.value)).join(" | ")})`,
      )
      .join("; ");
    parts.push(`Relevant conditionals: ${conds}.`);
  }

  if (opts?.outputId) {
    parts.push(
      `Inspect the full schema with galaxy_read_output({ outputId: ${JSON.stringify(opts.outputId)}, pointer: "/inputs" }).`,
    );
  }

  return parts.join(" ");
}

/**
 * Compact single-paragraph summary of non-blocking warnings and skipped checks for passing runs.
 */
export function formatPreflightAdvisories(result: PreflightResult): string | undefined {
  if (result.warnings.length === 0 && result.checksSkipped.length === 0) return undefined;
  const segments: string[] = [];
  if (result.warnings.length > 0) {
    const list = result.warnings.map((w) => `[${w.code}] ${w.message}`).join("; ");
    segments.push(`Preflight warnings: ${list}.`);
  }
  if (result.checksSkipped.length > 0) {
    const list = result.checksSkipped
      .map((s) => `${s.check}${s.key ? `(${s.key})` : ""}: ${s.reason}`)
      .join("; ");
    segments.push(`Preflight checks skipped: ${list}.`);
  }
  return segments.join(" ");
}
