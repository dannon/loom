/**
 * Deterministic GTN citation validator, idempotent fail-closed renderer,
 * streaming prefix sanitizer, and inline-HTML cleanup.
 *
 * Guarantees enforced in code:
 *   - Model emits only `[[tutorial:ID]]` markers from current-run GTN search results.
 *   - Authored GTN URLs (including scheme-less, protocol-relative, percent-encoded,
 *     github.io mirrors, gxy.io/GTN shortlinks, and relative topic/tutorial paths),
 *     unknown/malformed markers, and markers inside code fences are rejected and stripped.
 *   - Already-rendered Markdown links pointing to authorized source URLs in `sourcesById`
 *     are recognized so repeated sanitization passes are strictly idempotent.
 *   - For a failed job inspected in this turn, tutorials whose title/objectives/questions/
 *     key points do not name the failing tool are rejected.
 */

import type { TutorGtnResult } from "./types";

const REFERENCE_RE = /\[\[tutorial:([a-zA-Z0-9_-]{4,64})\]\]/g;
const REFERENCE_LINE_RE = /^\[\[tutorial:([a-zA-Z0-9_-]{4,64})\]\][ \t]*$/gm;
const ANY_TUTORIAL_MARKER_RE = /\[\[tutorial[^\]]*(?:\]\]|$)/gi;
const CODE_SPANS_RE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;
const MARKDOWN_LINK_RE = /\[([^\]]*)\]\(\s*<?([^)\s>]+)>?\s*\)/g;

/**
 * Matches any forbidden GTN URL or relative GTN tutorial path in either raw or
 * percent-decoded text:
 * - training.galaxyproject.org (with https://, http://, //, or scheme-less path,
 *   including percent-encoded dots like training%2Egalaxyproject.org)
 * - galaxyproject.github.io/training-material/...
 * - gxy.io/GTN:...
 * - relative training-material/... or topics/<slug>/tutorials/<slug>...
 */
const FORBIDDEN_GTN_URL_RE =
  /(?:(?:https?:)?\/\/)?(?:training(?:\.|%2e)galaxyproject(?:\.|%2e)org(?:\/[^\s<>`"'[\]()]*)?|galaxyproject(?:\.|%2e)github(?:\.|%2e)io\/training-material(?:\/[^\s<>`"'[\]()]*)?|gxy(?:\.|%2e)io\/GTN:[^\s<>`"'[\]()]+)|(?<![a-zA-Z0-9_-])(?:training-material\/[^\s<>`"'[\]()]*|topics\/[\w-]+\/tutorials\/[^\s<>`"'[\]()]*)/gi;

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
  // Decode valid percent-escapes piecemeal so one stray `%` never disables decoding the rest.
  return unescaped.replace(/%[0-9a-fA-F]{2}/g, (hex) => {
    try {
      return decodeURIComponent(hex);
    } catch {
      return hex;
    }
  });
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  return decodeForLinkCheck(trimmed).replace(/\/+$/, "").toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isOnTopicForFailedTools(src: TutorGtnResult, failedJobTools: readonly string[]): boolean {
  if (failedJobTools.length === 0) return true;
  const haystack = src.about || src.title;
  return failedJobTools.some((tool) =>
    new RegExp(`(?<!\\w)${escapeRegExp(tool)}(?!\\w)`, "i").test(haystack),
  );
}

function isForbiddenGtnTarget(raw: string): boolean {
  const candidates = [raw, decodeForLinkCheck(raw)];
  for (const text of candidates) {
    for (const m of text.matchAll(FORBIDDEN_GTN_URL_RE)) {
      const matched = m[0] ?? "";
      // Bare host "training.galaxyproject.org" with no path is harmless prose; any path or shortlink is a URL.
      if (/^(?:(?:https?:)?\/\/)?training(?:\.|%2e)galaxyproject(?:\.|%2e)org\/?$/i.test(matched)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/**
 * Temporarily replace already-rendered authorized Markdown links (`[Title](<allowedUrl>)`)
 * outside fenced code blocks with opaque placeholders so sanitization is strictly idempotent.
 */
function protectAuthorizedLinks(
  content: string,
  sourcesById: ReadonlyMap<string, TutorGtnResult>,
  failedJobTools: readonly string[],
): { text: string; placeholders: Map<string, string>; allowedIds: string[] } {
  const sourceByUrl = new Map<string, TutorGtnResult>();
  for (const src of sourcesById.values()) {
    if (src.url && isOnTopicForFailedTools(src, failedJobTools)) {
      sourceByUrl.set(normalizeUrl(src.url), src);
    }
  }
  const placeholders = new Map<string, string>();
  const allowedIds: string[] = [];
  if (sourceByUrl.size === 0) {
    return { text: content, placeholders, allowedIds };
  }

  let counter = 0;
  const lines = content.split(/\r?\n/);
  let fence = "";
  const outLines = lines.map((line) => {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const [, marker, suffix] = fenceMatch;
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) {
        fence = "";
      }
      return line;
    }
    if (fence) return line;
    return line.replace(MARKDOWN_LINK_RE, (full, _label: string, url: string) => {
      const matchedSource = sourceByUrl.get(normalizeUrl(url));
      if (!matchedSource) return full;
      const key = `\uE000GTN_OK_${++counter}\uE001`;
      placeholders.set(key, full);
      allowedIds.push(matchedSource.id);
      return key;
    });
  });

  return { text: outLines.join("\n"), placeholders, allowedIds };
}

function restoreAuthorizedLinks(
  content: string,
  placeholders: ReadonlyMap<string, string>,
): string {
  let out = content;
  for (const [key, original] of placeholders) {
    out = out.split(key).join(original);
  }
  return out;
}

function stripForbiddenUrlsInText(text: string): string {
  // First strip Markdown links targeting forbidden GTN URLs (keep safe link label text).
  let out = text.replace(MARKDOWN_LINK_RE, (full, label: string, url: string) => {
    if (!isForbiddenGtnTarget(url)) return full;
    const cleanLabel = isForbiddenGtnTarget(label) ? "" : label.trim();
    return cleanLabel;
  });

  // Then strip bare/scheme-less/encoded forbidden GTN URLs and relative tutorial paths.
  const stripBare = (input: string): string =>
    input.replace(FORBIDDEN_GTN_URL_RE, (match) => {
      if (/^(?:(?:https?:)?\/\/)?training(?:\.|%2e)galaxyproject(?:\.|%2e)org\/?$/i.test(match)) {
        return match;
      }
      return "";
    });

  out = stripBare(out);
  // Also catch percent-encoded variants (e.g., training%2Egalaxyproject.org/...) that survived raw scan.
  if (isForbiddenGtnTarget(out)) {
    out = stripBare(decodeForLinkCheck(out));
  }
  return out;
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
 * Idempotent on replies that already contain rendered authorized links from `sourcesById`.
 */
export function validateAndRenderTutorCitations(
  content: string,
  sourcesById: ReadonlyMap<string, TutorGtnResult>,
  failedJobTools: readonly string[] = [],
): CitationValidationResult {
  const {
    text: protectedText,
    placeholders,
    allowedIds,
  } = protectAuthorizedLinks(content, sourcesById, failedJobTools);
  const ids = [...protectedText.matchAll(REFERENCE_RE)].map((m) => m[1]);
  const hasAuthoredLink = isForbiddenGtnTarget(protectedText);

  const remaining = protectedText.replace(REFERENCE_RE, "");
  const standaloneMatches = [...protectedText.matchAll(REFERENCE_LINE_RE)];
  let misplaced = standaloneMatches.length !== ids.length;

  // Reject markers inside fenced code blocks.
  let fence = "";
  for (const line of protectedText.split(/\r?\n/)) {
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

  if (hasAuthoredLink || misplaced || hasUnknownId || hasMalformedMarker) {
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
      return !src || !isOnTopicForFailedTools(src, failedJobTools);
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

  const renderedProtected = htmlToMarkdown(
    protectedText.replace(REFERENCE_RE, (_, id: string) => {
      const source = sourcesById.get(id)!;
      const title = escapePlainMarkdown(source.title);
      const excerpt = source.excerpt ? escapePlainMarkdown(source.excerpt) : "";
      return `\n\n[${title}](<${source.url}>)` + (excerpt ? `\n\n> ${excerpt}` : "") + "\n\n";
    }),
  ).trim();

  const rendered = restoreAuthorizedLinks(renderedProtected, placeholders);
  return { ok: true, rendered, citedIds: [...new Set([...allowedIds, ...ids])] };
}

/**
 * Fail-closed renderer for final assistant replies at the transport boundary:
 * - Valid replies render verified `[[tutorial:ID]]` tokens into clickable Markdown links + excerpts.
 * - Invalid or off-topic replies strip all authored GTN URLs (every detected shape),
 *   malformed/unknown/off-topic markers, and any markers inside fenced code blocks,
 *   while preserving valid standalone markers and already-rendered authorized links.
 */
export function sanitizeTutorReplyFailClosed(
  content: string,
  sourcesById: ReadonlyMap<string, TutorGtnResult>,
  failedJobTools: readonly string[] = [],
): { text: string; ok: boolean; reason?: "invalid_reference" | "off_topic_job_citation" } {
  const checked = validateAndRenderTutorCitations(content, sourcesById, failedJobTools);
  if (checked.ok) {
    return { text: checked.rendered, ok: true };
  }

  const { text: protectedText, placeholders } = protectAuthorizedLinks(
    content,
    sourcesById,
    failedJobTools,
  );

  // Process line-by-line so markers inside fenced code blocks are stripped rather than rendered.
  let fence = "";
  const cleanedLines = protectedText.split(/\r?\n/).map((line) => {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const [, marker, suffix] = fenceMatch;
      if (!fence) {
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !suffix.trim()) {
        fence = "";
      }
      return stripForbiddenUrlsInText(line);
    }

    let next = stripForbiddenUrlsInText(line);
    if (fence) {
      // Never render tutorial markers inside code blocks.
      next = next.replace(ANY_TUTORIAL_MARKER_RE, "");
      return next;
    }

    // Only render valid standalone markers on their own line; strip inline or malformed markers.
    const standalone = next.match(/^\[\[tutorial:([a-zA-Z0-9_-]{4,64})\]\][ \t]*$/);
    if (standalone) {
      const id = standalone[1]!;
      const src = sourcesById.get(id);
      if (src && isOnTopicForFailedTools(src, failedJobTools)) {
        const title = escapePlainMarkdown(src.title);
        const excerpt = src.excerpt ? escapePlainMarkdown(src.excerpt) : "";
        const renderedLink = `[${title}](<${src.url}>)`;
        const key = `\uE000GTN_NEW_${placeholders.size + 1}\uE001`;
        placeholders.set(key, renderedLink);
        return `\n\n${key}` + (excerpt ? `\n\n> ${excerpt}` : "") + "\n\n";
      }
      return "";
    }

    next = next.replace(ANY_TUTORIAL_MARKER_RE, "");
    return next;
  });

  let finalBody = htmlToMarkdown(cleanedLines.join("\n"));
  // Final fail-closed sweep on any remaining forbidden URLs or markers outside protected links.
  finalBody = stripForbiddenUrlsInText(finalBody).replace(ANY_TUTORIAL_MARKER_RE, "");
  finalBody = restoreAuthorizedLinks(finalBody, placeholders)
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    text: finalBody,
    ok: false,
    reason: checked.reason,
  };
}

/**
 * Matches the start of any token that could grow into a `[[tutorial:...]]` marker
 * or a forbidden GTN URL across streaming text deltas.
 */
const STREAM_HOLD_RE =
  /\[\[?(?:t(?:u(?:t(?:o(?:r(?:i(?:a(?:l)?)?)?)?)?)?)?)?|https?:|\/\/|training(?:%2e|\.)|galaxyproject(?:%2e|\.)|gxy(?:%2e|\.)|training-material|topics\//i;

/**
 * Compute a safe learner-visible streaming prefix from accumulated raw assistant text.
 * Holds back any trailing incomplete line that could become a `[[tutorial:...]]` token,
 * Markdown link, or forbidden GTN URL, and runs `sanitizeTutorReplyFailClosed` on the
 * completed prefix so neither raw markers nor unverified URLs appear mid-stream.
 */
export function sanitizeTutorStreamingText(
  accumulatedRaw: string,
  sourcesById: ReadonlyMap<string, TutorGtnResult>,
  failedJobTools: readonly string[] = [],
): string {
  if (!accumulatedRaw) return "";
  const lastNewline = accumulatedRaw.lastIndexOf("\n");
  const completedPart = lastNewline >= 0 ? accumulatedRaw.slice(0, lastNewline + 1) : "";
  const trailingLine = lastNewline >= 0 ? accumulatedRaw.slice(lastNewline + 1) : accumulatedRaw;

  // Hold back the trailing partial line if it contains a potential marker, link, or GTN host fragment,
  // or if it ends with a partial bracket/URL prefix (`[`, `ht`, `http`, `/`, `tr`, `ga`, `gx`, `to`).
  const suspiciousTail =
    STREAM_HOLD_RE.test(trailingLine) ||
    /\[[^\]]*$/.test(trailingLine) ||
    /(?:^|[\s(<])(?:h(?:t(?:t(?:p(?:s)?)?)?)?|t(?:r(?:a(?:i(?:n(?:i(?:n(?:g)?)?)?)?)?)?)?|g(?:a(?:l(?:a(?:x(?:y)?)?)?)?|x(?:y)?)?|to(?:p(?:i(?:c(?:s)?)?)?)?)$/i.test(
      trailingLine,
    );

  const safeRaw = suspiciousTail ? completedPart : accumulatedRaw;
  if (!safeRaw) return "";
  return sanitizeTutorReplyFailClosed(safeRaw, sourcesById, failedJobTools).text;
}
