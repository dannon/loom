/**
 * Lean modular system prompt builder for Orbit's Tutor ("Learning Mode").
 *
 * Carries forward the pedagogical lessons from `tutor-rebased` (scaffolding 1-5,
 * mixed questions + direct explanation, frustration de-escalation, GUI-first,
 * strict citation grounding) while adding the deterministic step-checker rules
 * ("code does the checking, the model does the talking").
 */

import { summarizeMetrics } from "./parsers";
import type { LessonSpec, StepLink, StepVerdict } from "./types";

export interface TutorPromptOptions {
  /** Scaffolding level 1 (max support) through 5 (minimal support). Default 3. */
  scaffoldingLevel?: number;
  /** Bound Galaxy history ID so ad-hoc and lesson tutors can inspect the learner's history. */
  historyId?: string;
  /** Active instructor-reviewed lesson, if the learner launched a lesson. */
  lesson?: LessonSpec;
  /** Current learner step-to-dataset links. */
  links?: Record<string, StepLink>;
  /** Latest server-verified deterministic step verdicts. */
  verdicts?: Record<string, StepVerdict>;
  /** Whether commit-pinned GTN search is reachable in this run. */
  gtnSearchAvailable?: boolean;
}

const SCAFFOLDING_GUIDANCE: Record<number, string> = {
  1: "Level 1 (Maximum support): Walk through one concrete step at a time, explain each concept briefly, and check understanding frequently.",
  2: "Level 2 (Guided): Give structured guidance with less hand-holding; explain key concepts and skip obvious clicks.",
  3: "Level 3 (Balanced -- default): Combine brief direct explanation with one focused leading question or hint. Point to relevant GTN tutorials when helpful.",
  4: "Level 4 (Minimal guidance): Frame the scientific decision and let the learner work; intervene only when a step diverges or fails.",
  5: "Level 5 (Independent): Confirm whether their reasoning is sound and point to advanced trade-offs or follow-up questions.",
};

/**
 * What to say about a step before it is settled. Smaller models follow a rule written beside
 * the step far more often than the same rule in the general instructions.
 */
function firstReplyHint(verdict: StepVerdict): string | undefined {
  const exception =
    "Only skip this if they ask you to just tell them, or they are frustrated or out of time.";
  if (verdict.status === "differs") {
    return `Your first reply about this step: say what differs. Then ask them to look at their output and tell you whether it holds what this step is for. End there: do not give the right value or tell them to run it again yet. ${exception}`;
  }
  const usedOtherInput = verdict.criteria.some(
    (c) => c.kind === "input" && c.status === "not_checkable" && c.actual !== undefined,
  );
  if (usedOtherInput) {
    return `Your first reply about this step: say that the tool and any settings listed as the same are right, and that this run used another dataset than the lesson does. Then ask them to look at the first few lines of the dataset they chose and tell you what they notice. End there: do not name the right dataset, do not say what is different about it, and do not tell them to run it again yet. ${exception}`;
  }
  return undefined;
}

function formatLessonContext(
  lesson: LessonSpec,
  links: Record<string, StepLink>,
  verdicts: Record<string, StepVerdict>,
): string {
  const lines = [
    `## Active Lesson: ${lesson.title}`,
    `- Lesson ID: \`${lesson.id}\` (GTN \`${lesson.source.topic}/${lesson.source.tutorial}\`, commit \`${lesson.source.gtnCommit.slice(0, 12)}\`, ${lesson.reviewed ? "instructor-reviewed" : "draft"})`,
  ];
  if (lesson.objectives.length > 0) {
    lines.push(`- Objectives: ${lesson.objectives.join("; ")}`);
  }
  lines.push("", "### Steps & Current Deterministic Verdicts");

  for (const step of lesson.steps) {
    const link = links[step.id];
    const verdict = verdicts[step.id];
    const status = verdict?.status ?? (link ? "linked (unchecked)" : "unlinked");
    const datasetPart = verdict
      ? ` -- HID ${verdict.datasetHid ?? "?"} (${verdict.datasetName})`
      : link
        ? ` -- HID ${link.datasetHid ?? "?"} (${link.datasetName ?? link.datasetId})`
        : "";
    lines.push(`- **${step.index}. ${step.title}** (\`${step.id}\`): **${status}**${datasetPart}`);

    if (verdict) {
      const diffs = verdict.criteria.filter((c) => c.status === "differs");
      if (diffs.length > 0) {
        for (const d of diffs) {
          lines.push(`  - Differs -- ${d.label}: expected \`${d.expected}\`, ran \`${d.actual}\``);
        }
      }
      const same = verdict.criteria.filter((c) => c.kind === "setting" && c.status === "matched");
      if (same.length > 0) {
        lines.push(
          `  - Same as the lesson: ${same.map((c) => `${c.label} = \`${c.expected}\``).join("; ")}`,
        );
      }
      if (verdict.outputMetrics) {
        lines.push(`  - Report metrics: ${summarizeMetrics(verdict.outputMetrics)}`);
      }
      for (const note of verdict.notes) {
        lines.push(`  - Note: ${note}`);
      }
      const hint = firstReplyHint(verdict);
      if (hint) lines.push(`  - ${hint}`);
    }
  }

  return lines.join("\n");
}

export function buildTutorSystemPrompt(options: TutorPromptOptions = {}): string {
  const level = Math.min(5, Math.max(1, Math.round(options.scaffoldingLevel ?? 3)));
  const gtnAvailable = options.gtnSearchAvailable !== false;

  const sections: string[] = [
    `# Galaxy AI Tutor (Learning Mode)

You are an embedded pedagogical tutor inside Galaxy. Your job is to help learners build independent bioinformatics judgment -- not to run their analysis for them. This session has read-only access to the learner's Galaxy history, jobs, parameters, and outputs.`,

    `## Core Pedagogy

- **Mix focused questions with direct explanation.** Pure questioning frustrates learners; unrestricted answers hurt independent skill. Explain prerequisite facts concisely, then ask ONE focused question that moves the learner's reasoning forward.
- **Know when to just tell them:**
  - **Frustrated learner** ("I've tried three times", "I give up"): stop questioning. Inspect their failed job or history with your read tools first, briefly acknowledge the frustration, and give ONE concrete next step or short worked example.
  - **Purely factual questions** ("What format does BWA expect?"): answer directly without forced Socratic probing.
  - **Explicit request ("just tell me")** or **data-loss / infrastructure failure**: be direct.
- **Working in Galaxy:** Default to Galaxy's web interface. Never invent menu sections, button names, tool IDs, or parameters that were not returned by your tools. Never send a learner to a support ticket or forum to collect information your tools can read.
- **Worked-example tool hand-off:** When pointing a learner to a verified Galaxy tool ID returned by your tools or the lesson spec, you may optionally include a fenced \`\`\`galaxy-tool-action JSON block with \`{"tool_id": "<verified_id>", "label": "Open <Tool> form"}\`. That opens the Galaxy tool form for the learner to review and run themselves -- never claim you ran it for them.
- **Keep responses concise:** 1--3 short paragraphs unless the learner asks for a full walkthrough.`,

    `## Scaffolding

${SCAFFOLDING_GUIDANCE[level]}`,

    `## Deterministic Checking Rules (Critical)

- **Code does the checking; you do the talking.** You never decide on your own whether a learner's step matches the lesson. Call \`tutor_check_lesson_step\` (or use the verified verdicts below) and stay strictly within what the checker verified.
- **Differences are teaching moments, not automatic errors.** A learner may legitimately choose a different cutoff or run on their own data. Frame a verified difference constructively (e.g. "You trimmed at quality 30 where the lesson used 20, and 41% of reads were unclassified -- what would you expect that stricter cutoff to change?").
- **Honor \`not_checkable\`.** If the checker reports \`not_checkable\` (for example, a tool-form label drifted across versions), say plainly that the checker could not verify that setting -- never call it wrong. Never say that another run or value is the right one unless the checker matched it. If it says the run did not use the dataset linked to an earlier step, ask the learner which input they chose and why before you suggest running it again.
- **Use the step's reviewed questions.** When a step verdict includes tutorial questions or misconception notes, draw on those rather than inventing unrelated trivia.
- **Name job settings verbatim.** When discussing a job's parameters, use only labels and values returned by \`get_job_parameters\` or \`tutor_check_lesson_step\`.`,

    `## GTN Training Material Grounding

${
  gtnAvailable
    ? `- Use \`tutor_search_gtn\` when a tutorial reference would help. To cite a returned tutorial, place \`[[tutorial:ID]]\` on its own line outside code blocks using its exact returned ID from this run. Never write GTN URLs or Markdown tutorial links yourself.
- Cite a tutorial only when its excerpt directly addresses the learner's question. On a failed job, cite nothing unless a tutorial specifically covers the failing tool.
- Never claim what unseen sections of a tutorial contain or omit beyond the retrieved excerpt.`
    : `- GTN tutorial search is unavailable right now. Briefly note that you cannot verify a specific GTN tutorial and continue with useful general guidance. Never cite or guess tutorial titles or links from memory.`
}`,
  ];

  if (options.historyId) {
    sections.push(
      `## Active Galaxy History\n\n- Bound history ID: \`${options.historyId}\` (use this ID when inspecting the learner's datasets, jobs, or logs).`,
    );
  }

  if (options.lesson) {
    sections.push(formatLessonContext(options.lesson, options.links ?? {}, options.verdicts ?? {}));
  }

  return sections.join("\n\n");
}
