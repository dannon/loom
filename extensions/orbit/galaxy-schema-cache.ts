/**
 * Thin Galaxy metadata & tool schema cache for preflight and tool-detail compaction.
 *
 * Browser-safe: zero Node builtins and zero Node-only globals. Every cache write is fenced
 * against mid-flight server/credential switches so responses from a previous server or account
 * can never pollute the active cache.
 */

import { GalaxyApiError, galaxyGet, getGalaxyConfig, type GalaxyConfig } from "./galaxy-api";
import {
  datasetRefKey,
  type DataTableLookupResult,
  type DatasetRefKey,
  type DatatypeGraph,
  type ExtractedDatasetRef,
  type InputDatasetFact,
  type PreflightSkippedCheck,
} from "./galaxy-preflight";
import {
  ToolSchemaCache,
  projectToolSchema,
  type ToolSchemaCacheEntry,
} from "./galaxy-schema-projector";

type Row = Record<string, unknown>;

const DATATYPE_TTL_MS = 10 * 60_000;
const DATA_TABLE_TTL_MS = 2 * 60_000;
const MAX_DATASET_FETCHES = 16;
const DATASET_FETCH_CONCURRENCY = 4;

export const sharedToolSchemaCache = new ToolSchemaCache();

const datatypeCache = new Map<string, { graph: DatatypeGraph; cachedAtMs: number }>();
const dataTableCache = new Map<string, { result: DataTableLookupResult; cachedAtMs: number }>();

let activeCreds: { url: string; apiKey: string } | null = null;
let cacheEpoch = 0;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rethrowIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason;
}

function clearAllCaches(): void {
  sharedToolSchemaCache.clear();
  datatypeCache.clear();
  dataTableCache.clear();
  cacheEpoch++;
}

/** Invalidate all caches if the configured Galaxy server or API key changed. */
function syncCredentials(config: GalaxyConfig): number {
  if (
    activeCreds !== null &&
    (activeCreds.url !== config.url || activeCreds.apiKey !== config.apiKey)
  ) {
    clearAllCaches();
  }
  activeCreds = { url: config.url, apiKey: config.apiKey };
  return cacheEpoch;
}

function credsStillMatch(config: GalaxyConfig, epoch: number): boolean {
  if (epoch !== cacheEpoch) return false;
  const current = getGalaxyConfig();
  return current !== null && current.url === config.url && current.apiKey === config.apiKey;
}

/** Forget all cached tool schemas, datatype graphs, and tool_data tables (e.g. on session_start). */
export function resetGalaxySchemaCaches(): void {
  clearAllCaches();
  activeCreds = null;
}

/** Capture the current credential epoch before an external async operation (like get_tool_details). */
export function captureSchemaCacheFence(): { config: GalaxyConfig; epoch: number } | null {
  const config = getGalaxyConfig();
  if (!config) return null;
  const epoch = syncCredentials(config);
  return { config, epoch };
}

function buildValidatedToolEntry(
  serverUrl: string,
  toolId: string,
  requestedVersion: string | undefined,
  raw: unknown,
): { entry: ToolSchemaCacheEntry | null; skippedReason?: string } {
  if (!isRow(raw) || !Array.isArray(raw.inputs) || raw.inputs.length === 0) {
    return { entry: null, skippedReason: "Tool schema has no declared inputs" };
  }
  const id = String(raw.id ?? "");
  if (!(id === toolId || id.startsWith(`${toolId}/`))) {
    return {
      entry: null,
      skippedReason: `Galaxy answered with schema for "${id}" instead of "${toolId}"`,
    };
  }
  if (requestedVersion && raw.version !== requestedVersion) {
    return {
      entry: null,
      skippedReason: `Galaxy served version ${String(raw.version ?? "unknown")} instead of ${requestedVersion}`,
    };
  }
  const projected = projectToolSchema(raw);
  const resolvedVersion =
    typeof raw.version === "string" && raw.version ? raw.version : (requestedVersion ?? "");
  const entry: ToolSchemaCacheEntry = {
    serverUrl,
    toolId,
    ...(requestedVersion ? { requestedVersion } : {}),
    resolvedVersion,
    raw,
    projected,
    cachedAtMs: Date.now(),
    isLatestAlias: !requestedVersion,
    hasDynamicOptions: projected.hasDynamicOptions,
  };
  return { entry };
}

/** Cache a raw `io_details=true` response returned by `get_tool_details`, fenced on credentials. */
export function cacheRawToolSchema(
  toolId: string,
  toolVersion: string | undefined,
  raw: Record<string, unknown>,
  fence: { config: GalaxyConfig; epoch: number } | null,
): ToolSchemaCacheEntry | null {
  if (!fence || !credsStillMatch(fence.config, fence.epoch)) return null;
  const pinned = typeof toolVersion === "string" && toolVersion ? toolVersion : undefined;
  const { entry } = buildValidatedToolEntry(fence.config.url, toolId, pinned, raw);
  if (!entry) return null;
  sharedToolSchemaCache.set(entry);
  return entry;
}

export async function fetchCachedToolSchema(
  toolId: string,
  toolVersion: string | undefined,
  opts?: { signal?: AbortSignal; bypassCache?: boolean },
): Promise<{ entry: ToolSchemaCacheEntry | null; fromCache: boolean; skippedReason?: string }> {
  rethrowIfAborted(opts?.signal);
  const config = getGalaxyConfig();
  if (!config) {
    return { entry: null, fromCache: false, skippedReason: "Galaxy credentials not configured" };
  }
  const epoch = syncCredentials(config);
  const pinned = typeof toolVersion === "string" && toolVersion ? toolVersion : undefined;

  if (!opts?.bypassCache) {
    const cached = sharedToolSchemaCache.get(config.url, toolId, pinned);
    if (cached && (!pinned || cached.resolvedVersion === pinned)) {
      return { entry: cached, fromCache: true };
    }
  } else {
    sharedToolSchemaCache.invalidate(config.url, toolId, pinned);
  }

  let raw: unknown;
  try {
    raw = await galaxyGet(
      `/tools/${encodeURIComponent(toolId)}?io_details=true${pinned ? `&tool_version=${encodeURIComponent(pinned)}` : ""}`,
      opts?.signal,
    );
  } catch (err) {
    rethrowIfAborted(opts?.signal);
    return {
      entry: null,
      fromCache: false,
      skippedReason: err instanceof Error ? err.message : String(err),
    };
  }

  const { entry, skippedReason } = buildValidatedToolEntry(config.url, toolId, pinned, raw);
  if (!entry) {
    return { entry: null, fromCache: false, skippedReason };
  }
  if (credsStillMatch(config, epoch)) {
    sharedToolSchemaCache.set(entry);
  }
  return { entry, fromCache: false };
}

function parseDatatypeMapping(raw: unknown): {
  extToClass: Record<string, string>;
  classToClasses: Record<string, string[]>;
} | null {
  if (!isRow(raw)) return null;
  const inner = isRow(raw.datatypes_mapping) ? raw.datatypes_mapping : raw;
  const extMap = isRow(inner.ext_to_class_name) ? inner.ext_to_class_name : null;
  const classMap = isRow(inner.class_to_classes) ? inner.class_to_classes : null;
  if (!extMap || !classMap) return null;

  const extToClass: Record<string, string> = {};
  for (const [ext, cls] of Object.entries(extMap)) {
    if (typeof cls === "string" && cls) extToClass[ext] = cls;
  }
  if (Object.keys(extToClass).length === 0) return null;

  const classToClasses: Record<string, string[]> = {};
  for (const [cls, ancestors] of Object.entries(classMap)) {
    if (Array.isArray(ancestors)) {
      classToClasses[cls] = ancestors.filter((a): a is string => typeof a === "string");
    } else if (isRow(ancestors)) {
      classToClasses[cls] = Object.entries(ancestors)
        .filter(([, present]) => present === true)
        .map(([name]) => name);
    }
  }
  return { extToClass, classToClasses };
}

function parseConverters(raw: unknown): Array<{ source: string; target: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ source: string; target: string }> = [];
  for (const item of raw) {
    if (!isRow(item)) continue;
    if (typeof item.source === "string" && typeof item.target === "string") {
      out.push({ source: item.source, target: item.target });
    }
  }
  return out;
}

export async function fetchCachedDatatypeGraph(opts?: {
  signal?: AbortSignal;
  bypassCache?: boolean;
}): Promise<{ graph: DatatypeGraph | null; fromCache: boolean }> {
  rethrowIfAborted(opts?.signal);
  const config = getGalaxyConfig();
  if (!config) return { graph: null, fromCache: false };
  const epoch = syncCredentials(config);

  if (!opts?.bypassCache) {
    const cached = datatypeCache.get(config.url);
    if (cached && Date.now() - cached.cachedAtMs < DATATYPE_TTL_MS) {
      return { graph: cached.graph, fromCache: true };
    }
  } else {
    datatypeCache.delete(config.url);
  }

  let mappingRaw: unknown;
  try {
    mappingRaw = await galaxyGet("/datatypes/types_and_mapping?upload_only=false", opts?.signal);
  } catch {
    rethrowIfAborted(opts?.signal);
    return { graph: null, fromCache: false };
  }

  const parsed = parseDatatypeMapping(mappingRaw);
  if (!parsed) return { graph: null, fromCache: false };

  let converters: Array<{ source: string; target: string }> | undefined;
  try {
    const convRaw = await galaxyGet("/datatypes/converters", opts?.signal);
    converters = parseConverters(convRaw);
  } catch {
    rethrowIfAborted(opts?.signal);
    // Converters unavailable: leave undefined so checkDatatypeCompatibility fails open.
  }

  const graph: DatatypeGraph = {
    extToClass: parsed.extToClass,
    classToClasses: parsed.classToClasses,
    ...(converters !== undefined ? { converters } : {}),
  };

  if (converters !== undefined && credsStillMatch(config, epoch)) {
    datatypeCache.set(config.url, { graph, cachedAtMs: Date.now() });
  }
  return { graph, fromCache: false };
}

export async function fetchCachedDataTable(
  tableName: string,
  opts?: { signal?: AbortSignal; bypassCache?: boolean; valueColumn?: string },
): Promise<{ result: DataTableLookupResult; fromCache: boolean }> {
  rethrowIfAborted(opts?.signal);
  const config = getGalaxyConfig();
  if (!config) {
    return {
      result: { status: "unavailable", reason: "Galaxy credentials not configured" },
      fromCache: false,
    };
  }
  const epoch = syncCredentials(config);
  const colKey = opts?.valueColumn ?? "value";
  const cacheKey = `${config.url}\0${tableName}\0${colKey}`;

  if (!opts?.bypassCache) {
    const cached = dataTableCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAtMs < DATA_TABLE_TTL_MS) {
      return { result: cached.result, fromCache: true };
    }
  } else {
    dataTableCache.delete(cacheKey);
  }

  let raw: unknown;
  try {
    raw = await galaxyGet(`/tool_data/${encodeURIComponent(tableName)}`, opts?.signal);
  } catch (err) {
    rethrowIfAborted(opts?.signal);
    const reason =
      err instanceof GalaxyApiError
        ? `HTTP ${err.status}`
        : err instanceof Error
          ? err.message
          : String(err);
    return { result: { status: "unavailable", reason }, fromCache: false };
  }

  if (!isRow(raw) || !Array.isArray(raw.fields)) {
    return {
      result: { status: "unavailable", reason: "Unexpected tool_data response shape" },
      fromCache: false,
    };
  }

  let valueIdx: number;
  if (raw.columns === undefined || raw.columns === null) {
    valueIdx = 0;
  } else if (Array.isArray(raw.columns)) {
    const columns = raw.columns.filter((c): c is string => typeof c === "string");
    if (opts?.valueColumn && columns.includes(opts.valueColumn)) {
      valueIdx = columns.indexOf(opts.valueColumn);
    } else if (columns.includes("value")) {
      valueIdx = columns.indexOf("value");
    } else if (columns.length === 1) {
      valueIdx = 0;
    } else {
      return {
        result: { status: "unavailable", reason: "ambiguous_value_column" },
        fromCache: false,
      };
    }
  } else {
    return {
      result: { status: "unavailable", reason: "ambiguous_value_column" },
      fromCache: false,
    };
  }

  const values = new Set<string>();
  for (const row of raw.fields) {
    if (Array.isArray(row) && typeof row[valueIdx] === "string" && row[valueIdx] !== "") {
      values.add(row[valueIdx]);
    }
  }

  const result: DataTableLookupResult =
    raw.fields.length === 0
      ? { status: "available", values, authoritativeEmpty: true }
      : { status: "available", values };

  if (credsStillMatch(config, epoch)) {
    dataTableCache.set(cacheKey, { result, cachedAtMs: Date.now() });
  }
  return { result, fromCache: false };
}

function parseDatasetFact(src: "hda" | "ldda", id: string, raw: unknown): InputDatasetFact | null {
  if (!isRow(raw)) return null;
  const extRaw = raw.extension ?? raw.file_ext;
  const dbkeyRaw = raw.genome_build ?? raw.metadata_dbkey ?? raw.dbkey;
  return {
    id,
    src,
    ...(typeof raw.state === "string" ? { state: raw.state } : {}),
    ...(typeof raw.deleted === "boolean" ? { deleted: raw.deleted } : {}),
    ...(typeof raw.purged === "boolean" ? { purged: raw.purged } : {}),
    fileSize: typeof raw.file_size === "number" ? raw.file_size : null,
    ...(typeof extRaw === "string" && extRaw ? { ext: extRaw } : {}),
    dbkey: typeof dbkeyRaw === "string" ? dbkeyRaw : null,
  };
}

function parseCollectionFact(id: string, raw: unknown): InputDatasetFact | null {
  if (!isRow(raw)) return null;
  const elemStates = isRow(raw.elements_states) ? raw.elements_states : null;
  const jobSummary = isRow(raw.job_state_summary) ? raw.job_state_summary : null;
  let elementErrorCount: number | undefined;
  if (elemStates) {
    const err = typeof elemStates.error === "number" ? elemStates.error : 0;
    const failedMeta =
      typeof elemStates.failed_metadata === "number" ? elemStates.failed_metadata : 0;
    elementErrorCount = err + failedMeta;
  } else if (jobSummary && typeof jobSummary.error === "number") {
    elementErrorCount = jobSummary.error;
  }

  const elementDatatypes = Array.isArray(raw.elements_datatypes)
    ? raw.elements_datatypes.filter((e): e is string => typeof e === "string" && e.length > 0)
    : undefined;

  return {
    id,
    src: "hdca",
    ...(typeof raw.deleted === "boolean" ? { deleted: raw.deleted } : {}),
    ...(typeof raw.purged === "boolean" ? { purged: raw.purged } : {}),
    collectionType: typeof raw.collection_type === "string" ? raw.collection_type : null,
    elementCount:
      typeof raw.element_count === "number"
        ? raw.element_count
        : Array.isArray(raw.elements)
          ? raw.elements.length
          : null,
    ...(elementDatatypes ? { elementDatatypes } : {}),
    ...(elementErrorCount !== undefined ? { elementErrorCount } : {}),
  };
}

/**
 * Fetch metadata for referenced inputs with bounded concurrency (<= 4) and a 16 unique-ref cap,
 * emitting explicit `checksSkipped` entries for any refs beyond the cap or that fail to load.
 */
export async function fetchInputDatasetFacts(
  refs: ExtractedDatasetRef[],
  signal?: AbortSignal,
): Promise<{ datasets: Map<DatasetRefKey, InputDatasetFact>; skipped: PreflightSkippedCheck[] }> {
  rethrowIfAborted(signal);
  const datasets = new Map<DatasetRefKey, InputDatasetFact>();
  const skipped: PreflightSkippedCheck[] = [];

  // Deduplicate by (src, id), preserving first-seen order and parameter key.
  const uniqueRefs: Array<{ refKey: DatasetRefKey; ref: ExtractedDatasetRef }> = [];
  const seen = new Set<DatasetRefKey>();
  for (const ref of refs) {
    const refKey = datasetRefKey(ref.src, ref.id);
    if (seen.has(refKey)) continue;
    seen.add(refKey);
    uniqueRefs.push({ refKey, ref });
  }

  const toFetch = uniqueRefs.slice(0, MAX_DATASET_FETCHES);
  const capped = uniqueRefs.slice(MAX_DATASET_FETCHES);
  for (const { refKey, ref } of capped) {
    skipped.push({
      check: "dataset_metadata",
      key: ref.key,
      reason: `Skipped ${refKey}: exceeded ${MAX_DATASET_FETCHES}-dataset preflight fetch cap`,
    });
  }

  const initialConfig = getGalaxyConfig();
  const credsChanged = (): boolean => {
    if (!initialConfig) return false;
    const cur = getGalaxyConfig();
    return cur === null || cur.url !== initialConfig.url || cur.apiKey !== initialConfig.apiKey;
  };

  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < toFetch.length) {
      rethrowIfAborted(signal);
      if (credsChanged()) {
        const remaining = toFetch[cursor++];
        skipped.push({
          check: "dataset_metadata",
          key: remaining.ref.key,
          reason: "Galaxy server or credentials changed during dataset metadata fetch",
        });
        continue;
      }
      const { refKey, ref } = toFetch[cursor++];
      try {
        if (ref.src === "hdca") {
          const raw = await galaxyGet(
            `/dataset_collections/${encodeURIComponent(ref.id)}?instance_type=history`,
            signal,
          );
          if (credsChanged()) {
            skipped.push({
              check: "dataset_metadata",
              key: ref.key,
              reason: "Galaxy server or credentials changed during dataset metadata fetch",
            });
            continue;
          }
          const fact = parseCollectionFact(ref.id, raw);
          if (fact) datasets.set(refKey, fact);
        } else {
          const suffix = ref.src === "ldda" ? "?hda_ldda=ldda" : "";
          const raw = await galaxyGet(`/datasets/${encodeURIComponent(ref.id)}${suffix}`, signal);
          if (credsChanged()) {
            skipped.push({
              check: "dataset_metadata",
              key: ref.key,
              reason: "Galaxy server or credentials changed during dataset metadata fetch",
            });
            continue;
          }
          const fact = parseDatasetFact(ref.src, ref.id, raw);
          if (fact) datasets.set(refKey, fact);
        }
      } catch (err) {
        rethrowIfAborted(signal);
        const reason =
          err instanceof GalaxyApiError
            ? `HTTP ${err.status}`
            : err instanceof Error
              ? err.message
              : String(err);
        skipped.push({
          check: "dataset_metadata",
          key: ref.key,
          reason: `Could not fetch metadata for ${refKey} (${reason})`,
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(DATASET_FETCH_CONCURRENCY, toFetch.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  rethrowIfAborted(signal);
  return { datasets, skipped };
}
