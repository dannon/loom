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
import { validateAndRenderTutorCitations } from "./citations";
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
  ) => Promise<{ results: TutorGtnResult[]; gtnCommit?: string }>;
  /** Active history ID for the conversation, if known. */
  historyId?: string;
  /** Active instructor-reviewed lesson, if launched in lesson mode. */
  lesson?: LessonSpec;
  /** Initial learner step links (stepId -> StepLink). */
  links?: Record<string, StepLink>;
  /** Initial cached verdicts from check-on-link (stepId -> StepVerdict). */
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
    verdicts: { ...(config.verdicts ?? {}) },
    currentRunGtnSources: new Map(),
    currentRunFailedTools: new Set(),
  };

  // Clear per-turn citation provenance at the start of every agent run so prior turns
  // cannot authorize unretrieved citations.
  pi.on("before_agent_start", async () => {
    state.currentRunGtnSources.clear();
    state.currentRunFailedTools.clear();
    return {
      systemPrompt: buildTutorSystemPrompt({
        scaffoldingLevel: config.scaffoldingLevel,
        lesson: config.lesson,
        links: state.links,
        verdicts: state.verdicts,
        gtnSearchAvailable: Boolean(config.searchGtn),
      }),
    };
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
      const { results, gtnCommit } = await config.searchGtn(params.query, limit);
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
        if (verdict.status === "failed_job" && verdict.toolId) {
          const shortTool = verdict.toolId.split("/").slice(-2, -1)[0] || verdict.toolId;
          state.currentRunFailedTools.add(shortTool);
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
