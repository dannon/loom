/**
 * Orbit Tutor extension registration.
 *
 * Registers the lean tutor toolset (`tutor_check_lesson_step`,
 * `tutor_suggest_step_links`, `tutor_search_gtn`, `tutor_get_job_parameters`,
 * `tutor_condensed_summary`), injects the Socratic tutor system prompt, and
 * owns the single canonical fail-closed citation sanitizer for streaming
 * deltas, finalized assistant messages, and reconnect snapshots.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
  buildCondensedHistory,
  checkLessonStep,
  formatCondensedHistoryMarkdown,
  suggestStepLinks,
} from "./checker";
import {
  sanitizeTutorReplyFailClosed,
  sanitizeTutorStreamingText,
  validateAndRenderTutorCitations,
} from "./citations";
import { parseToolId } from "./gtn-parser";
import { buildTutorSystemPrompt } from "./prompt";
import type {
  GalaxyReadClient,
  LessonSpec,
  StepLink,
  StepVerdict,
  StepVerdictStatus,
  TutorGtnResult,
} from "./types";

export interface VerifiedVerdictsSnapshot {
  lessonId: string;
  linkGeneration?: number;
  verdicts: Record<string, StepVerdict>;
}

export interface TutorExtensionConfig {
  /** Read-only Galaxy client (backed by tutor-scoped read-only turn token in server-side turns). */
  galaxyClient: GalaxyReadClient;
  /** Optional GTN search implementation (e.g. `searchGalaxyDocsGtn` against `galaxy-docs-search`). */
  searchGtn?: (
    query: string,
    limit: number,
  ) => Promise<{ available?: boolean; results: TutorGtnResult[]; gtnCommit?: string }>;
  /** Active history ID for the conversation, if known. */
  historyId?: string;
  /** Active instructor-reviewed lesson, if launched in lesson mode. */
  lesson?: LessonSpec;
  /** Initial learner step links (stepId -> StepLink). */
  links?: Record<string, StepLink>;
  /** Monotonic link generation from Galaxy so authoritative verdict events bind to the exact snapshot. */
  linkGeneration?: number;
  /**
   * Optional browser-supplied verdicts. Never trusted directly in prompts:
   * `before_agent_start` re-verifies every linked step authoritatively via `galaxyClient`.
   */
  verdicts?: Record<string, StepVerdict>;
  /** Scaffolding level 1-5 (default 3). */
  scaffoldingLevel?: number;
  /** Aggregate timeout (ms) for server-side step verification during `before_agent_start` (default 15000). */
  verificationTimeoutMs?: number;
  /** Callback fired after server-side re-verification so the host can emit a trusted event into Galaxy's log. */
  onVerifiedVerdicts?: (snapshot: VerifiedVerdictsSnapshot) => void;
}

export interface TutorRuntimeState {
  links: Record<string, StepLink>;
  linkGeneration?: number;
  verdicts: Record<string, StepVerdict>;
  /** GTN results returned during the current turn (authorizes new `[[tutorial:ID]]` citations). */
  currentRunGtnSources: Map<string, TutorGtnResult>;
  /** Cumulative GTN results seen across turns in this conversation (authorizes snapshot re-renders). */
  knownGtnSources: Map<string, TutorGtnResult>;
  /** Failing tool names explicitly inspected during the current turn (enforces failed-job citation relevance). */
  currentRunFailedTools: Set<string>;
  /** Raw accumulated streaming text per assistant content block index for the active message stream. */
  streamBuffers: Map<number, string>;
  /** Update linked datasets in a lingering worker before the next submitted turn starts. */
  updateLinks: (links: Record<string, StepLink>, linkGeneration?: number) => void;
}

const DEFAULT_VERIFICATION_TIMEOUT_MS = 15_000;

function recordFailedTool(target: Set<string>, toolId?: string): void {
  if (!toolId) return;
  const parsed = parseToolId(toolId);
  const name = parsed.tool || parsed.repo || toolId;
  if (name) target.add(name);
}

/**
 * Only extract failed tools from explicit single-job inspection (`get_job_details`).
 * Bulk history listings (`list_jobs`) are intentionally ignored so an unrelated old
 * errored job does not suppress valid tutorials for other tools.
 */
function extractFailedToolsFromToolResult(toolName: string, content: unknown): string[] {
  if (toolName !== "get_job_details") return [];
  const text = Array.isArray(content)
    ? content
        .map((c) =>
          c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "",
        )
        .join("\n")
    : typeof content === "string"
      ? content
      : "";
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    const jobs = Array.isArray(parsed) ? parsed : [parsed];
    const found: string[] = [];
    for (const item of jobs) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { state?: unknown; tool_id?: unknown };
      if (rec.state === "error" && typeof rec.tool_id === "string" && rec.tool_id) {
        found.push(rec.tool_id);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) {
    throw new Error("Verification timeout exceeded.");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Verification timed out.")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function unverifiedErrorVerdict(
  stepId: string,
  stepTitle: string,
  datasetId: string,
  datasetName: string,
  datasetHid: number | undefined,
  reason: string,
): StepVerdict {
  return {
    stepId,
    stepTitle,
    status: "not_checkable",
    datasetId,
    datasetName,
    datasetHid,
    criteria: [],
    notes: [`Server-side verification unavailable: ${reason}`],
    questions: [],
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Register the Orbit Tutor tools and hooks on a Pi `ExtensionAPI`.
 * Returns the live runtime state (useful for unit tests and host event sanitization).
 */
export function registerTutorExtension(
  pi: ExtensionAPI,
  config: TutorExtensionConfig,
): TutorRuntimeState {
  const state: TutorRuntimeState = {
    links: { ...(config.links ?? {}) },
    linkGeneration: config.linkGeneration,
    // Never seed authoritative verdicts from untrusted client payloads; re-verify server-side.
    verdicts: {},
    currentRunGtnSources: new Map(),
    knownGtnSources: new Map(),
    currentRunFailedTools: new Set(),
    streamBuffers: new Map(),
    updateLinks(nextLinks: Record<string, StepLink>, linkGeneration?: number) {
      if (
        linkGeneration !== undefined &&
        state.linkGeneration !== undefined &&
        linkGeneration < state.linkGeneration
      ) {
        return;
      }
      state.links = { ...nextLinks };
      if (linkGeneration !== undefined) {
        state.linkGeneration = linkGeneration;
      }
    },
  };

  const emitVerified = (snapshot: VerifiedVerdictsSnapshot) => {
    try {
      config.onVerifiedVerdicts?.(snapshot);
    } catch {
      // Never let a host notification error abort prompt construction or tool completion.
    }
  };

  // Clear per-turn provenance unconditionally at the start of every agent run and re-verify
  // linked lesson steps authoritatively against Galaxy's read-only APIs with a bounded budget.
  pi.on("before_agent_start", async () => {
    state.currentRunGtnSources.clear();
    state.currentRunFailedTools.clear();
    state.streamBuffers.clear();
    state.verdicts = {};

    const frozenLinks: Record<string, StepLink> = { ...state.links };
    const frozenGeneration = state.linkGeneration;

    if (config.lesson) {
      const linkMap: Record<string, string> = {};
      for (const [sid, link] of Object.entries(frozenLinks)) {
        if (link?.datasetId) linkMap[sid] = link.datasetId;
      }
      const verified: Record<string, StepVerdict> = {};
      const budgetMs = config.verificationTimeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
      const deadline = Date.now() + budgetMs;

      for (const step of config.lesson.steps) {
        const link = frozenLinks[step.id];
        const dsId = linkMap[step.id];
        if (!dsId) continue;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          verified[step.id] = unverifiedErrorVerdict(
            step.id,
            step.title,
            dsId,
            link?.datasetName ?? dsId,
            link?.datasetHid,
            "aggregate verification timeout reached",
          );
          continue;
        }
        try {
          const verdict = await withTimeout(
            checkLessonStep(config.galaxyClient, config.lesson, step.id, dsId, linkMap),
            remainingMs,
          );
          verified[step.id] = verdict;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          verified[step.id] = unverifiedErrorVerdict(
            step.id,
            step.title,
            dsId,
            link?.datasetName ?? dsId,
            link?.datasetHid,
            msg,
          );
        }
      }
      // Only commit and publish verdicts if links/generation did not advance during verification.
      if (state.linkGeneration === frozenGeneration) {
        state.verdicts = verified;
        emitVerified({
          lessonId: config.lesson.id,
          linkGeneration: frozenGeneration,
          verdicts: { ...verified },
        });
      }
    }

    return {
      systemPrompt: buildTutorSystemPrompt({
        scaffoldingLevel: config.scaffoldingLevel,
        historyId: config.historyId,
        lesson: config.lesson,
        links: frozenLinks,
        verdicts: state.verdicts,
        gtnSearchAvailable: Boolean(config.searchGtn),
      }),
    };
  });

  // Track failing tool IDs only when the model explicitly inspects a failed job via get_job_details.
  pi.on("tool_result", async (event) => {
    const failedTools = extractFailedToolsFromToolResult(event.toolName, event.content);
    for (const toolId of failedTools) {
      recordFailedTool(state.currentRunFailedTools, toolId);
    }
  });

  pi.registerTool({
    name: "tutor_search_gtn",
    label: "Search GTN Tutorials",
    description:
      "Search Galaxy's commit-pinned GTN training index. Returns tutorial IDs to cite with [[tutorial:ID]] on their own line.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query for GTN tutorials." }),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 10, description: "Max results (default 5)." }),
      ),
    }),
    async execute(_toolCallId, params) {
      if (!config.searchGtn) {
        return {
          content: [
            {
              type: "text",
              text:
                "GTN training search is unavailable in this session. " +
                "Continue with useful general guidance without naming or guessing GTN tutorials from memory.",
            },
          ],
          details: { available: false, gtnCommit: undefined, tutorSources: [] as TutorGtnResult[] },
        };
      }
      const limit = params.limit ?? 5;
      const { available = true, results, gtnCommit } = await config.searchGtn(params.query, limit);
      if (!available) {
        return {
          content: [
            {
              type: "text",
              text:
                "GTN training search is currently unavailable on this Galaxy server. " +
                "Continue with useful general guidance without naming or guessing GTN tutorials from memory.",
            },
          ],
          details: { available: false, gtnCommit, tutorSources: [] as TutorGtnResult[] },
        };
      }
      for (const r of results) {
        state.currentRunGtnSources.set(r.id, r);
        state.knownGtnSources.set(r.id, r);
      }
      if (results.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No GTN tutorials matched "${params.query}". Do not invent or guess a tutorial; give general guidance instead.`,
            },
          ],
          details: { available: true, gtnCommit, tutorSources: [] as TutorGtnResult[] },
        };
      }
      const formatted = results
        .map(
          (r) =>
            `- ID: ${r.id} | Title: ${r.title}${r.difficulty ? ` (${r.difficulty})` : ""}\n  Excerpt: ${r.excerpt}`,
        )
        .join("\n");
      return {
        content: [
          {
            type: "text",
            text: `GTN search results (cite only relevant matches using [[tutorial:ID]] on its own line):\n${formatted}`,
          },
        ],
        details: { available: true, gtnCommit, tutorSources: results },
      };
    },
  });

  pi.registerTool({
    name: "tutor_get_job_parameters",
    label: "Get Job Parameters",
    description:
      "Read a Galaxy job's settings labelled exactly as shown on the tool form. Use these exact labels and values when coaching through a job or error.",
    parameters: Type.Object({
      job_id: Type.String({ description: "Encoded Galaxy job ID." }),
    }),
    async execute(_toolCallId, params) {
      const display = await config.galaxyClient.getJobParametersDisplay(params.job_id);
      const lines = display.parameters.map((p) => {
        const indent = "  ".repeat(Math.max(0, (p.depth ?? 1) - 1));
        const val =
          p.value !== undefined && p.value !== null
            ? `: ${typeof p.value === "string" ? p.value : JSON.stringify(p.value)}`
            : "";
        return `${indent}- ${p.text}${val}`;
      });
      return {
        content: [
          {
            type: "text",
            text:
              lines.length > 0
                ? `Job ${params.job_id} settings (labelled as in the tool form):\n${lines.join("\n")}`
                : `No display parameters available for job ${params.job_id}.`,
          },
        ],
        details: { jobId: params.job_id, parametersDisplay: display },
      };
    },
  });

  if (config.lesson) {
    const lesson = config.lesson;

    pi.registerTool({
      name: "tutor_check_lesson_step",
      label: "Check Lesson Step",
      description:
        "Deterministically check a learner's linked dataset against one step of the active lesson (tool, form-labeled settings, upstream lineage, and text report metrics).",
      parameters: Type.Object({
        step_id: Type.String({ description: "Step ID from the active lesson." }),
        dataset_id: Type.Optional(
          Type.String({
            description:
              "Encoded Galaxy dataset ID to check. Defaults to the dataset currently linked to this step.",
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const frozenLinks: Record<string, StepLink> = { ...state.links };
        const frozenGeneration = state.linkGeneration;
        const linkedId = frozenLinks[params.step_id]?.datasetId;
        const datasetId = params.dataset_id ?? linkedId;
        if (!datasetId) {
          return {
            content: [
              {
                type: "text",
                text: `No dataset is linked to step "${params.step_id}" yet. Ask the learner to link their dataset in the lesson checklist (or run tutor_suggest_step_links).`,
              },
            ],
            details: {
              status: "unlinked" as StepVerdictStatus,
              stepId: params.step_id,
              tutorVerdict: undefined as StepVerdict | undefined,
            },
          };
        }

        const linkMap: Record<string, string> = {};
        for (const [sid, link] of Object.entries(frozenLinks)) {
          linkMap[sid] = link.datasetId;
        }
        linkMap[params.step_id] = datasetId;

        const verdict = await checkLessonStep(
          config.galaxyClient,
          lesson,
          params.step_id,
          datasetId,
          linkMap,
        );
        // Only update authoritative linked-step verdict state when checking the current generation's linked dataset.
        if (
          linkedId &&
          datasetId === linkedId &&
          state.linkGeneration === frozenGeneration &&
          state.links[params.step_id]?.datasetId === linkedId
        ) {
          state.verdicts[params.step_id] = verdict;
          emitVerified({
            lessonId: lesson.id,
            linkGeneration: frozenGeneration,
            verdicts: { ...state.verdicts },
          });
        }
        if (verdict.status === "failed_job") {
          recordFailedTool(state.currentRunFailedTools, verdict.toolId);
        }

        return {
          content: [{ type: "text", text: JSON.stringify(verdict, null, 2) }],
          details: { status: verdict.status, stepId: params.step_id, tutorVerdict: verdict },
        };
      },
    });

    pi.registerTool({
      name: "tutor_suggest_step_links",
      label: "Suggest Lesson Step Links",
      description:
        "Scan the learner's history and propose candidate datasets for unlinked lesson steps. Suggestions are never auto-applied.",
      parameters: Type.Object({
        history_id: Type.Optional(
          Type.String({
            description: "Encoded Galaxy history ID (defaults to conversation history).",
          }),
        ),
      }),
      async execute(_toolCallId, params) {
        const historyId = params.history_id ?? config.historyId;
        if (!historyId) {
          return {
            content: [{ type: "text", text: "No history ID is bound to this tutor session." }],
            details: { tutorLinkSuggestions: [] as Awaited<ReturnType<typeof suggestStepLinks>> },
          };
        }
        const existing: Record<string, string> = {};
        for (const [sid, link] of Object.entries(state.links)) {
          existing[sid] = link.datasetId;
        }
        const suggestions = await suggestStepLinks(
          config.galaxyClient,
          lesson,
          historyId,
          existing,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(suggestions, null, 2) }],
          details: { tutorLinkSuggestions: suggestions },
        };
      },
    });

    pi.registerTool({
      name: "tutor_condensed_summary",
      label: "Condensed Lesson Summary",
      description:
        "Produce the condensed lesson-progress table mapping the learner's linked datasets and verified differences across all lesson steps.",
      parameters: Type.Object({}),
      async execute() {
        const rows = buildCondensedHistory(lesson, state.links, state.verdicts);
        const markdown = formatCondensedHistoryMarkdown(lesson, rows);
        return {
          content: [{ type: "text", text: markdown }],
          details: { tutorCondensedHistory: rows },
        };
      },
    });
  }

  return state;
}

/**
 * Helper for turn runners / output validators to apply the tutor citation gate
 * against the active `TutorRuntimeState`.
 */
export function validateTutorReply(content: string, state: TutorRuntimeState) {
  return validateAndRenderTutorCitations(content, state.currentRunGtnSources, [
    ...state.currentRunFailedTools,
  ]);
}

function sanitizeAssistantMessageObject(
  msg: Record<string, unknown>,
  sources: ReadonlyMap<string, TutorGtnResult>,
  failedTools: readonly string[],
  streaming: boolean,
): Record<string, unknown> {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
  const nextContent = msg.content.map((part) => {
    if (!part || typeof part !== "object") return part;
    const block = part as { type?: unknown; text?: unknown };
    if (block.type !== "text" || typeof block.text !== "string") return part;
    const nextText = streaming
      ? sanitizeTutorStreamingText(block.text, sources, failedTools)
      : sanitizeTutorReplyFailClosed(block.text, sources, failedTools).text;
    return { ...block, text: nextText };
  });
  return { ...msg, content: nextContent };
}

function harvestTurnContextFromEntry(
  entry: Record<string, unknown>,
  sources: Map<string, TutorGtnResult>,
  failedTools: Set<string>,
): void {
  const model = entry.model;
  if (!Array.isArray(model)) return;
  for (const m of model) {
    if (!m || typeof m !== "object") continue;
    const rec = m as {
      toolName?: unknown;
      content?: unknown;
      details?: { tutorSources?: unknown; tutorVerdict?: { status?: unknown; toolId?: unknown } };
    };
    const tutorSources = rec.details?.tutorSources;
    if (Array.isArray(tutorSources)) {
      for (const item of tutorSources) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          typeof (item as { title?: unknown }).title === "string" &&
          typeof (item as { url?: unknown }).url === "string"
        ) {
          const src = item as TutorGtnResult;
          sources.set(src.id, src);
        }
      }
    }
    const verdict = rec.details?.tutorVerdict;
    if (verdict?.status === "failed_job" && typeof verdict.toolId === "string") {
      recordFailedTool(failedTools, verdict.toolId);
    }
    if (typeof rec.toolName === "string") {
      for (const toolId of extractFailedToolsFromToolResult(rec.toolName, rec.content)) {
        recordFailedTool(failedTools, toolId);
      }
    }
  }
}

function sanitizeEntryObject(
  entry: Record<string, unknown>,
  sources: ReadonlyMap<string, TutorGtnResult>,
  failedTools: readonly string[],
): Record<string, unknown> {
  if (entry.kind !== "pi.assistant" || !Array.isArray(entry.model)) return entry;
  const nextModel = entry.model.map((m) =>
    m && typeof m === "object"
      ? sanitizeAssistantMessageObject(m as Record<string, unknown>, sources, failedTools, false)
      : m,
  );
  return { ...entry, model: nextModel };
}

function seedStreamBuffersFromMessage(
  msg: Record<string, unknown>,
  buffers: Map<number, string>,
): void {
  buffers.clear();
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
  msg.content.forEach((part, idx) => {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const t = (part as { text?: unknown }).text;
      if (typeof t === "string") buffers.set(idx, t);
    }
  });
}

/**
 * Canonical fail-closed tutor event sanitizer at the worker transport boundary.
 * Covers all five assistant-carrying `pi-durable` event shapes with a single
 * per-turn citation authorization policy (reset at every user turn in snapshots,
 * matching live `message_end` semantics):
 * - `snapshot` (historical entries + seeded in-flight generation message on boot/reconnect)
 * - `message_start` (initial assistant stream message)
 * - `message_update` (streaming text deltas, holding back incomplete citation/URL fragments)
 * - `message_end` & `entry_appended` (finalized `pi.assistant` entries)
 */
export function renderTutorEventBatch<T>(batch: readonly T[], state: TutorRuntimeState): T[] {
  const failedTools = [...state.currentRunFailedTools];
  return batch.map((ev) => {
    if (!ev || typeof ev !== "object") return ev;
    const record = ev as Record<string, unknown>;
    const evType = record.type;

    if (evType === "snapshot") {
      state.streamBuffers.clear();
      // Replay per-turn authorization so historical snapshots match live message_end semantics exactly.
      const turnSources = new Map<string, TutorGtnResult>();
      const turnFailedTools = new Set<string>();
      const rawEntries = Array.isArray(record.entries) ? record.entries : [];
      const nextEntries = rawEntries.map((entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const entryObj = entry as Record<string, unknown>;
        if (entryObj.kind === "pi.user") {
          turnSources.clear();
          turnFailedTools.clear();
          return entry;
        }
        harvestTurnContextFromEntry(entryObj, turnSources, turnFailedTools);
        return sanitizeEntryObject(entryObj, turnSources, [...turnFailedTools]);
      });

      const generation = record.generation as { message?: Record<string, unknown> } | undefined;
      let nextGeneration = generation;
      if (generation?.message && typeof generation.message === "object") {
        // Seed streamBuffers with the raw partial generation text BEFORE sanitizing so
        // subsequent streaming text_delta events append to the intact prefix.
        seedStreamBuffersFromMessage(generation.message, state.streamBuffers);
        const genSources =
          state.currentRunGtnSources.size > 0 ? state.currentRunGtnSources : turnSources;
        const genFailed = failedTools.length > 0 ? failedTools : [...turnFailedTools];
        nextGeneration = {
          ...generation,
          message: sanitizeAssistantMessageObject(generation.message, genSources, genFailed, true),
        };
      }
      return {
        ...record,
        entries: nextEntries,
        ...(generation !== undefined ? { generation: nextGeneration } : {}),
      } as T;
    }

    if (evType === "message_start") {
      state.streamBuffers.clear();
      const msg = record.message as Record<string, unknown> | undefined;
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") return ev;
      seedStreamBuffersFromMessage(msg, state.streamBuffers);
      return {
        ...record,
        message: sanitizeAssistantMessageObject(msg, state.currentRunGtnSources, failedTools, true),
      } as T;
    }

    if (evType === "message_update" && Array.isArray(record.changes)) {
      const nextChanges = record.changes.map((rawChange) => {
        if (!rawChange || typeof rawChange !== "object") return rawChange;
        const change = rawChange as Record<string, unknown>;
        const ctype = change.type;
        const idx = typeof change.contentIndex === "number" ? change.contentIndex : 0;

        if (ctype === "text_delta" && typeof change.delta === "string") {
          const prev = state.streamBuffers.get(idx) ?? "";
          const nextRaw = prev + change.delta;
          state.streamBuffers.set(idx, nextRaw);
          const safe = sanitizeTutorStreamingText(nextRaw, state.currentRunGtnSources, failedTools);
          return {
            type: "block",
            contentIndex: idx,
            block: { type: "text", text: safe },
          };
        }

        if (
          (ctype === "text_start" || ctype === "block") &&
          change.block &&
          typeof change.block === "object" &&
          (change.block as { type?: unknown }).type === "text"
        ) {
          const rawText =
            typeof (change.block as { text?: unknown }).text === "string"
              ? (change.block as { text: string }).text
              : "";
          state.streamBuffers.set(idx, rawText);
          const safe = sanitizeTutorStreamingText(rawText, state.currentRunGtnSources, failedTools);
          return {
            ...change,
            block: { ...(change.block as Record<string, unknown>), text: safe },
          };
        }

        if (ctype === "message" && change.message && typeof change.message === "object") {
          const msg = change.message as Record<string, unknown>;
          if (msg.role === "assistant" && Array.isArray(msg.content)) {
            state.streamBuffers.clear();
            msg.content.forEach((part, bIdx) => {
              if (
                part &&
                typeof part === "object" &&
                (part as { type?: unknown }).type === "text"
              ) {
                const t = (part as { text?: unknown }).text;
                if (typeof t === "string") state.streamBuffers.set(bIdx, t);
              }
            });
          }
          return {
            ...change,
            message: sanitizeAssistantMessageObject(
              msg,
              state.currentRunGtnSources,
              failedTools,
              true,
            ),
          };
        }

        return rawChange;
      });
      return { ...record, changes: nextChanges } as T;
    }

    if (
      (evType === "message_end" || evType === "entry_appended") &&
      record.entry &&
      typeof record.entry === "object"
    ) {
      const entryObj = record.entry as Record<string, unknown>;
      harvestTurnContextFromEntry(entryObj, state.knownGtnSources, new Set());
      if (entryObj.kind !== "pi.assistant") return ev;
      state.streamBuffers.clear();
      return {
        ...record,
        entry: sanitizeEntryObject(entryObj, state.currentRunGtnSources, failedTools),
      } as T;
    }

    return ev;
  });
}
