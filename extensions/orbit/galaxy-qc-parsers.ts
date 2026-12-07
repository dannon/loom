/**
 * Pure, versioned FastQC and MultiQC parsers for Wake-Up Dossier QC summaries.
 *
 * Zero external imports, zero Node builtins, and zero Buffer/process globals so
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
const EXPLICIT_FAIL_COLUMN_RE =
  /(?:^|[\s_.-])(fails?|failed(?:_modules|_checks|_samples)?|errors?)(?:$|[\s_.-])/i;
const NUMERIC_CELL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?%?$/;

function sanitizeQcString(raw: string, maxChars = MAX_QC_STRING_CHARS): string {
  let out = "";
  let prevSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0xfeff && i === 0) continue;
    if (code <= 0x1f || code === 0x7f) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) {
        if (out.length > 0 && !prevSpace) {
          out += " ";
          prevSpace = true;
        }
      }
      continue;
    }
    const ch = raw[i];
    if (ch === " ") {
      if (out.length > 0 && !prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
    if (out.length >= maxChars) break;
  }
  return out.trim();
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
    if (HTML_EXTENSIONS.has(ext) || /\.html?$/i.test(name) || /\bwebpage\b/i.test(name)) {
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
      (ext !== "" || /general_stats|\bstats\b|\.(?:tsv|tabular|txt)$/i.test(name))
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
    if (HTML_EXTENSIONS.has(ext) || /\.html?$/i.test(name) || /\bwebpage\b/i.test(name)) {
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
  const flags: QcFlag[] = [];

  for (let i = 0; i < numericColumns.length; i++) {
    const entry = numericColumns[i];
    if (i < MAX_MULTIQC_SUMMARY_COLS) {
      const sorted = [...entry.values].sort((a, b) => a - b);
      const min = sorted[0];
      const max = sorted[sorted.length - 1];
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
      summary[entry.col] =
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
    const colName = headerCells[c] || `col_${c}`;
    colIndexToName.set(c, colName);
    if (!seenCols.has(colName)) {
      seenCols.add(colName);
      columnOrder.push(colName);
    }
  }

  // If transport truncated the TSV, drop a potentially half-written final row before aggregating.
  const dataLines = truncated ? rawLines.slice(1, -1) : rawLines.slice(1);
  const sampleOrder: string[] = [];
  const samples = new Map<string, Map<string, unknown>>();
  let rowCapReached = false;

  for (const line of dataLines) {
    const cells = line.split("\t");
    const sampleName = sanitizeQcString(cells[0] ?? "");
    if (!sampleName) continue;
    let row = samples.get(sampleName);
    if (!row) {
      if (sampleOrder.length >= MAX_MULTIQC_SAMPLES) {
        rowCapReached = true;
        continue;
      }
      row = new Map<string, unknown>();
      samples.set(sampleName, row);
      sampleOrder.push(sampleName);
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
  const moduleTables: unknown[] = Array.isArray(rawStats)
    ? rawStats
    : rawStats && typeof rawStats === "object"
      ? Object.values(rawStats as Record<string, unknown>)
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
  const seenCols = new Set<string>();
  const samples = new Map<string, Map<string, unknown>>();
  let rowCapReached = false;

  for (const table of moduleTables) {
    if (!table || typeof table !== "object" || Array.isArray(table)) continue;
    for (const [rawSample, metrics] of Object.entries(table as Record<string, unknown>)) {
      if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) continue;
      const sampleName = sanitizeQcString(rawSample);
      if (!sampleName) continue;
      let row = samples.get(sampleName);
      if (!row) {
        if (sampleOrder.length >= MAX_MULTIQC_SAMPLES) {
          rowCapReached = true;
          continue;
        }
        row = new Map<string, unknown>();
        samples.set(sampleName, row);
        sampleOrder.push(sampleName);
      }
      for (const [rawCol, val] of Object.entries(metrics as Record<string, unknown>)) {
        const colName = sanitizeQcString(rawCol);
        if (!colName) continue;
        if (!seenCols.has(colName)) {
          seenCols.add(colName);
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
