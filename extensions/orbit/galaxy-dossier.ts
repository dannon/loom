/**
 * Pure batch Wake-Up Dossier grouping, redaction, sanitization, omission
 * coalescing, and strict UTF-8 byte-budgeted rendering.
 *
 * Zero external imports, zero Node builtins, and zero Node-only globals so
 * Desktop, CLI, Web, and browser workers produce identical bounded dossiers.
 */

import type { QcParseResult } from "./galaxy-qc-parsers";

export const DOSSIER_BATCH_MAX_BYTES = 4096;

const MAX_OMISSIONS_RESERVE_BYTES = 900;
const MAX_SAMPLE_IDS = 3;
const MAX_GROUP_SAMPLE_JOBS = 6;
const MAX_GROUP_MESSAGES = 3;
const MAX_GROUP_INPUTS = 6;
const REDACTED = "[REDACTED]";

const textEncoder = new TextEncoder();

export interface FailureJobEvidence {
  jobId: string;
  toolId?: string;
  state: string;
  exitCode?: number | null;
  jobMessages?: Array<{
    desc?: string;
    code_desc?: string;
    error_level?: number;
    type?: string;
  }>;
  commandLine?: string | null;
  stderr?: string | null;
  stdout?: string | null;
  inputs?: Array<{
    name: string;
    id: string;
    ext?: string;
    dbkey?: string | null;
    fileSize?: number | null;
    state?: string;
  }>;
}

export interface FailureGroup {
  signature: string;
  toolId: string;
  exitCode: number | null;
  sampledCount: number;
  sampleJobIds: string[];
  jobMessages: string[];
  commandLine?: string;
  stderrTail?: string;
  stdoutTail?: string;
  sampleInputs: Array<{
    name: string;
    id: string;
    ext?: string;
    dbkey?: string | null;
    fileSize?: number | null;
    state?: string;
  }>;
}

export interface OutputInventoryItem {
  id: string;
  src: "hda" | "hdca";
  name?: string;
  ext?: string;
  state?: string;
  fileSize?: number | null;
  empty: boolean;
  hidden?: boolean;
  deleted?: boolean;
  collectionType?: string;
  elementCount?: number;
  elementErrorCount?: number;
  elementEmptyCount?: number;
}

export interface CoalescedOmission {
  scope: "job" | "output" | "qc" | "invocation" | "budget";
  reason: string;
  count: number;
  sampleIds?: string[];
}

export interface RunDossier {
  kind: "job" | "invocation";
  id: string;
  label: string;
  outcome: "completed" | "failed" | "failing" | "early_fail";
  totalFailedJobs?: number;
  sampledFailedJobs: number;
  invocationMessages?: string[];
  failureGroups: FailureGroup[];
  outputs: OutputInventoryItem[];
  emptyOutputIds: string[];
  nonOkOutputIds: string[];
  qcResults: Extract<QcParseResult, { status: "parsed" }>[];
  omissions: CoalescedOmission[];
}

export interface WakeUpDossierBatch {
  runs: RunDossier[];
  crossRunFailureGroups: FailureGroup[];
  totalFailedAcrossBatch: number;
  sampledFailedAcrossBatch: number;
  omissions: CoalescedOmission[];
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  // Binary search on UTF-16 code unit index, avoiding splitting surrogate pairs.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

/**
 * Redact common credentials across untrusted command lines, stderr, and stdout:
 * Bearer tokens, x-api-key headers/flags, basic-auth URLs, secret query params,
 * secret key=value / --flag value pairs, and common provider token prefixes.
 */
export function redactSecrets(
  text: string | null | undefined,
  maxChars?: number,
): string | undefined {
  if (text === null || text === undefined) return undefined;
  let out = String(text);
  if (!out) return undefined;

  // URL basic auth: https://user:pass@host
  out = out.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, `$1${REDACTED}$2`);
  // Authorization: Bearer <token> or standalone Bearer <token>
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);
  // x-api-key header / assignment / CLI option
  out = out.replace(/(x-api-key\s*[:=]\s*["']?)[^\s"'&,;]+(["']?)/gi, `$1${REDACTED}$2`);
  // URL query parameters like ?key=... or &api_key=...
  out = out.replace(
    /([?&](?:key|api[_-]?key|apikey|token|access[_-]?token|secret|password)=)[^&\s"'<>]+/gi,
    `$1${REDACTED}`,
  );
  // CLI flags with separate value: --api-key VALUE, --password VALUE, --token VALUE
  out = out.replace(
    /(--(?:api[_-]?key|apikey|x-api-key|auth[_-]?token|access[_-]?token|token|secret(?:[_-]?key)?|pass(?:word|wd)?)\s+)(["']?)[^\s"']+\2/gi,
    `$1$2${REDACTED}$2`,
  );
  // Key=value or key:value pairs for secret-looking names
  out = out.replace(
    /(\b(?:api[_-]?key|apikey|auth[_-]?token|access[_-]?token|token|secret(?:[_-]?key)?|pass(?:word|wd)?|key)\s*[:=]\s*)(["']?)[^\s"'&,;]+\2/gi,
    `$1$2${REDACTED}$2`,
  );
  // Common high-entropy token prefixes
  out = out.replace(
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g,
    REDACTED,
  );

  if (maxChars !== undefined && maxChars >= 0 && out.length > maxChars) {
    out = out.slice(0, maxChars);
  }
  return out;
}

const FOLLOW_UP_MARKER_RE = /\[Orbit\s+automatic\s+Galaxy\s+follow-up\]/gi;
const TRIPLE_BACKTICK_RE = /`{3,}/g;

/**
 * Strip ANSI escape codes and control characters, neutralize triple backticks
 * and `[Orbit automatic Galaxy follow-up]` prompt-injection markers (even inside
 * multiline stderr tails), and optionally collapse to a single line or char cap.
 */
export function sanitizeDossierBlock(
  text: string,
  opts?: { singleLine?: boolean; maxChars?: number },
): string {
  const singleLine = opts?.singleLine === true;
  let stripped = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Strip ANSI CSI (ESC [ ... final) and OSC (ESC ] ... BEL/ST) sequences.
    if (code === 0x1b) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i++;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && text.charCodeAt(i + 1) === 0x5c) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      continue;
    }
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) continue;
      stripped += singleLine ? " " : "\n";
      continue;
    }
    if (code === 0x0a) {
      stripped += singleLine ? " " : "\n";
      continue;
    }
    if (code === 0x09) {
      stripped += " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    stripped += text[i];
  }

  let out = stripped
    .replace(TRIPLE_BACKTICK_RE, "'''")
    .replace(FOLLOW_UP_MARKER_RE, "(Orbit automatic Galaxy follow-up)");

  if (singleLine) {
    out = out.replace(/\s+/g, " ").trim();
  } else {
    out = out
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  }

  if (opts?.maxChars !== undefined && opts.maxChars >= 0 && out.length > opts.maxChars) {
    out = out.slice(0, opts.maxChars).trimEnd();
  }
  return out;
}

const STRONG_ERROR_RE =
  /\b(?:error|exception|fatal|fail(?:ed|ure)?|killed|oom|out of memory|segmentation fault|sigsegv|sigkill|cannot|could not|no such file|not found|invalid|missing|corrupt|truncated|mismatch|denied|refused|abort(?:ed)?|assert(?:ion)?|panic|keyerror|valueerror|runtimeerror|memoryerror|oserror|ioerror|filenotfounderror)\b/i;

const GENERIC_BANNER_RE =
  /^(?:[-=*_#~+:\s]+|traceback \(most recent call last\):?|during handling of the above exception.*|command exited with.*|exited with (?:code|status).*|\d+(?:\.\d+)?%\s*.*|\[[#=.\-\s]+\].*|[A-Za-z0-9_.-]+\s+v?\d+\.\d+(?:\.\d+)?[A-Za-z0-9_.-]*\s*|(?:loading|initializing|starting|running|processing|completed|done|elapsed|info:|note:|citation|copyright|usage:).*)$/i;

function isBannerLine(line: string): boolean {
  if (!line) return true;
  if (STRONG_ERROR_RE.test(line)) return false;
  return GENERIC_BANNER_RE.test(line);
}

function normalizeErrorSignatureLine(line: string): string {
  return line
    .replace(
      /\/(?:tmp|var|galaxy|corral|scratch|data|work|home|mnt|opt|usr)\/[^\s'",:;)]+/gi,
      "<path>",
    )
    .replace(/\bdataset_\d+\.dat\b/gi, "<dataset>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\b\d{4,}\b/g, "<N>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function extractTail(
  text: string | undefined,
  maxLines: number,
  maxChars: number,
): string | undefined {
  if (!text) return undefined;
  const sanitized = sanitizeDossierBlock(text);
  if (!sanitized) return undefined;
  const nonEmpty = sanitized.split("\n").filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return undefined;
  let tail = nonEmpty.slice(-maxLines).join("\n");
  if (tail.length > maxChars) {
    tail = tail.slice(tail.length - maxChars).trimStart();
  }
  return tail || undefined;
}

function pickMeaningfulErrorLine(
  stderr: string | undefined,
  jobMessages: string[],
  stdout: string | undefined,
  exitCode: number | null,
  state: string,
): string {
  if (stderr) {
    const lines = stderr
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (STRONG_ERROR_RE.test(lines[i])) return lines[i];
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!isBannerLine(lines[i])) return lines[i];
    }
    if (lines.length > 0) return lines[lines.length - 1];
  }
  if (jobMessages.length > 0) return jobMessages[0];
  if (stdout) {
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (STRONG_ERROR_RE.test(lines[i])) return lines[i];
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!isBannerLine(lines[i])) return lines[i];
    }
  }
  return `exit=${exitCode ?? "null"} state=${state}`;
}

/**
 * Group inspected failed jobs by normalized root-cause signature + toolId + exitCode.
 * Tracks `sampledCount` strictly over the provided evidence (never claiming unsampled jobs match).
 */
export function groupFailedJobs(jobs: readonly FailureJobEvidence[]): FailureGroup[] {
  const bySignature = new Map<string, FailureGroup>();

  for (const job of jobs) {
    const toolId = sanitizeDossierBlock(job.toolId || "unknown_tool", {
      singleLine: true,
      maxChars: 80,
    });
    const exitCode = typeof job.exitCode === "number" ? job.exitCode : null;

    const jobMessages: string[] = [];
    for (const msg of job.jobMessages ?? []) {
      const raw = msg.desc || msg.code_desc;
      if (!raw) continue;
      const redacted = redactSecrets(raw, 200);
      if (!redacted) continue;
      const clean = sanitizeDossierBlock(redacted, { singleLine: true, maxChars: 160 });
      if (clean && !jobMessages.includes(clean) && jobMessages.length < MAX_GROUP_MESSAGES) {
        jobMessages.push(clean);
      }
    }

    const redactedCmd = redactSecrets(job.commandLine, 240);
    const commandLine = redactedCmd
      ? sanitizeDossierBlock(redactedCmd, { singleLine: true, maxChars: 180 })
      : undefined;

    const redactedStderr = redactSecrets(job.stderr);
    const redactedStdout = redactSecrets(job.stdout);
    const stderrTail = extractTail(redactedStderr, 6, 320);
    const stdoutTail = extractTail(redactedStdout, 4, 200);

    const errLine = pickMeaningfulErrorLine(
      stderrTail,
      jobMessages,
      stdoutTail,
      exitCode,
      job.state,
    );
    const normalizedLine = normalizeErrorSignatureLine(errLine);
    const signature = `${toolId}|exit=${exitCode ?? "null"}|${normalizedLine}`;

    const existing = bySignature.get(signature);
    if (existing) {
      existing.sampledCount++;
      if (
        !existing.sampleJobIds.includes(job.jobId) &&
        existing.sampleJobIds.length < MAX_GROUP_SAMPLE_JOBS
      ) {
        existing.sampleJobIds.push(job.jobId);
      }
      for (const m of jobMessages) {
        if (!existing.jobMessages.includes(m) && existing.jobMessages.length < MAX_GROUP_MESSAGES) {
          existing.jobMessages.push(m);
        }
      }
      if (!existing.commandLine && commandLine) existing.commandLine = commandLine;
      if (!existing.stderrTail && stderrTail) existing.stderrTail = stderrTail;
      if (!existing.stdoutTail && stdoutTail) existing.stdoutTail = stdoutTail;
    } else {
      const sampleInputs = (job.inputs ?? []).slice(0, MAX_GROUP_INPUTS).map((inp) => ({
        name: sanitizeDossierBlock(inp.name, { singleLine: true, maxChars: 48 }),
        id: inp.id,
        ...(inp.ext
          ? { ext: sanitizeDossierBlock(inp.ext, { singleLine: true, maxChars: 24 }) }
          : {}),
        ...(inp.dbkey !== undefined ? { dbkey: inp.dbkey } : {}),
        ...(inp.fileSize !== undefined ? { fileSize: inp.fileSize } : {}),
        ...(inp.state ? { state: inp.state } : {}),
      }));
      bySignature.set(signature, {
        signature,
        toolId,
        exitCode,
        sampledCount: 1,
        sampleJobIds: [job.jobId],
        jobMessages,
        ...(commandLine ? { commandLine } : {}),
        ...(stderrTail ? { stderrTail } : {}),
        ...(stdoutTail ? { stdoutTail } : {}),
        sampleInputs,
      });
    }
  }

  return [...bySignature.values()].sort(
    (a, b) =>
      b.sampledCount - a.sampledCount ||
      a.toolId.localeCompare(b.toolId) ||
      a.signature.localeCompare(b.signature),
  );
}

const SCOPE_ORDER: Record<CoalescedOmission["scope"], number> = {
  budget: 0,
  job: 1,
  invocation: 2,
  qc: 3,
  output: 4,
};

/**
 * Coalesce identical `(scope, reason)` omissions into bounded entries with
 * aggregated `count` and up to 3 `sampleIds` so omissions never overflow budget.
 */
export function coalesceOmissions(
  raw: ReadonlyArray<{
    scope: CoalescedOmission["scope"];
    reason: string;
    id?: string;
    count?: number;
    sampleIds?: string[];
  }>,
): CoalescedOmission[] {
  const map = new Map<string, CoalescedOmission>();
  for (const item of raw) {
    const cleanReason = sanitizeDossierBlock(item.reason, { singleLine: true, maxChars: 64 });
    if (!cleanReason) continue;
    const key = `${item.scope}:${cleanReason}`;
    const addCount = typeof item.count === "number" && item.count > 0 ? Math.floor(item.count) : 1;
    let entry = map.get(key);
    if (!entry) {
      entry = { scope: item.scope, reason: cleanReason, count: 0 };
      map.set(key, entry);
    }
    entry.count += addCount;
    const candidateIds: string[] = [];
    if (item.id) candidateIds.push(item.id);
    if (item.sampleIds) candidateIds.push(...item.sampleIds);
    for (const rawId of candidateIds) {
      const cleanId = sanitizeDossierBlock(rawId, { singleLine: true, maxChars: 48 });
      if (!cleanId) continue;
      if (!entry.sampleIds) entry.sampleIds = [];
      if (!entry.sampleIds.includes(cleanId) && entry.sampleIds.length < MAX_SAMPLE_IDS) {
        entry.sampleIds.push(cleanId);
      }
    }
  }

  return [...map.values()].sort(
    (a, b) =>
      SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] ||
      b.count - a.count ||
      a.reason.localeCompare(b.reason),
  );
}

/**
 * Aggregate per-run dossiers into a single batch dossier, separating total failed
 * job counts from sampled counts and coalescing omissions across all runs.
 */
export function buildWakeUpDossierBatch(runs: RunDossier[]): WakeUpDossierBatch {
  const mergedGroups = new Map<string, FailureGroup>();
  let totalFailedAcrossBatch = 0;
  let sampledFailedAcrossBatch = 0;
  const rawOmissions: Array<{
    scope: CoalescedOmission["scope"];
    reason: string;
    count: number;
    sampleIds?: string[];
  }> = [];

  for (const run of runs) {
    const sampled = Math.max(0, run.sampledFailedJobs);
    const total = Math.max(sampled, run.totalFailedJobs ?? sampled);
    totalFailedAcrossBatch += total;
    sampledFailedAcrossBatch += sampled;

    for (const g of run.failureGroups) {
      const existing = mergedGroups.get(g.signature);
      if (existing) {
        existing.sampledCount += g.sampledCount;
        for (const id of g.sampleJobIds) {
          if (
            !existing.sampleJobIds.includes(id) &&
            existing.sampleJobIds.length < MAX_GROUP_SAMPLE_JOBS
          ) {
            existing.sampleJobIds.push(id);
          }
        }
        for (const m of g.jobMessages) {
          if (
            !existing.jobMessages.includes(m) &&
            existing.jobMessages.length < MAX_GROUP_MESSAGES
          ) {
            existing.jobMessages.push(m);
          }
        }
        if (!existing.commandLine && g.commandLine) existing.commandLine = g.commandLine;
        if (!existing.stderrTail && g.stderrTail) existing.stderrTail = g.stderrTail;
        if (!existing.stdoutTail && g.stdoutTail) existing.stdoutTail = g.stdoutTail;
      } else {
        mergedGroups.set(g.signature, {
          ...g,
          sampleJobIds: [...g.sampleJobIds.slice(0, MAX_GROUP_SAMPLE_JOBS)],
          jobMessages: [...g.jobMessages.slice(0, MAX_GROUP_MESSAGES)],
          sampleInputs: [...g.sampleInputs.slice(0, MAX_GROUP_INPUTS)],
        });
      }
    }

    for (const o of run.omissions) {
      rawOmissions.push({
        scope: o.scope,
        reason: o.reason,
        count: o.count,
        sampleIds: o.sampleIds,
      });
    }
  }

  const crossRunFailureGroups = [...mergedGroups.values()].sort(
    (a, b) =>
      b.sampledCount - a.sampledCount ||
      a.toolId.localeCompare(b.toolId) ||
      a.signature.localeCompare(b.signature),
  );

  return {
    runs,
    crossRunFailureGroups,
    totalFailedAcrossBatch,
    sampledFailedAcrossBatch,
    omissions: coalesceOmissions(rawOmissions),
  };
}

function formatOmissionLine(o: CoalescedOmission): string {
  const samplePart =
    o.sampleIds && o.sampleIds.length > 0 ? `, e.g. ${o.sampleIds.join(", ")}` : "";
  return `- [${o.scope}] ${o.reason} (${o.count}${samplePart})`;
}

function renderOmissionsBlock(
  omissions: readonly CoalescedOmission[],
  reserveCapBytes: number,
): string {
  if (omissions.length === 0) return "";
  const lines: string[] = ["Omissions (not inspected):"];
  let used = utf8ByteLength(lines[0]);
  let overflowCount = 0;

  const remainingCounts = new Array<number>(omissions.length + 1).fill(0);
  for (let i = omissions.length - 1; i >= 0; i--) {
    remainingCounts[i] = remainingCounts[i + 1] + omissions[i].count;
  }

  for (let i = 0; i < omissions.length; i++) {
    const line = formatOmissionLine(omissions[i]);
    const lineBytes = utf8ByteLength("\n" + line);
    const worstCaseOverflow = overflowCount + remainingCounts[i + 1];
    // Compute the exact worst-case overflow marker length dynamically so the
    // aggregate marker always fits and omissions can never be silently dropped.
    const moreReserve =
      worstCaseOverflow > 0
        ? utf8ByteLength(`\n- [budget] additional_omissions_coalesced (${worstCaseOverflow})`)
        : 0;
    if (used + lineBytes + moreReserve <= reserveCapBytes) {
      lines.push(line);
      used += lineBytes;
    } else {
      overflowCount += omissions[i].count;
    }
  }
  if (overflowCount > 0) {
    const extra = `- [budget] additional_omissions_coalesced (${overflowCount})`;
    if (used + utf8ByteLength("\n" + extra) <= reserveCapBytes) {
      lines.push(extra);
    } else {
      const compact = `- [budget] omitted (${overflowCount})`;
      if (used + utf8ByteLength("\n" + compact) <= reserveCapBytes) {
        lines.push(compact);
      }
    }
  }
  return lines.join("\n");
}

function formatFailureGroupBlock(g: FailureGroup): string {
  const exitText = g.exitCode !== null ? `exit=${g.exitCode}` : "exit=unknown";
  const idsText = g.sampleJobIds.length > 0 ? ` jobs=[${g.sampleJobIds.join(", ")}]` : "";
  const lines: string[] = [`- ${g.toolId} (${exitText}, sampled=${g.sampledCount}${idsText})`];
  if (g.jobMessages.length > 0) {
    lines.push(`  messages: ${g.jobMessages.join(" | ")}`);
  }
  if (g.commandLine) {
    lines.push(`  cmd: ${g.commandLine}`);
  }
  if (g.stderrTail) {
    const indented = g.stderrTail
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n");
    lines.push(`  stderr:\n${indented}`);
  } else if (g.stdoutTail) {
    const indented = g.stdoutTail
      .split("\n")
      .map((l) => `    ${l}`)
      .join("\n");
    lines.push(`  stdout:\n${indented}`);
  }
  if (g.sampleInputs.length > 0) {
    const inpText = g.sampleInputs
      .map(
        (i) =>
          `${i.name}=${i.id}${i.ext ? `(${i.ext})` : ""}${i.state && i.state !== "ok" ? `[${i.state}]` : ""}`,
      )
      .join(", ");
    lines.push(`  inputs: ${inpText}`);
  }
  return lines.join("\n");
}

function formatQcLine(qc: Extract<QcParseResult, { status: "parsed" }>): string {
  const metrics = Object.entries(qc.summary)
    .slice(0, 6)
    .map(
      ([k, v]) =>
        `${sanitizeDossierBlock(k, { singleLine: true, maxChars: 80 })}=${sanitizeDossierBlock(String(v), { singleLine: true, maxChars: 80 })}`,
    )
    .join(", ");
  const flagsPart =
    qc.flags.length > 0
      ? ` flags=[${qc.flags
          .slice(0, 4)
          .map(
            (f) =>
              `${f.severity.toUpperCase()}:${sanitizeDossierBlock(f.metric, { singleLine: true, maxChars: 80 })}`,
          )
          .join(", ")}${qc.flags.length > 4 ? ` +${qc.flags.length - 4}` : ""}]`
      : " flags=none";
  const tags: string[] = [];
  if (qc.truncated) tags.push("TRUNCATED");
  if (qc.rowCapReached) tags.push("ROW_CAP");
  const tagPart = tags.length > 0 ? ` [${tags.join(",")}]` : "";
  const safeId = sanitizeDossierBlock(qc.datasetId, { singleLine: true, maxChars: 64 });
  return `- ${qc.parserId} (${safeId})${tagPart}: ${metrics}${flagsPart}`;
}

function formatOutputLine(o: OutputInventoryItem): string {
  const name = o.name ? sanitizeDossierBlock(o.name, { singleLine: true, maxChars: 48 }) : o.id;
  const sizePart =
    o.src === "hdca"
      ? `type=${o.collectionType ?? "?"} elements=${o.elementCount ?? "?"}${o.elementErrorCount ? ` err=${o.elementErrorCount}` : ""}${o.elementEmptyCount ? ` empty=${o.elementEmptyCount}` : ""}`
      : `size=${o.fileSize ?? "?"}B`;
  const flags: string[] = [];
  if (o.empty) flags.push("EMPTY");
  if (o.state && o.state !== "ok") flags.push(`state=${o.state}`);
  if (o.deleted) flags.push("DELETED");
  if (o.hidden) flags.push("hidden");
  const flagPart = flags.length > 0 ? ` [${flags.join(",")}]` : "";
  return `- ${o.src}:${o.id} "${name}" ext=${o.ext ?? "?"} ${sizePart}${flagPart}`;
}

/**
 * Render a batch Wake-Up Dossier within a strict UTF-8 byte budget (`<= maxBytes`).
 *
 * Priority order:
 *  1. Header + reserved coalesced omissions (capped <= 900 B so omissions never get dropped
 *     and never starve failures)
 *  2. Failures + totalFailed vs sampledCount + invocationMessages
 *  3. Empty/non-OK output flags + parsed QC summaries/flags
 *  4. Output inventory rows (whole-record truncation with coalesced budget omission)
 */
export function renderWakeUpDossierBatch(
  batch: WakeUpDossierBatch,
  maxBytes = DOSSIER_BATCH_MAX_BYTES,
): string {
  const budget = Math.max(0, Math.floor(maxBytes));
  if (budget === 0) return "";

  const headerParts: string[] = [`[Wake-Up Dossier] runs=${batch.runs.length}`];
  if (batch.totalFailedAcrossBatch > 0) {
    headerParts.push(
      `failures: ${batch.sampledFailedAcrossBatch} sampled of ${batch.totalFailedAcrossBatch} failed`,
    );
  }
  const header = headerParts.join(" | ");

  // Collect invocation messages, empty/non-ok output IDs, QC results, and outputs across runs.
  const invocationMessages: string[] = [];
  const emptyOutputIds: string[] = [];
  const nonOkOutputIds: string[] = [];
  const qcResults: Extract<QcParseResult, { status: "parsed" }>[] = [];
  const outputs: OutputInventoryItem[] = [];
  const seenOutputs = new Set<string>();

  for (const run of batch.runs) {
    for (const msg of run.invocationMessages ?? []) {
      const redacted = redactSecrets(msg, 200);
      if (!redacted) continue;
      const clean = sanitizeDossierBlock(redacted, { singleLine: true, maxChars: 160 });
      const formatted = clean ? `${run.id}: ${clean}` : "";
      if (formatted && !invocationMessages.includes(formatted)) {
        invocationMessages.push(formatted);
      }
    }
    for (const id of run.emptyOutputIds) {
      if (!emptyOutputIds.includes(id)) emptyOutputIds.push(id);
    }
    for (const id of run.nonOkOutputIds) {
      if (!nonOkOutputIds.includes(id)) nonOkOutputIds.push(id);
    }
    for (const qc of run.qcResults) qcResults.push(qc);
    for (const out of run.outputs) {
      const key = `${out.src}:${out.id}`;
      if (!seenOutputs.has(key)) {
        seenOutputs.add(key);
        outputs.push(out);
      }
    }
  }

  // Reserve omission space upfront so omissions always survive tight budgets without starving failures.
  const omissionReserveCap = Math.min(
    MAX_OMISSIONS_RESERVE_BYTES,
    Math.max(120, Math.floor(budget * 0.35)),
  );
  const baseOmissionsBlock = renderOmissionsBlock(batch.omissions, omissionReserveCap);
  // Extra reserve in case body truncation appends a single budget omission line.
  const budgetLineMargin = 58;
  const reservedOmissionBytes =
    baseOmissionsBlock.length > 0
      ? Math.min(omissionReserveCap, utf8ByteLength("\n" + baseOmissionsBlock) + budgetLineMargin)
      : Math.min(omissionReserveCap, 96);

  const bodyBudget = Math.max(0, budget - utf8ByteLength(header) - reservedOmissionBytes);
  const bodySections: string[] = [];
  let bodyUsed = 0;
  let droppedRecords = 0;

  const tryAppendLine = (line: string): boolean => {
    const cost = utf8ByteLength((bodySections.length > 0 ? "\n" : "") + line);
    if (bodyUsed + cost > bodyBudget) return false;
    bodySections.push(line);
    bodyUsed += cost;
    return true;
  };

  // Priority 2: Invocation messages + Failure groups
  if (invocationMessages.length > 0) {
    if (tryAppendLine("Invocation messages:")) {
      for (const msg of invocationMessages) {
        if (!tryAppendLine(`- ${msg}`)) droppedRecords++;
      }
    } else {
      droppedRecords += invocationMessages.length;
    }
  }

  if (batch.crossRunFailureGroups.length > 0) {
    const failHeader =
      batch.totalFailedAcrossBatch > batch.sampledFailedAcrossBatch
        ? `Failures (${batch.sampledFailedAcrossBatch} sampled of ${batch.totalFailedAcrossBatch} failed; unsampled jobs not inspected):`
        : `Failures (${batch.sampledFailedAcrossBatch} sampled):`;
    if (tryAppendLine(failHeader)) {
      for (const group of batch.crossRunFailureGroups) {
        const fullBlock = formatFailureGroupBlock(group);
        if (tryAppendLine(fullBlock)) continue;
        // Fallback: compact 1-line summary of the failure group before dropping it.
        const compact = `- ${group.toolId} (exit=${group.exitCode ?? "?"}, sampled=${group.sampledCount}, jobs=[${group.sampleJobIds.slice(0, 2).join(",")}])`;
        if (!tryAppendLine(compact)) droppedRecords++;
      }
    } else {
      droppedRecords += batch.crossRunFailureGroups.length;
    }
  }

  // Priority 3: Empty / non-OK output flags + parsed QC summaries
  if (emptyOutputIds.length > 0) {
    const line = `Empty outputs (0 bytes): ${emptyOutputIds.slice(0, 10).join(", ")}${emptyOutputIds.length > 10 ? ` (+${emptyOutputIds.length - 10} more)` : ""}`;
    if (!tryAppendLine(line)) droppedRecords++;
  }
  if (nonOkOutputIds.length > 0) {
    const line = `Non-OK outputs: ${nonOkOutputIds.slice(0, 10).join(", ")}${nonOkOutputIds.length > 10 ? ` (+${nonOkOutputIds.length - 10} more)` : ""}`;
    if (!tryAppendLine(line)) droppedRecords++;
  }

  if (qcResults.length > 0) {
    if (tryAppendLine("QC summaries:")) {
      for (const qc of qcResults) {
        if (!tryAppendLine(formatQcLine(qc))) droppedRecords++;
      }
    } else {
      droppedRecords += qcResults.length;
    }
  }

  // Priority 4: Output inventory (whole-record truncation)
  if (outputs.length > 0) {
    if (tryAppendLine("Outputs:")) {
      for (const out of outputs) {
        if (!tryAppendLine(formatOutputLine(out))) droppedRecords++;
      }
    } else {
      droppedRecords += outputs.length;
    }
  }

  const finalOmissions =
    droppedRecords > 0
      ? coalesceOmissions([
          ...batch.omissions,
          { scope: "budget", reason: "dossier_budget_truncated", count: droppedRecords },
        ])
      : batch.omissions;

  const parts: string[] = [header];
  if (bodySections.length > 0) parts.push(bodySections.join("\n"));

  const usedSoFar = utf8ByteLength(parts.join("\n"));
  const remainingForOmissions = Math.max(0, budget - usedSoFar - 1);
  if (finalOmissions.length > 0 && remainingForOmissions > 0) {
    const omissionsText = renderOmissionsBlock(
      finalOmissions,
      Math.min(MAX_OMISSIONS_RESERVE_BYTES, remainingForOmissions),
    );
    if (omissionsText) parts.push(omissionsText);
  }

  const rendered = parts.join("\n");
  return utf8ByteLength(rendered) <= budget ? rendered : truncateUtf8(rendered, budget);
}
