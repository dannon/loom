/**
 * Orbit Tutor extension registration.
 *
 * Registers the lean tutor toolset (`tutor_check_lesson_step`,
 * `tutor_suggest_step_links`, `tutor_search_gtn`), injects the Socratic tutor
 * system prompt, and wires run-scoped citation tracking + verdict state so
 * server-side Orbit turns capture authoritative checker verdicts in Galaxy's
 * append-only event stream.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
  buildCondensedHistory,
  checkLessonStep,
  formatCondensedHistoryMarkdown,
  suggestStepLinks,
} from "./checker";
import { sanitizeTutorReplyFailClosed, validateAndRenderTutorCitations } from "./citations";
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

export interface TutorExtensionConfig {
  /** Read-only Galaxy client (backed by PROPOSE-tier turn token in server-side turns). */
  galaxyClient: GalaxyReadClient;
  /** Optional commit-pinned GTN search implementation (calls Galaxy `GET /api/gtn/search`). */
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
  /**
   * Optional browser-supplied verdicts. Never trusted directly in prompts:
   * `before_agent_start` re-verifies every linked step authoritatively via `galaxyClient`.
   */
  verdicts?: Record<string, StepVerdict>;
  /** Scaffolding level 1-5 (default 3). */
  scaffoldingLevel?: number;
}

export interface TutorRuntimeState {
  links: Record<string, StepLink>;
  verdicts: Record<string, StepVerdict>;
  /** GTN results returned during the current turn (authorizes `[[tutorial:ID]]` citations). */
  currentRunGtnSources: Map<string, TutorGtnResult>;
  /** Failing tool names observed during the current turn (enforces failed-job citation relevance). */
  currentRunFailedTools: Set<string>;
}

function recordFailedTool(target: Set<string>, toolId?: string): void {
  if (!toolId) return;
  const parsed = parseToolId(toolId);
  const name = parsed.tool || parsed.repo || toolId;
  if (name) target.add(name);
}

function extractFailedToolsFromToolResult(toolName: string, content: unknown): string[] {
  if (toolName !== "get_job_details" && toolName !== "list_jobs") return [];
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
    const jobs = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { jobs?: unknown }).jobs)
        ? (parsed as { jobs: unknown[] }).jobs
        : [parsed];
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

/**
 * Register the Orbit Tutor tools and hooks on a Pi `ExtensionAPI`.
 * Returns the live runtime state (useful for unit tests and host inspection).
 */
export function registerTutorExtension(
  pi: ExtensionAPI,
  config: TutorExtensionConfig,
): TutorRuntimeState {
  const state: TutorRuntimeState = {
    links: { ...(config.links ?? {}) },
    // Never seed authoritative verdicts from untrusted client payloads; re-verify server-side.
    verdicts: {},
    currentRunGtnSources: new Map(),
    currentRunFailedTools: new Set(),
  };

  // Clear per-turn citation provenance at the start of every agent run and re-verify
  // linked lesson steps authoritatively against Galaxy's PROPOSE-tier APIs.
  pi.on("before_agent_start", async () => {
    state.currentRunGtnSources.clear();
    state.currentRunFailedTools.clear();
    if (config.lesson && Object.keys(state.links).length > 0) {
      const linkMap: Record<string, string> = {};
      for (const [sid, link] of Object.entries(state.links)) {
        if (link?.datasetId) linkMap[sid] = link.datasetId;
      }
      const verified: Record<string, StepVerdict> = {};
      for (const step of config.lesson.steps) {
        const dsId = linkMap[step.id];
        if (!dsId) continue;
        try {
          const verdict = await checkLessonStep(
            config.galaxyClient,
            config.lesson,
            step.id,
            dsId,
            linkMap,
          );
          verified[step.id] = verdict;
          if (verdict.status === "failed_job") {
            recordFailedTool(state.currentRunFailedTools, verdict.toolId);
          }
        } catch {
          // Leave unverified rather than substituting untrusted client verdicts.
        }
      }
      state.verdicts = verified;
    }
    return {
      systemPrompt: buildTutorSystemPrompt({
        scaffoldingLevel: config.scaffoldingLevel,
        historyId: config.historyId,
        lesson: config.lesson,
        links: state.links,
        verdicts: state.verdicts,
        gtnSearchAvailable: Boolean(config.searchGtn),
      }),
    };
  });

  // Track failing tool IDs observed through standard Galaxy read tools so failed-job
  // citation filtering applies in both ad-hoc and lesson tutor turns.
  pi.on("tool_result", async (event) => {
    const failedTools = extractFailedToolsFromToolResult(event.toolName, event.content);
    for (const toolId of failedTools) {
      recordFailedTool(state.currentRunFailedTools, toolId);
    }
  });

  // Render verified [[tutorial:ID]] citations and enforce fail-closed citation sanitization
  // on assistant messages emitted inside Pi runtimes.
  pi.on("message_end", (event) => {
    const msg = event.message as { role?: string; content?: unknown } | undefined;
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return;
    for (const part of msg.content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const block = part as { type: "text"; text?: unknown };
        if (typeof block.text === "string" && block.text.length > 0) {
          block.text = sanitizeTutorReplyFailClosed(block.text, state.currentRunGtnSources, [
            ...state.currentRunFailedTools,
          ]).text;
        }
      }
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
        const datasetId = params.dataset_id ?? state.links[params.step_id]?.datasetId;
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
        for (const [sid, link] of Object.entries(state.links)) {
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
        state.verdicts[params.step_id] = verdict;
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

/**
 * Rewrites finalized `pi.assistant` text blocks in hosted `watchEvents` batches so
 * verified `[[tutorial:ID]]` citations render into clickable Markdown links and
 * unverified/off-topic GTN URLs are stripped fail-closed before posting to Galaxy.
 */
export function renderTutorEventBatch<T>(batch: readonly T[], state: TutorRuntimeState): T[] {
  const failedTools = [...state.currentRunFailedTools];
  return batch.map((ev) => {
    if (!ev || typeof ev !== "object") return ev;
    const record = ev as {
      type?: unknown;
      entry?: { kind?: unknown; model?: Array<{ role?: unknown; content?: unknown }> };
    };
    if (record.type !== "message_end" || record.entry?.kind !== "pi.assistant") return ev;
    if (!Array.isArray(record.entry.model)) return ev;
    const nextModel = record.entry.model.map((m) => {
      if (!m || m.role !== "assistant" || !Array.isArray(m.content)) return m;
      const nextContent = m.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const block = part as { type?: unknown; text?: unknown };
        if (block.type !== "text" || typeof block.text !== "string") return part;
        const sanitized = sanitizeTutorReplyFailClosed(
          block.text,
          state.currentRunGtnSources,
          failedTools,
        );
        return { ...block, text: sanitized.text };
      });
      return { ...m, content: nextContent };
    });
    return {
      ...record,
      entry: {
        ...record.entry,
        model: nextModel,
      },
    } as T;
  });
}
