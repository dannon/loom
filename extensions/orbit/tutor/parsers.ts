/**
 * Deterministic text-report parsers for bioinformatics tool outputs.
 *
 * Always parses structured text outputs (never HTML reports). Pure functions
 * with zero Node dependencies.
 */

import type {
  CutadaptMetrics,
  FastqcMetrics,
  Kraken2Metrics,
  Kraken2TaxonSummary,
  OutputParserKind,
  ParsedOutputMetrics,
} from "./types";

function parseNumberWithCommas(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/,/g, "").trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Parse FastQC `fastqc_data.txt` (raw data output).
 * Extracts module PASS/WARN/FAIL lines (`>>Module Name\tpass`) and key rows
 * from `Basic Statistics`.
 */
export function parseFastqcData(text: string): FastqcMetrics | null {
  if (!text || !text.includes(">>")) return null;

  const modules: Record<string, "pass" | "warn" | "fail"> = {};
  let totalSequences: number | undefined;
  let sequenceLength: string | undefined;
  let percentGc: number | undefined;
  let encoding: string | undefined;

  let inBasicStats = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === ">>END_MODULE") {
      inBasicStats = false;
      continue;
    }

    const modMatch = line.match(/^>>([^\t]+)\t(pass|warn|fail)\s*$/i);
    if (modMatch) {
      const name = modMatch[1].trim();
      const status = modMatch[2].toLowerCase() as "pass" | "warn" | "fail";
      modules[name] = status;
      inBasicStats = name.toLowerCase() === "basic statistics";
      continue;
    }

    if (inBasicStats && !line.startsWith("#")) {
      const [key, val] = rawLine.split("\t").map((s) => s.trim());
      if (!key || val === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === "total sequences") totalSequences = parseNumberWithCommas(val);
      else if (lower === "sequence length") sequenceLength = val;
      else if (lower === "%gc") percentGc = parseNumberWithCommas(val);
      else if (lower === "encoding") encoding = val;
    }
  }

  const statuses = Object.values(modules);
  if (statuses.length === 0) return null;

  return {
    kind: "fastqc_data",
    totalSequences,
    sequenceLength,
    percentGc,
    encoding,
    modules,
    passCount: statuses.filter((s) => s === "pass").length,
    warnCount: statuses.filter((s) => s === "warn").length,
    failCount: statuses.filter((s) => s === "fail").length,
  };
}

/**
 * Parse Cutadapt's plain-text summary report (both single-end and paired-end).
 */
export function parseCutadaptReport(text: string): CutadaptMetrics | null {
  if (!text) return null;
  const paired = /Total read pairs processed:/i.test(text);
  const single = /Total reads processed:/i.test(text);
  if (!paired && !single) return null;

  const totalMatch = text.match(/Total (?:reads|read pairs) processed:\s*([\d,]+)/i);
  const adaptersMatch = text.match(/Reads with adapters:\s*[\d,]+\s*\(([\d.]+)%\)/i);
  const r1AdapterMatch = text.match(/Read 1 with adapter:\s*[\d,]+\s*\(([\d.]+)%\)/i);
  const r2AdapterMatch = text.match(/Read 2 with adapter:\s*[\d,]+\s*\(([\d.]+)%\)/i);
  const qualTrimMatch = text.match(/Quality-trimmed:\s*([\d,]+)\s*bp\s*\(([\d.]+)%\)/i);
  const tooShortMatch = text.match(
    /(?:Reads|Pairs) that were too short:\s*[\d,]+\s*\(([\d.]+)%\)/i,
  );
  const writtenMatch = text.match(
    /(?:Reads|Pairs) written \(passing filters\):\s*[\d,]+\s*\(([\d.]+)%\)/i,
  );

  return {
    kind: "cutadapt_report",
    paired,
    totalReadsOrPairs: parseNumberWithCommas(totalMatch?.[1]),
    readsWithAdaptersPercent: parseNumberWithCommas(adaptersMatch?.[1]),
    read1WithAdapterPercent: parseNumberWithCommas(r1AdapterMatch?.[1]),
    read2WithAdapterPercent: parseNumberWithCommas(r2AdapterMatch?.[1]),
    qualityTrimmedBp: parseNumberWithCommas(qualTrimMatch?.[1]),
    qualityTrimmedPercent: parseNumberWithCommas(qualTrimMatch?.[2]),
    tooShortPercent: parseNumberWithCommas(tooShortMatch?.[1]),
    writtenPercent: parseNumberWithCommas(writtenMatch?.[1]),
  };
}

/**
 * Parse a 6-column Kraken2 or Kraken-style Bracken report:
 *   `<pct>\t<clade_frags>\t<taxon_frags>\t<rank>\t<taxid>\t<indented name>`
 */
export function parseKraken2Report(text: string): Kraken2Metrics | null {
  if (!text) return null;

  let unclassifiedPercent: number | undefined;
  let unclassifiedFragments: number | undefined;
  let classifiedPercent: number | undefined;
  let classifiedFragments: number | undefined;
  const domains: Kraken2TaxonSummary[] = [];
  const genera: Kraken2TaxonSummary[] = [];
  const species: Kraken2TaxonSummary[] = [];
  let validRows = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const cols = rawLine.split("\t");
    if (cols.length < 6) continue;

    const percent = parseNumberWithCommas(cols[0]);
    const cladeFragments = parseNumberWithCommas(cols[1]);
    const rank = cols[3].trim();
    const taxId = parseNumberWithCommas(cols[4]);
    const name = cols.slice(5).join("\t").trim();
    if (percent === undefined || cladeFragments === undefined || taxId === undefined || !name) {
      continue;
    }

    validRows += 1;
    if (rank === "U") {
      unclassifiedPercent = percent;
      unclassifiedFragments = cladeFragments;
    } else if (rank === "R") {
      classifiedPercent = percent;
      classifiedFragments = cladeFragments;
    } else if (rank === "D" || rank === "K") {
      domains.push({ percent, cladeFragments, rank, taxId, name });
    } else if (rank === "G") {
      genera.push({ percent, cladeFragments, rank, taxId, name });
    } else if (rank === "S") {
      species.push({ percent, cladeFragments, rank, taxId, name });
    }
  }

  if (validRows === 0) return null;

  const byPercentDesc = (a: Kraken2TaxonSummary, b: Kraken2TaxonSummary) => b.percent - a.percent;
  return {
    kind: "kraken2_report",
    unclassifiedPercent,
    unclassifiedFragments,
    classifiedPercent,
    classifiedFragments,
    topDomains: domains.sort(byPercentDesc).slice(0, 5),
    topGenera: genera.sort(byPercentDesc).slice(0, 5),
    topSpecies: species.sort(byPercentDesc).slice(0, 5),
  };
}

export function parseStepOutput(kind: OutputParserKind, text: string): ParsedOutputMetrics | null {
  if (kind === "fastqc_data") return parseFastqcData(text);
  if (kind === "cutadapt_report") return parseCutadaptReport(text);
  if (kind === "kraken2_report") return parseKraken2Report(text);
  return null;
}

export function summarizeMetrics(metrics: ParsedOutputMetrics): string {
  if (metrics.kind === "fastqc_data") {
    const parts: string[] = [];
    if (metrics.totalSequences !== undefined) {
      parts.push(`${metrics.totalSequences.toLocaleString("en-US")} reads`);
    }
    if (metrics.sequenceLength) parts.push(`len ${metrics.sequenceLength}`);
    parts.push(`${metrics.passCount} PASS / ${metrics.warnCount} WARN / ${metrics.failCount} FAIL`);
    return parts.join(", ");
  }
  if (metrics.kind === "cutadapt_report") {
    const parts: string[] = [];
    if (metrics.readsWithAdaptersPercent !== undefined) {
      parts.push(`${metrics.readsWithAdaptersPercent}% adapters`);
    } else if (metrics.read1WithAdapterPercent !== undefined) {
      parts.push(`R1 ${metrics.read1WithAdapterPercent}% adapters`);
    }
    if (metrics.qualityTrimmedPercent !== undefined) {
      parts.push(`${metrics.qualityTrimmedPercent}% quality-trimmed`);
    }
    if (metrics.writtenPercent !== undefined) {
      parts.push(`${metrics.writtenPercent}% written`);
    }
    return parts.join(", ") || "Cutadapt report parsed";
  }
  const parts: string[] = [];
  if (metrics.unclassifiedPercent !== undefined) {
    parts.push(`${metrics.unclassifiedPercent}% unclassified`);
  }
  if (metrics.topDomains.length > 0) {
    const domStr = metrics.topDomains
      .slice(0, 3)
      .map((d) => `${d.name} ${d.percent}%`)
      .join(", ");
    parts.push(domStr);
  }
  return parts.join("; ") || "Kraken2 report parsed";
}
