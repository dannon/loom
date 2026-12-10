/**
 * Stateless, `toolCallId`-keyed batched clearing of stale read-only tool results (#660).
 *
 * Pure function of `(messages, contextWindowTokens)` with zero mutable watermarks so it
 * behaves identically across compaction, branch switches, and session resume. Zero Pi
 * imports, zero Node builtins, and zero Node-only globals (browser-safe).
 */

import { utf8ByteLength } from "../../shared/truncate-middle.js";
import { GALAXY_OUTPUT_MARKER, MCP_OUTPUT_MARKER } from "./galaxy-output";
import { isCompactContextWindow } from "./galaxy-tool-exposure";

const MIN_CLEARABLE_BYTES = 600;
const MAX_ID_STUBS = 6;

export interface StaleResultThresholds {
  triggerBytes: number;
  batchBytes: number;
  keepRecent: number;
}

export interface ClearStaleToolResultsOptions {
  contextWindowTokens?: number;
  activeOutputIds?: ReadonlySet<string>;
  /** Tools explicitly declaring `annotations.readOnlyHint === true`. */
  readOnlyTools?: ReadonlySet<string>;
  /** Tools explicitly declaring `annotations.readOnlyHint === false` (never cleared). */
  nonReadOnlyTools?: ReadonlySet<string>;
}

export interface MessageLike {
  role: string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  content?: unknown;
}

export interface ClearStaleToolResultsResult<T extends MessageLike> {
  messages: T[];
  clearedToolCallIds: string[];
  bytesSaved: number;
}

/** Read-only Galaxy and Orbit tools whose older results can be safely replaced with ID stubs. */
const CLEARABLE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // Read-only Galaxy ops
  "get_histories",
  "list_history_ids",
  "get_history_details",
  "get_history_contents",
  "get_dataset_details",
  "get_collection_details",
  "list_workflows",
  "get_workflow_details",
  "get_workflow_input_template",
  "get_tool_details",
  "get_tool_input_template",
  "search_tools_by_name",
  "search_tools_by_keywords",
  "get_tool_panel",
  "get_tool_citations",
  "get_tool_run_examples",
  "get_invocations",
  "list_jobs",
  "get_job_details",
  "get_job_logs",
  "get_iwc_workflows",
  "get_iwc_workflow_details",
  "search_iwc_workflows",
  "recommend_iwc_workflows",
  "list_user_tools",
  "get_user_tool",
  "list_pages",
  "get_page",
  "list_page_revisions",
  "get_page_revision",
  "get_server_info",
  "get_user",
  "recommend_biocontainer",
  // Read-only Orbit, search, and builtin inspection tools
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "fetch_content",
  "get_search_content",
  "gtn_search",
  "gtn_fetch",
  "ena_runs",
  "skills_fetch",
  "lessons_search",
  "dashboard_read",
  "galaxy_invocation_check_all",
  "galaxy_invocation_check_one",
  "galaxy_read_output",
  "mcp_read_output",
]);

export function staleResultThresholds(contextWindowTokens?: number): StaleResultThresholds {
  if (isCompactContextWindow(contextWindowTokens)) {
    return {
      triggerBytes: 3_500 * 4,
      batchBytes: 2_000 * 4,
      keepRecent: 2,
    };
  }
  return {
    triggerBytes: 6_000 * 4,
    batchBytes: 4_000 * 4,
    keepRecent: 4,
  };
}

export function isClearableReadOnlyTool(
  toolName: string | undefined,
  readOnlyTools?: ReadonlySet<string>,
  nonReadOnlyTools?: ReadonlySet<string>,
): boolean {
  if (!toolName) return false;
  if (nonReadOnlyTools?.has(toolName)) return false;
  if (readOnlyTools?.has(toolName)) return true;
  const bare = toolName.startsWith("mcp__galaxy__")
    ? toolName.slice("mcp__galaxy__".length)
    : toolName;
  if (nonReadOnlyTools?.has(bare)) return false;
  if (readOnlyTools?.has(bare)) return true;
  if (CLEARABLE_READ_ONLY_TOOLS.has(bare)) return true;
  if (
    bare.startsWith("brc-analytics_") ||
    bare.startsWith("mcp__brc_analytics__") ||
    bare.startsWith("mcp__brc-analytics__")
  ) {
    return true;
  }
  return false;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function nonTextBlocks(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (part) => !(part && typeof part === "object" && (part as { type?: unknown }).type === "text"),
  );
}

function isOutputReaderTool(toolName: string | undefined): boolean {
  return toolName === "galaxy_read_output" || toolName === "mcp_read_output";
}

function extractSpillOutputId(text: string): string | undefined {
  if (!text.includes(GALAXY_OUTPUT_MARKER) && !text.includes(MCP_OUTPUT_MARKER)) {
    return undefined;
  }
  const match = /\boutputId\s+"([^\s"\n]{1,128})"/.exec(text);
  return match?.[1];
}

function firstTextBlock(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      return (part as { text: string }).text;
    }
  }
  return "";
}

function parseLeadingJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed.trimEnd());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    // Trailing appended hints (e.g. `\n\n[loom] ...`) sit after the closing `}`.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(trimmed.slice(0, i + 1));
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : undefined;
          } catch {
            return undefined;
          }
        }
      }
    }
    return undefined;
  }
}

function extractReaderOutputId(text: string, parsed?: Record<string, unknown>): string | undefined {
  const obj = parsed ?? parseLeadingJsonObject(text);
  if (typeof obj?.outputId === "string" && obj.outputId.length > 0) {
    return obj.outputId;
  }
  const match = /"outputId"\s*:\s*"([^\s"\n]{1,128})"/.exec(text);
  return match?.[1];
}

/**
 * Whether an output-reader result still has more pages in its own top-level page envelope.
 * Checks top-level JSON first so nested `galaxyPage.nextOffset` on `user_tool_catalog`
 * responses does not false-positive when the top-level `nextOffset` is `null`.
 */
function hasPendingNextOffset(text: string, parsed?: Record<string, unknown>): boolean {
  const obj = parsed ?? parseLeadingJsonObject(text);
  if (obj && Object.prototype.hasOwnProperty.call(obj, "nextOffset")) {
    return typeof obj.nextOffset === "number";
  }
  return /"nextOffset"\s*:\s*\d+/.test(text);
}

/**
 * Extract up to 6 unique Galaxy/output identifier stubs from a cleared result so
 * IDs remain visible to the model even after bulky JSON bodies are removed.
 */
export function extractCompactIdStubs(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (label: string, value: string) => {
    const entry = `${label}=${value}`;
    if (seen.has(entry) || out.length >= MAX_ID_STUBS) return;
    seen.add(entry);
    out.push(entry);
  };

  // Preserve recovery outputId first so spill footers are never evicted by earlier fields.
  const spillId = extractSpillOutputId(text);
  if (spillId) push("outputId", spillId);

  const kvRe =
    /(?:["'])?(history_id|dataset_id|job_id|invocation_id|workflow_id|stored_workflow_id|collection_id|tool_id|outputId)(?:["'])?\s*[:=]\s*["']([^"'\s,}\]]{2,160})["']/g;
  let m: RegExpExecArray | null;
  while ((m = kvRe.exec(text)) !== null && out.length < MAX_ID_STUBS) {
    push(m[1], m[2]);
  }

  // Real Galaxy list/content envelopes (get_history_contents, get_histories, list_jobs,
  // list_workflows) return primary identifiers under bare `"id"`. Capture Galaxy-shaped IDs
  // (>=8 hex/slug chars) when room remains in the stub list.
  if (out.length < MAX_ID_STUBS) {
    const bareIdRe = /"id"\s*:\s*"([A-Za-z0-9._:/-]{8,128})"/g;
    while ((m = bareIdRe.exec(text)) !== null && out.length < MAX_ID_STUBS) {
      push("id", m[1]);
    }
  }

  return out;
}

interface ReaderPagingInfo {
  outputId: string;
  streamKey: string;
  pending: boolean;
}

function readerPagingInfo(content: unknown, fallbackText: string): ReaderPagingInfo | undefined {
  const lead = firstTextBlock(content) || fallbackText;
  const parsed = parseLeadingJsonObject(lead);
  const outputId = extractReaderOutputId(lead, parsed);
  if (!outputId) return undefined;
  const pointer = typeof parsed?.pointer === "string" ? parsed.pointer : "";
  const type = typeof parsed?.type === "string" ? parsed.type : "";
  return {
    outputId,
    streamKey: `${outputId}\0${pointer}\0${type}`,
    pending: hasPendingNextOffset(lead, parsed),
  };
}

interface CandidateEntry {
  index: number;
  toolCallId: string;
  toolName: string;
  text: string;
  bytes: number;
  exempt: boolean;
}

interface CandidateScan {
  candidates: CandidateEntry[];
  totalCandidateBytes: number;
  transitionIndices: number[];
}

function scanCandidates<T extends MessageLike>(
  messages: readonly T[],
  keepRecent: number,
  explicitActive: ReadonlySet<string>,
  readOnlyTools?: ReadonlySet<string>,
  nonReadOnlyTools?: ReadonlySet<string>,
): CandidateScan {
  const toolResultIndices: number[] = [];
  const consumedOutputIds = new Set<string>();
  const lastNullIndexByStream = new Map<string, number>();
  const pendingFirstByStream = new Map<string, number>();
  const pagingByIndex = new Map<number, ReaderPagingInfo>();
  const textByIndex = new Map<number, string>();
  const transitionSet = new Set<number>();
  const readerEvents: Array<{ index: number; info: ReaderPagingInfo; firstConsume: boolean }> = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "toolResult") continue;
    toolResultIndices.push(i);
    const text = messageText(msg.content);
    textByIndex.set(i, text);
    if (isOutputReaderTool(msg.toolName) && msg.isError !== true) {
      const info = readerPagingInfo(msg.content, text);
      if (info) {
        pagingByIndex.set(i, info);
        const firstConsume = !consumedOutputIds.has(info.outputId);
        consumedOutputIds.add(info.outputId);
        readerEvents.push({ index: i, info, firstConsume });
        if (info.pending) {
          if (!pendingFirstByStream.has(info.streamKey)) {
            pendingFirstByStream.set(info.streamKey, i);
          }
        } else {
          lastNullIndexByStream.set(info.streamKey, i);
          const firstPending = pendingFirstByStream.get(info.streamKey);
          if (firstPending !== undefined && firstPending < i) {
            transitionSet.add(i);
            pendingFirstByStream.delete(info.streamKey);
          }
        }
      }
    }
  }

  const protectedStart = Math.max(0, toolResultIndices.length - keepRecent);
  const protectedIndices = new Set(toolResultIndices.slice(protectedStart));
  const candidates: CandidateEntry[] = [];
  const spillFirstIndex = new Map<string, number>();
  let totalCandidateBytes = 0;

  for (const index of toolResultIndices) {
    if (protectedIndices.has(index)) continue;
    const msg = messages[index];
    if (msg.isError === true) continue;
    if (!isClearableReadOnlyTool(msg.toolName, readOnlyTools, nonReadOnlyTools)) continue;

    const text = textByIndex.get(index) ?? "";
    const bytes = utf8ByteLength(text);
    if (bytes < MIN_CLEARABLE_BYTES) continue;

    let exempt = false;
    const spillId = extractSpillOutputId(text);
    if (spillId) {
      if (!spillFirstIndex.has(spillId)) spillFirstIndex.set(spillId, index);
      if (explicitActive.has(spillId) || !consumedOutputIds.has(spillId)) {
        exempt = true;
      }
    }

    if (!exempt && isOutputReaderTool(msg.toolName)) {
      const info = pagingByIndex.get(index);
      if (info) {
        const lastNull = lastNullIndexByStream.get(info.streamKey);
        const isActivePage = info.pending && (lastNull === undefined || index > lastNull);
        if (explicitActive.has(info.outputId) || isActivePage) {
          exempt = true;
        }
      }
    }

    candidates.push({
      index,
      toolCallId: msg.toolCallId ?? `idx_${index}`,
      toolName: msg.toolName ?? "tool",
      text,
      bytes,
      exempt,
    });
    totalCandidateBytes += bytes;
  }

  // Transitions where an earlier spill becomes consumed or a paging stream closes.
  for (const { index, info, firstConsume } of readerEvents) {
    if (!firstConsume) continue;
    const firstSpill = spillFirstIndex.get(info.outputId);
    if (firstSpill !== undefined && firstSpill < index) {
      transitionSet.add(index);
    }
  }
  const transitionIndices = [...transitionSet].sort((a, b) => a - b);

  return { candidates, totalCandidateBytes, transitionIndices };
}

function selectClearedIds(
  scan: CandidateScan,
  triggerBytes: number,
  batchBytes: number,
  forced: ReadonlySet<string>,
): Set<string> {
  const selected = new Set<string>();
  const { candidates, totalCandidateBytes } = scan;
  if (totalCandidateBytes >= triggerBytes) {
    // Deterministic step function of totalCandidateBytes: stays constant across an
    // entire `batchBytes` window so previously cleared placeholders remain byte-identical
    // for prompt-cache prefix stability until the next batch boundary crosses.
    const keepBytes = Math.max(0, triggerBytes - batchBytes);
    const targetClearBytes =
      Math.floor((totalCandidateBytes - keepBytes) / batchBytes) * batchBytes;
    if (targetClearBytes > 0) {
      let clearedBudgetBytes = 0;
      for (const item of candidates) {
        if (clearedBudgetBytes >= targetClearBytes) break;
        if (item.exempt) continue;
        clearedBudgetBytes += item.bytes;
        selected.add(item.toolCallId);
      }
    }
  }

  for (const item of candidates) {
    if (!item.exempt && forced.has(item.toolCallId)) {
      selected.add(item.toolCallId);
    }
  }
  return selected;
}

/**
 * Replace stale read-only tool results with deterministic, evidence-preserving
 * placeholders in fixed cumulative-byte batches.
 */
export function clearStaleToolResults<T extends MessageLike>(
  messages: readonly T[],
  opts: ClearStaleToolResultsOptions = {},
): ClearStaleToolResultsResult<T> {
  const { triggerBytes, batchBytes, keepRecent } = staleResultThresholds(opts.contextWindowTokens);
  const explicitActive = opts.activeOutputIds ?? new Set<string>();

  const fullScan = scanCandidates(
    messages,
    keepRecent,
    explicitActive,
    opts.readOnlyTools,
    opts.nonReadOnlyTools,
  );
  let forced = new Set<string>();
  for (const boundary of fullScan.transitionIndices) {
    const prefixScan = scanCandidates(
      messages.slice(0, boundary),
      keepRecent,
      explicitActive,
      opts.readOnlyTools,
      opts.nonReadOnlyTools,
    );
    forced = selectClearedIds(prefixScan, triggerBytes, batchBytes, forced);
  }

  const selectedIds = selectClearedIds(fullScan, triggerBytes, batchBytes, forced);
  if (selectedIds.size === 0) {
    return {
      messages: [...messages],
      clearedToolCallIds: [],
      bytesSaved: 0,
    };
  }

  const nextMessages = [...messages];
  const clearedToolCallIds: string[] = [];
  let bytesSaved = 0;

  for (const item of fullScan.candidates) {
    if (!selectedIds.has(item.toolCallId)) continue;
    const stubs = extractCompactIdStubs(item.text);
    const idStub = stubs.length > 0 ? stubs.join(", ") : "none";
    const placeholder = `[Cleared stale ${item.toolName} result (${item.bytes} B; ids: ${idStub}) -- re-call ${item.toolName} if full contents are needed]`;
    const placeholderBytes = utf8ByteLength(placeholder);
    const orig = nextMessages[item.index];
    const preserved = nonTextBlocks(orig.content);
    nextMessages[item.index] = {
      ...orig,
      content: [{ type: "text", text: placeholder }, ...preserved],
    };
    clearedToolCallIds.push(item.toolCallId);
    bytesSaved += Math.max(0, item.bytes - placeholderBytes);
  }

  return {
    messages: nextMessages,
    clearedToolCallIds,
    bytesSaved,
  };
}
