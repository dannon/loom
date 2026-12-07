/**
 * Pure, versioned FastQC and MultiQC parsers for Wake-Up Dossier QC summaries.
 *
 * Zero external imports, zero Node builtins, and zero Node-only globals so
 * the exact same module runs in Node, Electron, Web, and browser workers.
 */

export const QC_PARSERS_VERSION = 1;
export const FASTQC_MAX_PARSE_BYTES = 128 * 1024;
export const MULTIQC_TSV_MAX_PARSE_BYTES = 128 * 1024;
export const MULTIQC_JSON_MAX_PARSE_BYTES = 256 * 1024;

const MAX_MULTIQC_SAMPLES = 500;
const MAX_MULTIQC_SUMMARY_COLS = 6;
const MAX_UNKNOWN_COLS = 20;
const MAX_QC_STRING_CHARS = 80;

export interface QcCandidate {
  datasetId: string;
  name?: string;
  ext?: string;
  toolId?: string;
  fileSize?: number | null;
  state?: string;
}

export type QcCandidateMatch =
  | {
      parserId: "fastqc-v1" | "multiqc-v1";
      format: "fastqc_data" | "multiqc_general_stats_tsv" | "multiqc_data_json";
      maxBytes: number;
      priority: number;
    }
  | {
      parserId: "fastqc-v1" | "multiqc-v1";
      unparseableReason: "html_only_not_parsed" | "oversize_not_fetched" | "non_ok_state";
    }
  | null;

export interface QcFlag {
  severity: "warn" | "fail";
  metric: string;
  detail: string;
}

export type QcParseResult =
  | {
      status: "parsed";
      parserId: "fastqc-v1" | "multiqc-v1";
      parserVersion: number;
      datasetId: string;
      summary: Record<string, string | number>;
      flags: QcFlag[];
      truncated: boolean;
      rowCapReached?: boolean;
      unknownColumns?: string[];
    }
  | {
      status: "unparsed";
      parserId: "fastqc-v1" | "multiqc-v1";
      datasetId: string;
      reason: string;
    };

const TEXT_EXTENSIONS = new Set(["", "txt", "tabular", "tsv", "data"]);
const HTML_EXTENSIONS = new Set(["html", "htm"]);
const JSON_EXTENSIONS = new Set(["json"]);
// Match only explicit tool-reported failure-count / fail-rate columns (never statistical
// error metrics such as standard_error, std_error, mse, rmse, or error_rate).
const EXPLICIT_FAIL_COLUMN_RE =
  /(?:^|[\s_.:-])(?:fails?|failed(?:_(?:modules|checks|samples|reads|sequences|count))?|num_fails?|num_failed|fail_count|percent_fails?)(?:$|[\s_.:#-])/i;
const NUMERIC_CELL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?%?$/;

function allocateUniqueColKey(base: string, used: Set<string>): string {
  const clean = base || "col";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  for (let n = 2; ; n++) {
    const suffix = `#${n}`;
    const trimmed =
      clean.length + suffix.length > MAX_QC_STRING_CHARS
        ? clean.slice(0, MAX_QC_STRING_CHARS - suffix.length)
        : clean;
    const candidate = `${trimmed}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

const FOLLOW_UP_MARKER_RE = /\[Orbit\s+automatic\s+Galaxy\s+follow-up\]/gi;
const TRIPLE_BACKTICK_RE = /`{3,}/g;
const HTML_NAME_RE = /(?:^|[_\W])(?:html|webpage)(?:$|[_\W])|\.html?$/i;

function sanitizeQcString(raw: string, maxChars = MAX_QC_STRING_CHARS): string {
  let stripped = "";
  let prevSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0xfeff && i === 0) continue;
    // Strip ANSI CSI (ESC [ ... final) and OSC (ESC ] ... BEL/ST) sequences.
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i++;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      continue;
    }
    if (code <= 0x1f || code === 0x7f) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) {
        if (stripped.length > 0 && !prevSpace) {
          stripped += " ";
          prevSpace = true;
        }
      }
      continue;
    }
    const ch = raw[i];
    if (ch === " ") {
      if (stripped.length > 0 && !prevSpace) {
        stripped += " ";
        prevSpace = true;
      }
    } else {
      stripped += ch;
      prevSpace = false;
    }
  }
  const neutralized = stripped
    .replace(TRIPLE_BACKTICK_RE, "'''")
    .replace(FOLLOW_UP_MARKER_RE, "(Orbit automatic Galaxy follow-up)")
    .trim();
  return neutralized.length > maxChars ? neutralized.slice(0, maxChars).trimEnd() : neutralized;
}

function parseNumericCell(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !NUMERIC_CELL_RE.test(trimmed)) return null;
  const cleaned = trimmed.endsWith("%") ? trimmed.slice(0, -1) : trimmed;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const rounded = Math.round(n * 100) / 100;
  return String(rounded);
}

function isOversize(fileSize: number | null | undefined, maxBytes: number): boolean {
  return typeof fileSize === "number" && Number.isFinite(fileSize) && fileSize > maxBytes;
}

/**
 * Classify a Galaxy dataset as a parseable QC output, an explicitly unparseable
 * QC output (HTML-only, oversize, non-ok state), or null (not a recognized QC output).
 *
 * MultiQC is checked before FastQC so outputs like "MultiQC on FastQC: Stats"
 * route to MultiQC, and MultiQC carries higher priority (1-2 vs 3) so batch
 * fetch caps always prefer the cross-sample aggregate first.
 */
export function matchQcCandidate(candidate: QcCandidate): QcCandidateMatch {
  const name = candidate.name ?? "";
  const ext = (candidate.ext ?? "").trim().toLowerCase();
  const toolId = candidate.toolId ?? "";

  const isMultiqc = /\bmultiqc\b/i.test(toolId) || /multiqc/i.test(name);
  if (isMultiqc) {
    if (candidate.state !== undefined && candidate.state !== "ok") {
      return { parserId: "multiqc-v1", unparseableReason: "non_ok_state" };
    }
    if (HTML_EXTENSIONS.has(ext) || HTML_NAME_RE.test(name)) {
      return { parserId: "multiqc-v1", unparseableReason: "html_only_not_parsed" };
    }
    if (JSON_EXTENSIONS.has(ext) || /\.json$/i.test(name)) {
      if (isOversize(candidate.fileSize, MULTIQC_JSON_MAX_PARSE_BYTES)) {
        return { parserId: "multiqc-v1", unparseableReason: "oversize_not_fetched" };
      }
      return {
        parserId: "multiqc-v1",
        format: "multiqc_data_json",
        maxBytes: MULTIQC_JSON_MAX_PARSE_BYTES,
        priority: 2,
      };
    }
    if (
      TEXT_EXTENSIONS.has(ext) &&
      (ext !== "" ||
        /general_stats|(?:^|[\s_.-])stats(?:$|[\s_.-])|\.(?:tsv|tabular|txt)$/i.test(name))
    ) {
      if (isOversize(candidate.fileSize, MULTIQC_TSV_MAX_PARSE_BYTES)) {
        return { parserId: "multiqc-v1", unparseableReason: "oversize_not_fetched" };
      }
      return {
        parserId: "multiqc-v1",
        format: "multiqc_general_stats_tsv",
        maxBytes: MULTIQC_TSV_MAX_PARSE_BYTES,
        priority: 1,
      };
    }
    return null;
  }

  const isFastqc = /\bfastqc\b/i.test(toolId) || /fastqc/i.test(name);
  if (isFastqc) {
    if (candidate.state !== undefined && candidate.state !== "ok") {
      return { parserId: "fastqc-v1", unparseableReason: "non_ok_state" };
    }
    if (HTML_EXTENSIONS.has(ext) || HTML_NAME_RE.test(name)) {
      return { parserId: "fastqc-v1", unparseableReason: "html_only_not_parsed" };
    }
    if (TEXT_EXTENSIONS.has(ext) && (ext !== "" || /fastqc_data|raw\s*data|\.txt$/i.test(name))) {
      if (isOversize(candidate.fileSize, FASTQC_MAX_PARSE_BYTES)) {
        return { parserId: "fastqc-v1", unparseableReason: "oversize_not_fetched" };
      }
      return {
        parserId: "fastqc-v1",
        format: "fastqc_data",
        maxBytes: FASTQC_MAX_PARSE_BYTES,
        priority: 3,
      };
    }
    return null;
  }

  return null;
}

const BASIC_STATS_KEY_MAP: Record<string, string> = {
  filename: "filename",
  "total sequences": "total_sequences",
  "sequences flagged as poor quality": "poor_quality_sequences",
  "sequence length": "sequence_length",
  "%gc": "percent_gc",
};

/**
 * Parse Galaxy FastQC raw text output (`fastqc_data.txt`).
 * Preserves transport truncation honestly even when a cut lands on `>>END_MODULE`.
 */
export function parseFastqcData(
  datasetId: string,
  text: string,
  opts?: { truncated?: boolean },
): QcParseResult {
  const cleaned = text.startsWith("\ufeff") ? text.slice(1) : text;
  const lines = cleaned.split(/\r?\n/);

  const firstNonEmpty = lines.find((line) => line.trim().length > 0) ?? "";
  const hasHeader =
    firstNonEmpty.startsWith("##FastQC") ||
    lines.some((line) => line.startsWith(">>Basic Statistics\t"));
  if (!hasHeader) {
    return {
      status: "unparsed",
      parserId: "fastqc-v1",
      datasetId,
      reason: "unrecognized_fastqc_format",
    };
  }

  const summary: Record<string, string | number> = {};
  const flags: QcFlag[] = [];
  let inBasicStats = false;
  let inOpenModule = false;
  let passCount = 0;
  let warnCount = 0;
  let failCount = 0;

  for (const rawLine of lines) {
    if (rawLine === ">>END_MODULE" || rawLine.trim() === ">>END_MODULE") {
      inBasicStats = false;
      inOpenModule = false;
      continue;
    }
    if (rawLine.startsWith(">>")) {
      const tabIdx = rawLine.indexOf("\t");
      if (tabIdx > 2) {
        const modName = sanitizeQcString(rawLine.slice(2, tabIdx));
        const modStatus = rawLine
          .slice(tabIdx + 1)
          .trim()
          .toLowerCase();
        if (modStatus === "pass" || modStatus === "warn" || modStatus === "fail") {
          inOpenModule = true;
          inBasicStats = modName.toLowerCase() === "basic statistics";
          if (modStatus === "pass") passCount++;
          else if (modStatus === "warn") {
            warnCount++;
            flags.push({ severity: "warn", metric: modName, detail: "FastQC module warn" });
          } else {
            failCount++;
            flags.push({ severity: "fail", metric: modName, detail: "FastQC module fail" });
          }
        }
      }
      continue;
    }
    if (inBasicStats && rawLine.length > 0 && !rawLine.startsWith("#")) {
      const tabIdx = rawLine.indexOf("\t");
      if (tabIdx > 0) {
        const measure = rawLine.slice(0, tabIdx).trim().toLowerCase();
        const mappedKey = BASIC_STATS_KEY_MAP[measure];
        if (mappedKey) {
          const rawValue = rawLine.slice(tabIdx + 1).trim();
          const num = mappedKey === "filename" ? null : parseNumericCell(rawValue);
          summary[mappedKey] = num !== null ? num : sanitizeQcString(rawValue);
        }
      }
    }
  }

  summary.modules_pass = passCount;
  summary.modules_warn = warnCount;
  summary.modules_fail = failCount;

  return {
    status: "parsed",
    parserId: "fastqc-v1",
    parserVersion: QC_PARSERS_VERSION,
    datasetId,
    summary,
    flags,
    truncated: opts?.truncated === true || inOpenModule,
  };
}

function summarizeMultiqcMatrix(
  datasetId: string,
  sampleOrder: string[],
  columnOrder: string[],
  samples: Map<string, Map<string, unknown>>,
  opts: { truncated: boolean; rowCapReached: boolean },
  emptyReason: string,
): QcParseResult {
  if (sampleOrder.length === 0) {
    return { status: "unparsed", parserId: "multiqc-v1", datasetId, reason: emptyReason };
  }

  const numericColumns: Array<{ col: string; values: number[]; nonzeroFailSamples: number }> = [];
  const unknownColumns: string[] = [];

  for (const col of columnOrder) {
    const values: number[] = [];
    let nonzeroFailSamples = 0;
    const isFailCol = EXPLICIT_FAIL_COLUMN_RE.test(col);
    for (const sampleName of sampleOrder) {
      const row = samples.get(sampleName);
      if (!row || !row.has(col)) continue;
      const num = parseNumericCell(row.get(col));
      if (num !== null) {
        values.push(num);
        if (isFailCol && num > 0) nonzeroFailSamples++;
      }
    }
    if (values.length > 0) {
      numericColumns.push({ col, values, nonzeroFailSamples });
    } else {
      unknownColumns.push(col);
    }
  }

  if (numericColumns.length === 0) {
    return { status: "unparsed", parserId: "multiqc-v1", datasetId, reason: emptyReason };
  }

  const summary: Record<string, string | number> = {
    sample_count: sampleOrder.length,
  };
  const usedSummaryKeys = new Set<string>(["sample_count"]);
  const flags: QcFlag[] = [];

  for (let i = 0; i < numericColumns.length; i++) {
    const entry = numericColumns[i];
    if (i < MAX_MULTIQC_SUMMARY_COLS) {
      const sorted = [...entry.values].sort((a, b) => a - b);
      const min = sorted[0];
      const max = sorted[sorted.length - 1];
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      const summaryKey = usedSummaryKeys.has(entry.col)
        ? allocateUniqueColKey(`metric_${entry.col}`, usedSummaryKeys)
        : allocateUniqueColKey(entry.col, usedSummaryKeys);
      summary[summaryKey] =
        `min=${formatNumber(min)} median=${formatNumber(median)} max=${formatNumber(max)}`;
    } else {
      unknownColumns.push(entry.col);
    }
    if (entry.nonzeroFailSamples > 0) {
      const maxFail = Math.max(...entry.values);
      flags.push({
        severity: "fail",
        metric: entry.col,
        detail: `${entry.nonzeroFailSamples}/${sampleOrder.length} sample(s) reported nonzero fail count (max ${formatNumber(maxFail)})`,
      });
    }
  }

  const boundedUnknown = unknownColumns.slice(0, MAX_UNKNOWN_COLS);
  return {
    status: "parsed",
    parserId: "multiqc-v1",
    parserVersion: QC_PARSERS_VERSION,
    datasetId,
    summary,
    flags,
    truncated: opts.truncated,
    ...(opts.rowCapReached ? { rowCapReached: true } : {}),
    ...(boundedUnknown.length > 0 ? { unknownColumns: boundedUnknown } : {}),
  };
}

function parseMultiqcTsv(datasetId: string, text: string, truncated: boolean): QcParseResult {
  const cleaned = text.startsWith("\ufeff") ? text.slice(1) : text;
  const rawLines = cleaned.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (rawLines.length < 2) {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "unrecognized_multiqc_tsv",
    };
  }

  const headerCells = rawLines[0].split("\t").map((cell) => sanitizeQcString(cell));
  if (headerCells.length < 2 || !/^sample(?:\s+name)?$/i.test(headerCells[0])) {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "unrecognized_multiqc_tsv",
    };
  }

  const columnOrder: string[] = [];
  const seenCols = new Set<string>();
  const colIndexToName = new Map<number, string>();
  for (let c = 1; c < headerCells.length; c++) {
    const baseName = headerCells[c] || `col_${c}`;
    const colName = allocateUniqueColKey(baseName, seenCols);
    colIndexToName.set(c, colName);
    columnOrder.push(colName);
  }

  // If transport truncated the TSV, drop a potentially half-written final row before aggregating.
  const dataLines = truncated ? rawLines.slice(1, -1) : rawLines.slice(1);
  const sampleOrder: string[] = [];
  const samples = new Map<string, Map<string, unknown>>();
  let rowCapReached = false;

  for (const line of dataLines) {
    const cells = line.split("\t");
    // Key sample identity by raw unsanitized sample name so long shared prefixes never merge.
    const rawSample = (cells[0] ?? "").trim();
    if (!rawSample) continue;
    let row = samples.get(rawSample);
    if (!row) {
      if (sampleOrder.length >= MAX_MULTIQC_SAMPLES) {
        rowCapReached = true;
        continue;
      }
      row = new Map<string, unknown>();
      samples.set(rawSample, row);
      sampleOrder.push(rawSample);
    }
    for (let c = 1; c < headerCells.length && c < cells.length; c++) {
      const colName = colIndexToName.get(c);
      if (!colName) continue;
      const val = cells[c].trim();
      if (val.length > 0) row.set(colName, val);
    }
  }

  return summarizeMultiqcMatrix(
    datasetId,
    sampleOrder,
    columnOrder,
    samples,
    { truncated, rowCapReached },
    "unrecognized_multiqc_tsv",
  );
}

function parseMultiqcJson(datasetId: string, text: string, truncated: boolean): QcParseResult {
  if (truncated) {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "truncated_or_invalid_json",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "truncated_or_invalid_json",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "truncated_or_invalid_json",
    };
  }

  const rawStats = (parsed as Record<string, unknown>).report_general_stats_data;
  const moduleTables: Array<{ moduleLabel?: string; table: unknown }> = Array.isArray(rawStats)
    ? rawStats.map((table) => ({ table }))
    : rawStats && typeof rawStats === "object"
      ? Object.entries(rawStats as Record<string, unknown>).map(([moduleLabel, table]) => ({
          moduleLabel: sanitizeQcString(moduleLabel, 32),
          table,
        }))
      : [];

  if (moduleTables.length === 0) {
    return {
      status: "unparsed",
      parserId: "multiqc-v1",
      datasetId,
      reason: "unrecognized_multiqc_json",
    };
  }

  const sampleOrder: string[] = [];
  const columnOrder: string[] = [];
  const usedCols = new Set<string>();
  const samples = new Map<string, Map<string, unknown>>();
  let rowCapReached = false;

  for (const { moduleLabel, table } of moduleTables) {
    if (!table || typeof table !== "object" || Array.isArray(table)) continue;
    // Map each raw metric key within this module table to a distinct column key so
    // later module tables never overwrite an earlier module's metric (e.g. fastqc_fails).
    const tableColMap = new Map<string, string>();
    for (const [rawSample, metrics] of Object.entries(table as Record<string, unknown>)) {
      if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) continue;
      const sampleKey = rawSample.trim();
      if (!sampleKey) continue;
      let row = samples.get(sampleKey);
      if (!row) {
        if (sampleOrder.length >= MAX_MULTIQC_SAMPLES) {
          rowCapReached = true;
          continue;
        }
        row = new Map<string, unknown>();
        samples.set(sampleKey, row);
        sampleOrder.push(sampleKey);
      }
      for (const [rawCol, val] of Object.entries(metrics as Record<string, unknown>)) {
        let colName = tableColMap.get(rawCol);
        if (!colName) {
          const sanitized = sanitizeQcString(rawCol);
          if (!sanitized) continue;
          const base =
            usedCols.has(sanitized) && moduleLabel
              ? sanitizeQcString(`${moduleLabel}:${sanitized}`)
              : sanitized;
          colName = allocateUniqueColKey(base, usedCols);
          tableColMap.set(rawCol, colName);
          columnOrder.push(colName);
        }
        if (val !== null && val !== undefined && val !== "") {
          row.set(colName, val);
        }
      }
    }
  }

  return summarizeMultiqcMatrix(
    datasetId,
    sampleOrder,
    columnOrder,
    samples,
    { truncated: false, rowCapReached },
    "unrecognized_multiqc_json",
  );
}

/**
 * Parse MultiQC general stats TSV or `multiqc_data.json`.
 * Reports descriptive min/median/max without hardcoded universal scientific failure cutoffs.
 */
export function parseMultiqcStats(
  datasetId: string,
  text: string,
  format: "multiqc_general_stats_tsv" | "multiqc_data_json",
  opts?: { truncated?: boolean },
): QcParseResult {
  const truncated = opts?.truncated === true;
  if (format === "multiqc_data_json") {
    return parseMultiqcJson(datasetId, text, truncated);
  }
  return parseMultiqcTsv(datasetId, text, truncated);
}
