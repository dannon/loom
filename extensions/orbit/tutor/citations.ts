/**
 * Deterministic GTN citation validator, renderer, and inline-HTML cleanup.
 *
 * Ported from the proven `tutor-rebased` (`teaching_assistant.py`) output
 * validator so the Orbit tutor enforces identical grounding guarantees in code:
 *   - Model emits only `[[tutorial:ID]]` markers from current-run GTN search results.
 *   - Authored GTN URLs, unknown IDs, or markers inside code fences are rejected.
 *   - For failed jobs, tutorials whose title/objectives/questions/key points do not
 *     name the failing tool are rejected so incidental mentions don't pollute replies.
 */

import type { TutorGtnResult } from "./types";

const REFERENCE_RE = /\[\[tutorial:([a-zA-Z0-9_-]{4,64})\]\]/g;
const REFERENCE_LINE_RE = /^\[\[tutorial:([a-zA-Z0-9_-]{4,64})\]\][ \t]*$/gm;
const GTN_LINK_RE = /training\.galaxyproject\.org([^\s<>`"'[\]()]*)/gi;
const GTN_PATH_RE = /(?:training-material\/|topics\/[\w-]+\/tutorials\/)/i;
const CODE_SPANS_RE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;

const HTML_EMPHASIS: Record<string, string> = {
  i: "*",
  em: "*",
  b: "**",
  strong: "**",
  code: "`",
  kbd: "`",
};

/** Rewrite inline HTML emphasis/line-break tags to Markdown outside code spans. */
export function htmlToMarkdown(content: string): string {
  const convert = (text: string): string =>
    text
      .replace(/<(i|em|b|strong|code|kbd)>([\s\S]*?)<\/\1>/gi, (_, tag: string, inner: string) => {
        const delim = HTML_EMPHASIS[tag.toLowerCase()] ?? "";
        return `${delim}${inner}${delim}`;
      })
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/?(?:a|span|div|p|u|sup|sub|small|mark|font)\b[^>]*>/gi, "");

  return content
    .split(CODE_SPANS_RE)
    .map((part, idx) => (idx % 2 === 1 ? part : convert(part)))
    .join("");
}

function escapePlainMarkdown(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([\\`*_{}[\]()#+\-.!|>~])/g, "\\$1");
}

function decodeForLinkCheck(content: string): string {
  const unescaped = content.replace(/\\([\W_])/g, "$1");
  try {
    return decodeURIComponent(unescaped);
  } catch {
    return unescaped;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type CitationValidationResult =
  | { ok: true; rendered: string; citedIds: string[] }
  | {
      ok: false;
      reason: "invalid_reference" | "off_topic_job_citation";
      retryMessage: string;
      offTopicTitles?: string[];
    };

/**
 * Validate and render all `[[tutorial:ID]]` citations in a tutor reply against
 * the current-run GTN search results (and optional failing job tool names).
 */
export function validateAndRenderTutorCitations(
  content: string,
  sourcesById: ReadonlyMap<string, TutorGtnResult>,
  failedJobTools: readonly string[] = [],
): CitationValidationResult {
  const ids = [...content.matchAll(REFERENCE_RE)].map((m) => m[1]);
  const linkText = decodeForLinkCheck(content);

  let hasAuthoredLink = false;
  for (const m of linkText.matchAll(GTN_LINK_RE)) {
    const pathPart = (m[1] ?? "").replace(/[/.,;:!?]+$/, "");
    if (pathPart.length > 0) {
      hasAuthoredLink = true;
      break;
    }
  }
  const hasGtnPath = GTN_PATH_RE.test(linkText);

  const remaining = content.replace(REFERENCE_RE, "");
  const standaloneMatches = [...content.matchAll(REFERENCE_LINE_RE)];
  let misplaced = standaloneMatches.length !== ids.length;

  // Reject markers inside fenced code blocks.
  let fence = "";
  for (const line of content.split(/\r?\n/)) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const [, marker, suffix] = fenceMatch;
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) {
        fence = "";
      }
    } else if (fence && new RegExp(REFERENCE_RE.source).test(line)) {
      misplaced = true;
    }
  }

  const hasUnknownId = ids.some((id) => !sourcesById.has(id));
  const hasMalformedMarker = remaining.toLowerCase().includes("[[tutorial");

  if (hasAuthoredLink || hasGtnPath || misplaced || hasUnknownId || hasMalformedMarker) {
    return {
      ok: false,
      reason: "invalid_reference",
      retryMessage:
        "Use only [[tutorial:ID]] markers returned by a GTN search in this run, each on its own line outside code blocks; " +
        "the tutor renders the link and excerpt. Remove authored tutorial URLs, unknown markers, and unsupported tutorial claims. " +
        "If no source was retrieved, give useful general guidance and say you cannot verify a specific tutorial.",
    };
  }

  // For a failed job, only allow tutorials whose title or curriculum fields name the failing tool.
  if (failedJobTools.length > 0 && ids.length > 0) {
    const offTopicIds = ids.filter((id) => {
      const src = sourcesById.get(id);
      if (!src) return true;
      const haystack = src.about || src.title;
      return !failedJobTools.some((tool) =>
        new RegExp(`(?<!\\w)${escapeRegExp(tool)}(?!\\w)`, "i").test(haystack),
      );
    });
    if (offTopicIds.length > 0) {
      const offTopicTitles = offTopicIds.map((id) => sourcesById.get(id)?.title ?? id);
      return {
        ok: false,
        reason: "off_topic_job_citation",
        offTopicTitles,
        retryMessage:
          `For a failed job, cite only a tutorial whose title or stated objectives name the failing tool (${failedJobTools.join(", ")}). ` +
          "Remove the other tutorial markers; citing none is fine. " +
          "If the learner asked for a tutorial, tell them the search found none focused on this tool.",
      };
    }
  }

  const rendered = htmlToMarkdown(
    content.replace(REFERENCE_RE, (_, id: string) => {
      const source = sourcesById.get(id)!;
      const title = escapePlainMarkdown(source.title);
      const excerpt = source.excerpt ? escapePlainMarkdown(source.excerpt) : "";
      return `\n\n[${title}](<${source.url}>)` + (excerpt ? `\n\n> ${excerpt}` : "") + "\n\n";
    }),
  ).trim();

  return { ok: true, rendered, citedIds: ids };
}
