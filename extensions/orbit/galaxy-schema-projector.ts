/**
 * Pure, zero-dependency Galaxy tool schema projector, input normalizer, targeted branch slicer,
 * compact formatter, and version-keyed LRU cache.
 *
 * Browser-safe by construction: no third-party imports, no Node builtins, no Node-only globals.
 */

export interface ProjectedParam {
  key: string;
  name: string;
  type: string;
  label?: string;
  required: boolean;
  optional: boolean;
  defaultValue?: unknown;
  accepts?: string[];
  collectionTypes?: string[];
  multiple?: boolean;
  isDynamic?: boolean;
  dataTable?: string;
  dbkeyFilter?: boolean;
  choices?: Array<{ value: string; label?: string }>;
  choicesTruncated?: boolean;
  totalChoices?: number;
  pointer: string;
  branchCondition?: Array<{ key: string; value: string }>;
  repeatPrefixes?: string[];
}

export interface ProjectedConditional {
  key: string;
  discriminatorKey: string;
  discriminatorType: string;
  defaultValue?: unknown;
  trueValue?: string;
  falseValue?: string;
  branchCondition?: Array<{ key: string; value: string }>;
  cases: Array<{ value: string; paramKeys: string[]; pointer: string }>;
  pointer: string;
}

export interface ProjectedRepeat {
  key: string;
  prefixPattern: string;
  childKeys: string[];
  nested: boolean;
  pointer: string;
}

export interface ProjectedToolSchema {
  toolId: string;
  toolVersion: string;
  name?: string;
  params: ProjectedParam[];
  conditionals: ProjectedConditional[];
  repeats: ProjectedRepeat[];
  allLegacyKeys: string[];
  unknownParamTypes: string[];
  hasDynamicOptions: boolean;
  truncatedChoicesPointers: Array<{ key: string; pointer: string; totalChoices: number }>;
}

export interface NormalizedInputsResult {
  flat: Record<string, unknown>;
  conflicts: Array<{ key: string; reason: string }>;
}

export interface SchemaSlice {
  invalidKeys: string[];
  suggestions: Array<{ provided: string; nearest: string[]; inactiveBranchHint?: string }>;
  activeBranchParams: ProjectedParam[];
  relevantConditionals: ProjectedConditional[];
}

export interface ToolSchemaCacheEntry {
  serverUrl: string;
  toolId: string;
  requestedVersion?: string;
  resolvedVersion: string;
  raw: Record<string, unknown>;
  projected: ProjectedToolSchema;
  cachedAtMs: number;
  isLatestAlias: boolean;
  hasDynamicOptions: boolean;
}

type Row = Record<string, unknown>;

const KNOWN_PARAM_TYPES: ReadonlySet<string> = new Set([
  "data",
  "data_collection",
  "select",
  "integer",
  "float",
  "text",
  "boolean",
  "section",
  "conditional",
  "repeat",
  "upload_dataset",
  "genomebuild",
  "data_column",
  "hidden",
  "drill_down",
  "color",
  "file",
  "ftpfile",
  "baseurl",
  "group_tag",
  "directory_uri",
  "rules",
]);

const DEFAULT_MAX_CHOICES = 25;
const DEFAULT_MAX_PROJECTION_BYTES = 10_000;
const encoder = new TextEncoder();

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function extractDataTable(raw: Row): string | undefined {
  if (typeof raw.data_table === "string" && raw.data_table) return raw.data_table;
  if (typeof raw.from_data_table === "string" && raw.from_data_table) return raw.from_data_table;
  if (isRow(raw.options)) {
    if (typeof raw.options.from_data_table === "string" && raw.options.from_data_table) {
      return raw.options.from_data_table;
    }
    if (typeof raw.options.tool_data_table === "string" && raw.options.tool_data_table) {
      return raw.options.tool_data_table;
    }
  }
  if (isRow(raw.dynamic_options)) {
    if (
      typeof raw.dynamic_options.from_data_table === "string" &&
      raw.dynamic_options.from_data_table
    ) {
      return raw.dynamic_options.from_data_table;
    }
    if (
      typeof raw.dynamic_options.tool_data_table === "string" &&
      raw.dynamic_options.tool_data_table
    ) {
      return raw.dynamic_options.tool_data_table;
    }
  }
  return undefined;
}

function hasDbkeyFilterInList(filters: unknown): boolean {
  if (!Array.isArray(filters)) return false;
  for (const item of filters) {
    if (!isRow(item)) continue;
    if (item.key === "dbkey" || item.ref_attribute === "dbkey" || item.column === "dbkey") {
      return true;
    }
    if (item.type === "data_meta" && item.key === "dbkey") return true;
  }
  return false;
}

function detectDbkeyFilter(raw: Row): boolean {
  if (raw.dbkey_filter === true || raw.ref_attribute === "dbkey") return true;
  if (hasDbkeyFilterInList(raw.filters)) return true;
  if (isRow(raw.options) && hasDbkeyFilterInList(raw.options.filters)) return true;
  if (isRow(raw.dynamic_options) && hasDbkeyFilterInList(raw.dynamic_options.filters)) return true;
  return false;
}

function extractChoices(
  raw: Row,
  paramPtr: string,
): {
  choices: Array<{ value: string; label?: string }>;
  selectedDefault?: string;
  optionsPointer: string;
} | null {
  let rawOptions: unknown[] | null = null;
  let optionsPointer = `${paramPtr}/options`;
  if (Array.isArray(raw.options)) {
    rawOptions = raw.options;
  } else if (isRow(raw.options) && Array.isArray(raw.options.values)) {
    rawOptions = raw.options.values;
    optionsPointer = `${paramPtr}/options/values`;
  }
  if (!rawOptions) return null;

  const choices: Array<{ value: string; label?: string }> = [];
  let selectedDefault: string | undefined;
  for (const entry of rawOptions) {
    if (Array.isArray(entry) && entry.length >= 2) {
      // Galaxy serialize_options emits [label, value, selected].
      const label = entry[0] != null ? String(entry[0]) : undefined;
      const value = entry[1] != null ? String(entry[1]) : "";
      if (entry[2] === true && selectedDefault === undefined) selectedDefault = value;
      choices.push(label && label !== value ? { value, label } : { value });
    } else if (isRow(entry) && "value" in entry) {
      const value = entry.value != null ? String(entry.value) : "";
      const labelRaw = entry.label ?? entry.name;
      const label = labelRaw != null ? String(labelRaw) : undefined;
      if (entry.selected === true && selectedDefault === undefined) selectedDefault = value;
      choices.push(label && label !== value ? { value, label } : { value });
    } else if (typeof entry === "string" || typeof entry === "number") {
      choices.push({ value: String(entry) });
    }
  }
  return { choices, selectedDefault, optionsPointer };
}

function extractAccepts(raw: Row): string[] | undefined {
  if (Array.isArray(raw.extensions)) {
    const exts = raw.extensions.filter((e): e is string => typeof e === "string" && e.length > 0);
    return exts.length > 0 ? exts : undefined;
  }
  if (Array.isArray(raw.formats)) {
    const fmts = raw.formats.filter((e): e is string => typeof e === "string" && e.length > 0);
    return fmts.length > 0 ? fmts : undefined;
  }
  if (typeof raw.format === "string" && raw.format.trim()) {
    const fmts = raw.format
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return fmts.length > 0 ? fmts : undefined;
  }
  return undefined;
}

function extractCollectionTypes(raw: Row): string[] | undefined {
  if (Array.isArray(raw.collection_types)) {
    const types = raw.collection_types.filter(
      (e): e is string => typeof e === "string" && e.length > 0,
    );
    return types.length > 0 ? types : undefined;
  }
  if (typeof raw.collection_type === "string" && raw.collection_type.trim()) {
    const types = raw.collection_type
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return types.length > 0 ? types : undefined;
  }
  return undefined;
}

function projectLeafParam(
  raw: Row,
  key: string,
  pointer: string,
  branchCondition: Array<{ key: string; value: string }>,
  repeatPrefixes: string[],
  maxChoices: number,
  unknownParamTypes: Set<string>,
  truncatedChoicesPointers: Array<{ key: string; pointer: string; totalChoices: number }>,
): { param: ProjectedParam; isDynamic: boolean } {
  const name = String(raw.name ?? "");
  const type = String(raw.type ?? raw.model_class ?? "unknown");
  if (!KNOWN_PARAM_TYPES.has(type)) {
    unknownParamTypes.add(type);
  }
  const optional = raw.optional === true;
  const required = !optional && raw.hidden !== true;
  const label = typeof raw.label === "string" && raw.label ? raw.label : undefined;

  const dataTable = extractDataTable(raw);
  const dbkeyFilter = detectDbkeyFilter(raw);
  const isDynamic =
    raw.is_dynamic === true ||
    raw.dynamic_options != null ||
    type === "genomebuild" ||
    dataTable !== undefined ||
    (isRow(raw.options) && ("from_data_table" in raw.options || "tool_data_table" in raw.options));

  const extractedChoices = extractChoices(raw, pointer);
  let choices: Array<{ value: string; label?: string }> | undefined;
  let choicesTruncated: boolean | undefined;
  let totalChoices: number | undefined;
  if (extractedChoices && extractedChoices.choices.length > 0) {
    if (extractedChoices.choices.length > maxChoices) {
      choices = extractedChoices.choices.slice(0, maxChoices);
      choicesTruncated = true;
      totalChoices = extractedChoices.choices.length;
      truncatedChoicesPointers.push({
        key,
        pointer: extractedChoices.optionsPointer,
        totalChoices,
      });
    } else {
      choices = extractedChoices.choices;
    }
  }

  let defaultValue: unknown = raw.value === null ? undefined : raw.value;
  if (defaultValue === undefined && type === "boolean" && typeof raw.checked === "boolean") {
    defaultValue = raw.checked;
  }
  if (defaultValue === undefined && extractedChoices?.selectedDefault !== undefined) {
    defaultValue = extractedChoices.selectedDefault;
  }

  const accepts = type === "data" || type === "data_collection" ? extractAccepts(raw) : undefined;
  const collectionTypes = type === "data_collection" ? extractCollectionTypes(raw) : undefined;
  const multiple = raw.multiple === true ? true : undefined;

  const param: ProjectedParam = {
    key,
    name,
    type,
    ...(label !== undefined ? { label } : {}),
    required,
    optional,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(accepts !== undefined ? { accepts } : {}),
    ...(collectionTypes !== undefined ? { collectionTypes } : {}),
    ...(multiple !== undefined ? { multiple } : {}),
    ...(isDynamic ? { isDynamic: true } : {}),
    ...(dataTable !== undefined ? { dataTable } : {}),
    ...(dbkeyFilter ? { dbkeyFilter: true } : {}),
    ...(choices !== undefined ? { choices } : {}),
    ...(choicesTruncated ? { choicesTruncated: true, totalChoices } : {}),
    pointer,
    ...(branchCondition.length > 0 ? { branchCondition: [...branchCondition] } : {}),
    ...(repeatPrefixes.length > 0 ? { repeatPrefixes: [...repeatPrefixes] } : {}),
  };

  return { param, isDynamic };
}

/**
 * Project a raw Galaxy `GET /api/tools/{id}?io_details=true` response into a lossless-key
 * structured schema with exact RFC 6901 JSON Pointers.
 */
export function projectToolSchema(
  rawTool: unknown,
  opts?: { maxChoicesPerSelect?: number },
): ProjectedToolSchema {
  const maxChoices = opts?.maxChoicesPerSelect ?? DEFAULT_MAX_CHOICES;
  const tool = isRow(rawTool) ? rawTool : {};
  const toolId = typeof tool.id === "string" ? tool.id : "";
  const toolVersion = typeof tool.version === "string" ? tool.version : "";
  const name = typeof tool.name === "string" && tool.name ? tool.name : undefined;

  const params: ProjectedParam[] = [];
  const conditionals: ProjectedConditional[] = [];
  const repeats: ProjectedRepeat[] = [];
  const legacyKeySet = new Set<string>();
  const unknownParamTypes = new Set<string>();
  const truncatedChoicesPointers: Array<{ key: string; pointer: string; totalChoices: number }> =
    [];
  let hasDynamicOptions = false;

  function walkInputs(
    list: unknown,
    prefix: string,
    basePointer: string,
    branchCondition: Array<{ key: string; value: string }>,
    repeatPrefixes: string[],
  ): string[] {
    if (!Array.isArray(list)) return [];
    const collectedKeys: string[] = [];

    for (let idx = 0; idx < list.length; idx++) {
      const item = list[idx];
      if (!isRow(item)) continue;
      const paramName = typeof item.name === "string" ? item.name : "";
      if (!paramName) continue;
      const type = String(item.type ?? item.model_class ?? "unknown");
      const itemPointer = `${basePointer}/${idx}`;
      const key = `${prefix}${paramName}`;

      if (type === "section") {
        const children = walkInputs(
          item.inputs,
          `${key}|`,
          `${itemPointer}/inputs`,
          branchCondition,
          repeatPrefixes,
        );
        collectedKeys.push(...children);
        continue;
      }

      if (type === "repeat" || type === "upload_dataset") {
        const nested = repeatPrefixes.length > 0;
        const nextRepeatPrefixes = [...repeatPrefixes, key];
        const childKeys = walkInputs(
          item.inputs,
          `${key}_0|`,
          `${itemPointer}/inputs`,
          branchCondition,
          nextRepeatPrefixes,
        );
        const prefixPattern = buildRepeatPrefixPattern(key, repeatPrefixes);
        repeats.push({
          key,
          prefixPattern,
          childKeys: [...new Set(childKeys)],
          nested,
          pointer: itemPointer,
        });
        collectedKeys.push(...childKeys);
        continue;
      }

      if (type === "conditional") {
        const testParam = isRow(item.test_param) ? item.test_param : null;
        const discName = testParam && typeof testParam.name === "string" ? testParam.name : "";
        const discriminatorKey = `${key}|${discName}`;
        const discriminatorType =
          testParam && typeof testParam.type === "string" ? testParam.type : "select";

        let defaultValue: unknown;
        let trueValue: string | undefined;
        let falseValue: string | undefined;
        if (testParam && discName) {
          const projectedTest = projectLeafParam(
            testParam,
            discriminatorKey,
            `${itemPointer}/test_param`,
            branchCondition,
            repeatPrefixes,
            maxChoices,
            unknownParamTypes,
            truncatedChoicesPointers,
          );
          if (projectedTest.isDynamic) hasDynamicOptions = true;
          defaultValue = projectedTest.param.defaultValue;
          if (typeof testParam.truevalue === "string") trueValue = testParam.truevalue;
          if (typeof testParam.falsevalue === "string") falseValue = testParam.falsevalue;
          params.push(projectedTest.param);
          legacyKeySet.add(discriminatorKey);
          collectedKeys.push(discriminatorKey);
        }

        const cases: ProjectedConditional["cases"] = [];
        const rawCases = Array.isArray(item.cases) ? item.cases : [];
        for (let ci = 0; ci < rawCases.length; ci++) {
          const c = rawCases[ci];
          if (!isRow(c)) continue;
          const casePointer = `${itemPointer}/cases/${ci}`;
          const hasExplicitValue = c.value !== undefined && c.value !== null;
          const caseValue = hasExplicitValue ? String(c.value) : "";
          const nextBranchCondition =
            hasExplicitValue && discName
              ? [...branchCondition, { key: discriminatorKey, value: caseValue }]
              : branchCondition;
          const caseParamKeys = walkInputs(
            c.inputs,
            `${key}|`,
            `${casePointer}/inputs`,
            nextBranchCondition,
            repeatPrefixes,
          );
          cases.push({
            value: caseValue,
            paramKeys: [...new Set(caseParamKeys)],
            pointer: casePointer,
          });
          collectedKeys.push(...caseParamKeys);
        }

        conditionals.push({
          key,
          discriminatorKey,
          discriminatorType,
          ...(defaultValue !== undefined ? { defaultValue } : {}),
          ...(trueValue !== undefined ? { trueValue } : {}),
          ...(falseValue !== undefined ? { falseValue } : {}),
          ...(branchCondition.length > 0 ? { branchCondition: [...branchCondition] } : {}),
          cases,
          pointer: itemPointer,
        });
        continue;
      }

      const projectedLeaf = projectLeafParam(
        item,
        key,
        itemPointer,
        branchCondition,
        repeatPrefixes,
        maxChoices,
        unknownParamTypes,
        truncatedChoicesPointers,
      );
      if (projectedLeaf.isDynamic) hasDynamicOptions = true;
      params.push(projectedLeaf.param);
      legacyKeySet.add(key);
      collectedKeys.push(key);
    }

    return collectedKeys;
  }

  walkInputs(tool.inputs, "", "/inputs", [], []);

  return {
    toolId,
    toolVersion,
    ...(name !== undefined ? { name } : {}),
    params,
    conditionals,
    repeats,
    allLegacyKeys: [...legacyKeySet],
    unknownParamTypes: [...unknownParamTypes],
    hasDynamicOptions,
    truncatedChoicesPointers,
  };
}

function buildRepeatPrefixPattern(repeatKey: string, enclosingRepeats: string[]): string {
  const enclosingSet = new Set(enclosingRepeats);
  const segs = repeatKey.split("|");
  const built: string[] = [];
  let canonicalPrefix = "";
  for (const seg of segs) {
    const base = seg.endsWith("_0") ? seg.slice(0, -2) : null;
    const candidate = base !== null ? (canonicalPrefix ? `${canonicalPrefix}|${base}` : base) : "";
    if (base !== null && enclosingSet.has(candidate)) {
      built.push(`${base}_\\d+`);
    } else {
      built.push(seg);
    }
    canonicalPrefix = canonicalPrefix ? `${canonicalPrefix}|${seg}` : seg;
  }
  return `${built.join("|")}_\\d+|`;
}

// ── Key matching & branch activity ───────────────────────────────────────────────────────────────

function matchParamWithRepeats(
  param: ProjectedParam,
  key: string,
): {
  matched: boolean;
  capturedIndices: Array<{ repeatBase: string; index: string }>;
  normalizedPattern?: string;
} {
  if (!param.repeatPrefixes || param.repeatPrefixes.length === 0) {
    return { matched: param.key === key, capturedIndices: [] };
  }
  const repeatSet = new Set(param.repeatPrefixes);
  const segs = param.key.split("|");
  const regexParts: string[] = [];
  const patternParts: string[] = [];
  const repeatOrder: string[] = [];
  let canonicalPrefix = "";

  for (const seg of segs) {
    const base = seg.endsWith("_0") ? seg.slice(0, -2) : null;
    const candidate = base !== null ? (canonicalPrefix ? `${canonicalPrefix}|${base}` : base) : "";
    if (base !== null && repeatSet.has(candidate)) {
      regexParts.push(`${escapeRegex(base)}_(\\d+)`);
      patternParts.push(`${base}_<N>`);
      repeatOrder.push(candidate);
    } else {
      regexParts.push(escapeRegex(seg));
      patternParts.push(seg);
    }
    canonicalPrefix = canonicalPrefix ? `${canonicalPrefix}|${seg}` : seg;
  }

  const re = new RegExp(`^${regexParts.join("\\|")}$`);
  const m = key.match(re);
  if (!m) return { matched: false, capturedIndices: [] };
  const capturedIndices = repeatOrder.map((repeatBase, i) => ({
    repeatBase,
    index: m[i + 1],
  }));
  return { matched: true, capturedIndices, normalizedPattern: patternParts.join("|") };
}

function applyRepeatIndices(
  canonicalKey: string,
  capturedIndices: Array<{ repeatBase: string; index: string }>,
): string {
  if (capturedIndices.length === 0) return canonicalKey;
  const indexMap = new Map(capturedIndices.map((c) => [c.repeatBase, c.index]));
  const segs = canonicalKey.split("|");
  const out: string[] = [];
  let canonicalPrefix = "";
  for (const seg of segs) {
    const base = seg.endsWith("_0") ? seg.slice(0, -2) : null;
    const candidate = base !== null ? (canonicalPrefix ? `${canonicalPrefix}|${base}` : base) : "";
    const replacement = base !== null ? indexMap.get(candidate) : undefined;
    if (base !== null && replacement !== undefined) {
      out.push(`${base}_${replacement}`);
    } else {
      out.push(seg);
    }
    canonicalPrefix = canonicalPrefix ? `${canonicalPrefix}|${seg}` : seg;
  }
  return out.join("|");
}

function discriminatorValuesMatch(
  actual: unknown,
  expectedCaseValue: string,
  cond: ProjectedConditional | undefined,
): boolean {
  if (String(actual) === expectedCaseValue) return true;
  if (cond?.discriminatorType === "boolean") {
    const toBool = (v: unknown): boolean | undefined => {
      if (v === true) return true;
      if (v === false) return false;
      if (typeof v === "string") {
        const lower = v.toLowerCase();
        if (lower === "true" || (cond.trueValue !== undefined && v === cond.trueValue)) return true;
        if (lower === "false" || (cond.falseValue !== undefined && v === cond.falseValue)) {
          return false;
        }
      }
      return undefined;
    };
    const actualBool = toBool(actual);
    const expectedBool = toBool(expectedCaseValue);
    if (actualBool !== undefined && expectedBool !== undefined) {
      return actualBool === expectedBool;
    }
  }
  return false;
}

function branchConditionSignature(
  bc: readonly { key: string; value: string }[] | undefined,
): string {
  if (!bc || bc.length === 0) return "";
  return bc.map((b) => `${b.key}=${b.value}`).join("\0");
}

function findActiveBranchMismatch(
  schema: ProjectedToolSchema,
  param: ProjectedParam,
  key: string,
  capturedIndices: Array<{ repeatBase: string; index: string }>,
  providedFlat: Record<string, unknown>,
): string | undefined {
  if (!param.branchCondition || param.branchCondition.length === 0) return undefined;
  // Key by parent branchCondition + discriminatorKey so sibling nested conditionals sharing a
  // discriminator name under different parent cases never overwrite each other's metadata.
  const condByBranchAndDisc = new Map<string, ProjectedConditional>();
  for (const c of schema.conditionals) {
    condByBranchAndDisc.set(
      `${branchConditionSignature(c.branchCondition)}\u0001${c.discriminatorKey}`,
      c,
    );
  }

  for (let i = 0; i < param.branchCondition.length; i++) {
    const req = param.branchCondition[i];
    const parentSig = branchConditionSignature(param.branchCondition.slice(0, i));
    const cond = condByBranchAndDisc.get(`${parentSig}\u0001${req.key}`);
    const effectiveDiscKey = applyRepeatIndices(req.key, capturedIndices);
    let actual: unknown;
    let hasActual = false;

    if (Object.hasOwn(providedFlat, effectiveDiscKey)) {
      actual = providedFlat[effectiveDiscKey];
      hasActual = true;
    } else if (cond && !cond.key.includes("|")) {
      const bareName = cond.discriminatorKey.slice(cond.key.length + 1);
      if (Object.hasOwn(providedFlat, bareName)) {
        actual = providedFlat[bareName];
        hasActual = true;
      }
    }

    if (!hasActual && cond && cond.defaultValue !== undefined && cond.defaultValue !== null) {
      actual = cond.defaultValue;
      hasActual = true;
    }

    if (!hasActual) continue;
    if (!discriminatorValuesMatch(actual, req.value, cond)) {
      return `${effectiveDiscKey} is ${JSON.stringify(actual)}, so ${key} is inactive (requires ${effectiveDiscKey}=${JSON.stringify(req.value)})`;
    }
  }
  return undefined;
}

/**
 * Match a legacy flat key against the projected schema, handling arbitrary repeat indices,
 * nested repeats, top-level bare conditional discriminators, and active-branch resolution.
 */
export function matchesSchemaKey(
  schema: ProjectedToolSchema,
  key: string,
  providedFlat?: Record<string, unknown>,
): {
  matched: boolean;
  params: ProjectedParam[];
  inactiveBranchHint?: string;
  normalizedPattern?: string;
} {
  const hits: Array<{
    param: ProjectedParam;
    capturedIndices: Array<{ repeatBase: string; index: string }>;
    normalizedPattern?: string;
  }> = [];

  for (const param of schema.params) {
    const m = matchParamWithRepeats(param, key);
    if (m.matched) {
      hits.push({
        param,
        capturedIndices: m.capturedIndices,
        normalizedPattern: m.normalizedPattern,
      });
    }
  }

  // Galaxy's legacy state also accepts a bare top-level conditional discriminator name.
  if (hits.length === 0 && !key.includes("|")) {
    for (const cond of schema.conditionals) {
      if (cond.key.includes("|")) continue;
      const bareDisc = cond.discriminatorKey.slice(cond.key.length + 1);
      if (bareDisc === key) {
        const discParam = schema.params.find((p) => p.key === cond.discriminatorKey);
        if (discParam) {
          hits.push({ param: discParam, capturedIndices: [] });
        }
      }
    }
  }

  if (hits.length === 0) {
    return { matched: false, params: [] };
  }

  const normalizedPattern = hits.find((h) => h.normalizedPattern)?.normalizedPattern;

  if (providedFlat === undefined) {
    return {
      matched: true,
      params: hits.map((h) => h.param),
      ...(normalizedPattern !== undefined ? { normalizedPattern } : {}),
    };
  }

  const activeParams: ProjectedParam[] = [];
  let firstInactiveHint: string | undefined;
  for (const hit of hits) {
    const mismatch = findActiveBranchMismatch(
      schema,
      hit.param,
      key,
      hit.capturedIndices,
      providedFlat,
    );
    if (mismatch === undefined) {
      activeParams.push(hit.param);
    } else if (firstInactiveHint === undefined) {
      firstInactiveHint = mismatch;
    }
  }

  if (activeParams.length > 0) {
    return {
      matched: true,
      params: activeParams,
      ...(normalizedPattern !== undefined ? { normalizedPattern } : {}),
    };
  }

  return {
    matched: true,
    params: hits.map((h) => h.param),
    inactiveBranchHint: firstInactiveHint,
    ...(normalizedPattern !== undefined ? { normalizedPattern } : {}),
  };
}

// ── Non-destructive input normalization ──────────────────────────────────────────────────────────

const DATASET_REF_SRCS: ReadonlySet<string> = new Set(["hda", "ldda", "hdca", "dce"]);
const BATCH_WRAPPER_KEYS: ReadonlySet<string> = new Set(["values", "batch", "linked", "product"]);

function isSingleDatasetRef(value: unknown): boolean {
  return (
    isRow(value) &&
    typeof value.src === "string" &&
    DATASET_REF_SRCS.has(value.src) &&
    typeof value.id === "string" &&
    value.id.length > 0
  );
}

function isDatasetRefValue(value: Row): boolean {
  if (isSingleDatasetRef(value)) return true;
  if (Array.isArray(value.values)) {
    const keys = Object.keys(value);
    const onlyWrapperKeys = keys.every((k) => BATCH_WRAPPER_KEYS.has(k));
    if (!onlyWrapperKeys) return false;
    if (value.values.length > 0) {
      return value.values.every(isSingleDatasetRef);
    }
    return typeof value.batch === "boolean";
  }
  return false;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a as Row);
  const bKeys = Object.keys(b as Row);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || !deepEqual((a as Row)[k], (b as Row)[k])) return false;
  }
  return true;
}

/**
 * Non-destructively flatten nested section/conditional/repeat objects and arrays into Galaxy's
 * legacy flat pipe-delimited keys, reporting explicit conflicts if flat and nested forms disagree.
 */
export function normalizeToolInputs(
  inputs: Record<string, unknown>,
  schema: ProjectedToolSchema,
): NormalizedInputsResult {
  const containerPrefixes = new Set<string>();
  const repeatKeys = new Set<string>();

  for (const r of schema.repeats) {
    repeatKeys.add(r.key);
    // All enclosing prefixes of a repeat are containers too.
    const parts = r.key.split("|");
    for (let i = 1; i < parts.length; i++) {
      containerPrefixes.add(parts.slice(0, i).join("|"));
    }
  }
  for (const p of schema.params) {
    const parts = p.key.split("|");
    for (let i = 1; i < parts.length; i++) {
      containerPrefixes.add(parts.slice(0, i).join("|"));
    }
  }
  for (const c of schema.conditionals) {
    containerPrefixes.add(c.key);
  }

  // Canonicalize arbitrary repeat indices along known repeat prefixes so nested lookup matches schema.
  const canonicalize = (key: string): string => {
    const segs = key.split("|");
    const out: string[] = [];
    for (const seg of segs) {
      const m = seg.match(/^(.+)_\d+$/);
      if (m) {
        const candidateBase = out.length > 0 ? `${out.join("|")}|${m[1]}` : m[1];
        if (repeatKeys.has(candidateBase)) {
          out.push(`${m[1]}_0`);
          continue;
        }
      }
      out.push(seg);
    }
    return out.join("|");
  };

  const flat: Record<string, unknown> = {};
  const sources = new Map<string, "flat" | "nested">();
  const conflictKeys = new Set<string>();
  const conflicts: Array<{ key: string; reason: string }> = [];

  function assign(key: string, value: unknown, source: "flat" | "nested"): void {
    if (Object.hasOwn(flat, key)) {
      if (!deepEqual(flat[key], value) && !conflictKeys.has(key)) {
        conflictKeys.add(key);
        const prevSource = sources.get(key) ?? "flat";
        conflicts.push({
          key,
          reason:
            prevSource !== source
              ? `Conflicting flat and nested values provided for "${key}"`
              : `Conflicting duplicate values provided for "${key}"`,
        });
      }
      return;
    }
    flat[key] = value;
    sources.set(key, source);
  }

  function walk(obj: Row, prefix: string, depth: number): void {
    for (const [k, v] of Object.entries(obj)) {
      if (depth > 0 && (k === "__index__" || k === "__current_case__")) continue;
      const fullKey = prefix ? `${prefix}|${k}` : k;
      const canonicalKey = canonicalize(fullKey);
      const source: "flat" | "nested" = depth === 0 ? "flat" : "nested";

      if (Array.isArray(v) && repeatKeys.has(canonicalKey)) {
        for (let idx = 0; idx < v.length; idx++) {
          const elem = v[idx];
          const elemPrefix = `${fullKey}_${idx}`;
          if (isRow(elem)) {
            walk(elem, elemPrefix, depth + 1);
          } else {
            assign(elemPrefix, elem, "nested");
          }
        }
        continue;
      }

      if (isRow(v) && !isDatasetRefValue(v) && containerPrefixes.has(canonicalKey)) {
        walk(v, fullKey, depth + 1);
        continue;
      }

      assign(fullKey, v, source);
    }
  }

  walk(inputs, "", 0);
  return { flat, conflicts };
}

// ── Targeted branch slicer ───────────────────────────────────────────────────────────────────────

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function nearestValidKeys(provided: string, validKeys: readonly string[], max = 3): string[] {
  const lowerProvided = provided.toLowerCase();
  const providedLeaf = lowerProvided.split("|").at(-1) ?? lowerProvided;

  const scored = validKeys
    .filter((k) => k !== provided)
    .map((candidate) => {
      const lowerCand = candidate.toLowerCase();
      const candLeaf = lowerCand.split("|").at(-1) ?? lowerCand;
      const fullDist = levenshtein(lowerProvided, lowerCand);
      const leafDist = levenshtein(providedLeaf, candLeaf);
      const suffixBonus =
        lowerCand.endsWith(providedLeaf) || lowerProvided.endsWith(candLeaf) ? -2 : 0;
      const score = Math.min(fullDist, leafDist + 1) + suffixBonus;
      return { candidate, score, fullDist };
    });

  scored.sort(
    (a, b) =>
      a.score - b.score || a.fullDist - b.fullDist || a.candidate.localeCompare(b.candidate),
  );
  return scored.slice(0, max).map((s) => s.candidate);
}

/**
 * Slice a projected schema down to the nearest valid keys, inactive branch hints, active branch
 * parameters, and only the conditionals relevant to `invalidKeys`.
 */
export function sliceSchemaForKeys(
  projected: ProjectedToolSchema,
  invalidKeys: readonly string[],
  providedFlat: Record<string, unknown>,
): SchemaSlice {
  const suggestions: SchemaSlice["suggestions"] = [];
  const relatedKeySet = new Set<string>();

  for (const provided of invalidKeys) {
    const match = matchesSchemaKey(projected, provided, providedFlat);
    const nearest = nearestValidKeys(provided, projected.allLegacyKeys, 3);
    for (const n of nearest) relatedKeySet.add(n);
    relatedKeySet.add(provided);
    suggestions.push({
      provided,
      nearest,
      ...(match.inactiveBranchHint !== undefined
        ? { inactiveBranchHint: match.inactiveBranchHint }
        : {}),
    });
  }

  const relevantConditionals = projected.conditionals.filter((c) => {
    for (const rk of relatedKeySet) {
      if (
        rk === c.key ||
        rk === c.discriminatorKey ||
        rk.startsWith(`${c.key}|`) ||
        c.cases.some((kase) => kase.paramKeys.includes(rk))
      ) {
        return true;
      }
    }
    return false;
  });

  const activeBranchParams = projected.params.filter((p) => {
    const mismatch = findActiveBranchMismatch(projected, p, p.key, [], providedFlat);
    return mismatch === undefined;
  });

  return {
    invalidKeys: [...invalidKeys],
    suggestions,
    activeBranchParams,
    relevantConditionals,
  };
}

// ── Compact schema formatter ─────────────────────────────────────────────────────────────────────

function formatParamLine(p: ProjectedParam): string {
  const tags: string[] = [p.type];
  if (p.optional) tags.push("optional");
  else if (p.required) tags.push("required");
  if (p.multiple) tags.push("multiple");
  if (p.accepts && p.accepts.length > 0) tags.push(`accepts=${p.accepts.join(",")}`);
  if (p.collectionTypes && p.collectionTypes.length > 0) {
    tags.push(`collection_types=${p.collectionTypes.join(",")}`);
  }
  if (p.dataTable) tags.push(`data_table=${p.dataTable}`);
  if (p.dbkeyFilter) tags.push("dbkey_filter");
  if (p.isDynamic && !p.dataTable) tags.push("dynamic");
  if (p.defaultValue !== undefined) tags.push(`default=${JSON.stringify(p.defaultValue)}`);
  if (p.branchCondition && p.branchCondition.length > 0) {
    const when = p.branchCondition.map((b) => `${b.key}=${b.value}`).join(" && ");
    tags.push(`when(${when})`);
  }
  if (p.choices && p.choices.length > 0) {
    const preview = p.choices
      .slice(0, 8)
      .map((c) => c.value)
      .join("|");
    const suffix = p.choicesTruncated
      ? `...+${(p.totalChoices ?? p.choices.length) - Math.min(8, p.choices.length)} more`
      : p.choices.length > 8
        ? `...+${p.choices.length - 8} more`
        : "";
    tags.push(`choices=[${preview}${suffix}]`);
  }
  return `- ${p.key} (${tags.join(", ")})`;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = encoder.encode(text);
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(buf.subarray(0, end));
}

/**
 * Format a compact projection of the tool schema, strictly enforcing `maxBytes` (default 10 KiB)
 * and emitting explicit overflow markers + `galaxy_read_output` JSON Pointers if truncated.
 */
export function formatCompactSchemaProjection(
  projected: ProjectedToolSchema,
  opts?: { outputId?: string; maxBytes?: number },
): { text: string; overflowed: boolean; omittedParamCount: number } {
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_PROJECTION_BYTES;
  const outputId = opts?.outputId;

  const headerLines: string[] = [
    `Tool: ${projected.toolId}${projected.toolVersion ? ` (v${projected.toolVersion})` : ""}${projected.name ? ` -- ${projected.name}` : ""}`,
  ];
  if (projected.hasDynamicOptions) {
    headerLines.push("Note: tool has dynamic options/data tables that depend on server state.");
  }
  if (projected.unknownParamTypes.length > 0) {
    headerLines.push(`Unknown param types preserved: ${projected.unknownParamTypes.join(", ")}`);
  }

  const structLines: string[] = [];
  if (projected.conditionals.length > 0) {
    structLines.push("Conditionals:");
    for (const c of projected.conditionals) {
      const caseList = c.cases
        .map((k) => `${k.value || "<default>"}(${k.paramKeys.length})`)
        .join(", ");
      structLines.push(`  ${c.discriminatorKey} [${c.discriminatorType}]: ${caseList}`);
    }
  }
  if (projected.repeats.length > 0) {
    structLines.push("Repeats:");
    for (const r of projected.repeats) {
      structLines.push(`  ${r.key} -> ${r.prefixPattern} (${r.childKeys.length} child keys)`);
    }
  }

  const paramLines = projected.params.map(formatParamLine);
  const pointerLines: string[] = [];
  if (projected.truncatedChoicesPointers.length > 0) {
    pointerLines.push("Truncated choice lists (inspect full choices via galaxy_read_output):");
    for (const t of projected.truncatedChoicesPointers) {
      const callHint = outputId
        ? `galaxy_read_output({ outputId: ${JSON.stringify(outputId)}, pointer: ${JSON.stringify(t.pointer)} })`
        : `pointer ${t.pointer}`;
      pointerLines.push(`  ${t.key}: ${t.totalChoices} choices -> ${callHint}`);
    }
  } else if (outputId) {
    pointerLines.push(
      `Full schema saved: galaxy_read_output({ outputId: ${JSON.stringify(outputId)}, pointer: "/inputs" })`,
    );
  }

  const fullParts = [
    ...headerLines,
    ...structLines,
    ...(paramLines.length > 0 ? ["Parameters:", ...paramLines] : []),
    ...pointerLines,
  ];
  const fullText = fullParts.join("\n");
  if (utf8Bytes(fullText) <= maxBytes) {
    return { text: fullText, overflowed: false, omittedParamCount: 0 };
  }

  // Fit greedily while reserving space for an explicit overflow footer naming the retrieval pointer.
  const makeFooter = (omitted: number) => {
    const readHint = outputId
      ? `galaxy_read_output({ outputId: ${JSON.stringify(outputId)}, pointer: "/inputs" })`
      : `pointer "/inputs"`;
    return `[Truncated at ${maxBytes}B: ${omitted}/${projected.params.length} params omitted. Inspect full schema with ${readHint}]`;
  };

  // Upper bound footer size uses total param count digits.
  const worstFooter = makeFooter(projected.params.length);
  const footerBudget = utf8Bytes(`\n${worstFooter}`);
  if (footerBudget >= maxBytes) {
    const tiny = truncateUtf8ToBytes(worstFooter, maxBytes);
    return { text: tiny, overflowed: true, omittedParamCount: projected.params.length };
  }

  const bodyBudget = maxBytes - footerBudget;
  const kept: string[] = [];
  let used = 0;

  const tryPush = (line: string): boolean => {
    const added = utf8Bytes(kept.length > 0 ? `\n${line}` : line);
    if (used + added > bodyBudget) return false;
    kept.push(line);
    used += added;
    return true;
  };

  for (const line of headerLines) {
    if (!tryPush(line)) break;
  }
  for (const line of structLines) {
    if (!tryPush(line)) break;
  }

  let includedParams = 0;
  if (paramLines.length > 0 && tryPush("Parameters:")) {
    for (const line of paramLines) {
      if (!tryPush(line)) break;
      includedParams++;
    }
  }

  const omittedParamCount = Math.max(0, projected.params.length - includedParams);
  const footer = makeFooter(omittedParamCount);
  const result = kept.length > 0 ? `${kept.join("\n")}\n${footer}` : footer;
  return {
    text: utf8Bytes(result) <= maxBytes ? result : truncateUtf8ToBytes(result, maxBytes),
    overflowed: true,
    omittedParamCount,
  };
}

// ── Version-keyed LRU ToolSchemaCache ────────────────────────────────────────────────────────────

const LATEST_SENTINEL = "__latest__";

export class ToolSchemaCache {
  private readonly maxEntries: number;
  private readonly latestTtlMs: number;
  private readonly dynamicTtlMs: number;
  private readonly now: () => number;
  // Canonical map keyed by `${serverUrl}\0${toolId}\0${resolvedVersion}` in LRU insertion order.
  private readonly entries = new Map<string, ToolSchemaCacheEntry>();
  // Alias map: `${serverUrl}\0${toolId}\0${requestedVersionOrLatest}` -> canonical key.
  private readonly aliases = new Map<string, string>();

  constructor(opts?: {
    maxEntries?: number;
    latestTtlMs?: number;
    dynamicTtlMs?: number;
    now?: () => number;
  }) {
    this.maxEntries = opts?.maxEntries ?? 100;
    this.latestTtlMs = opts?.latestTtlMs ?? 5 * 60_000;
    this.dynamicTtlMs = opts?.dynamicTtlMs ?? 2 * 60_000;
    this.now = opts?.now ?? (() => Date.now());
  }

  private key(serverUrl: string, toolId: string, version: string): string {
    return `${serverUrl}\0${toolId}\0${version}`;
  }

  private isExpired(entry: ToolSchemaCacheEntry, viaLatest: boolean): boolean {
    const age = this.now() - entry.cachedAtMs;
    if (entry.hasDynamicOptions && age >= this.dynamicTtlMs) return true;
    if (viaLatest && age >= this.latestTtlMs) return true;
    return false;
  }

  private deleteCanonical(canonicalKey: string): void {
    this.entries.delete(canonicalKey);
    for (const [aliasKey, target] of this.aliases.entries()) {
      if (target === canonicalKey) this.aliases.delete(aliasKey);
    }
  }

  set(entry: ToolSchemaCacheEntry): ToolSchemaCacheEntry {
    const canonicalKey = this.key(entry.serverUrl, entry.toolId, entry.resolvedVersion);
    this.entries.delete(canonicalKey);
    this.entries.set(canonicalKey, entry);

    if (entry.requestedVersion && entry.requestedVersion !== entry.resolvedVersion) {
      this.aliases.set(
        this.key(entry.serverUrl, entry.toolId, entry.requestedVersion),
        canonicalKey,
      );
    }
    if (entry.isLatestAlias || !entry.requestedVersion) {
      this.aliases.set(this.key(entry.serverUrl, entry.toolId, LATEST_SENTINEL), canonicalKey);
    }

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteCanonical(oldest);
    }
    return entry;
  }

  get(
    serverUrl: string,
    toolId: string,
    requestedVersion?: string,
  ): ToolSchemaCacheEntry | undefined {
    const viaLatest = requestedVersion === undefined || requestedVersion === "";
    const lookupKey = this.key(serverUrl, toolId, viaLatest ? LATEST_SENTINEL : requestedVersion);
    const canonicalKey = this.aliases.get(lookupKey) ?? lookupKey;
    const entry = this.entries.get(canonicalKey);
    if (!entry) return undefined;

    if (this.isExpired(entry, viaLatest)) {
      if (viaLatest && !entry.hasDynamicOptions) {
        this.aliases.delete(lookupKey);
      } else {
        this.deleteCanonical(canonicalKey);
      }
      return undefined;
    }

    // Refresh LRU recency.
    this.entries.delete(canonicalKey);
    this.entries.set(canonicalKey, entry);
    return entry;
  }

  invalidate(serverUrl: string, toolId: string, toolVersion?: string): void {
    if (toolVersion !== undefined && toolVersion !== "") {
      const directKey = this.key(serverUrl, toolId, toolVersion);
      const canonicalKey = this.aliases.get(directKey) ?? directKey;
      this.deleteCanonical(canonicalKey);
      return;
    }
    const prefix = `${serverUrl}\0${toolId}\0`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.deleteCanonical(k);
    }
    for (const k of [...this.aliases.keys()]) {
      if (k.startsWith(prefix)) this.aliases.delete(k);
    }
  }

  clear(serverUrl?: string): void {
    if (!serverUrl) {
      this.entries.clear();
      this.aliases.clear();
      return;
    }
    const prefix = `${serverUrl}\0`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.deleteCanonical(k);
    }
    for (const k of [...this.aliases.keys()]) {
      if (k.startsWith(prefix)) this.aliases.delete(k);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
