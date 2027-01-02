/**
 * Pure TypeScript parser that turns a GTN `tutorial.md` file into a structured
 * `LessonSpec` draft ready for instructor review.
 *
 * Uses hands-on boxes as the authoritative source of steps, tool IDs/versions,
 * nested form-label parameters, and associated question/solution boxes. Pure
 * string processing with zero Node `fs` dependencies.
 */

import type {
  LessonInputExpectation,
  LessonQuestion,
  LessonSetting,
  LessonSpec,
  LessonStep,
  OutputParserKind,
} from "./types";
import {
  outputNameKey,
  parseConnection,
  parseMethods,
  parseRenames,
  resolveConnection,
  resolveUpstreamSteps,
  type Connection,
  type InputSource,
  type Rename,
  type UpstreamCandidate,
} from "./upstream";

export interface ParseGtnTutorialOptions {
  topic: string;
  tutorial: string;
  gtnCommit: string;
  workflows?: string[];
  /** Optional lesson ID override; defaults to `gtn-<topic>-<tutorial>`. */
  lessonId?: string;
  /** If true, omit non-tool upload/import boxes. Default false (keep upload steps). */
  toolsOnly?: boolean;
}

interface ParsedToolId {
  raw: string;
  owner?: string;
  repo: string;
  tool: string;
  version?: string;
}

/** Some tutorials link a tool by its URL, where "EMBOSS: seqret84" has a `%20`. */
function decodeToolName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Parse a Galaxy tool ID (ToolShed or short/local ID) into its normalized repo,
 * tool name, and version. ToolShed IDs follow:
 *   `toolshed.g2.bx.psu.edu/repos/<owner>/<repo>/<tool>/<version>`
 */
export function parseToolId(toolId: string): ParsedToolId {
  const trimmed = toolId.trim();
  const parts = trimmed.split("/").filter(Boolean);
  const reposIdx = parts.indexOf("repos");
  if (reposIdx !== -1 && parts.length >= reposIdx + 4) {
    const owner = parts[reposIdx + 1];
    const repo = parts[reposIdx + 2];
    const tool = decodeToolName(parts[reposIdx + 3]);
    const version = parts[reposIdx + 4];
    return { raw: trimmed, owner, repo: repo.toLowerCase(), tool: tool.toLowerCase(), version };
  }
  if (parts.length >= 2) {
    const version = parts[parts.length - 1];
    const tool = parts[parts.length - 2];
    return { raw: trimmed, repo: tool.toLowerCase(), tool: tool.toLowerCase(), version };
  }
  return { raw: trimmed, repo: trimmed.toLowerCase(), tool: trimmed.toLowerCase() };
}

export function inferOutputParser(repoOrTool?: string): OutputParserKind {
  if (!repoOrTool) return "generic";
  const key = repoOrTool.toLowerCase();
  if (key.includes("fastqc")) return "fastqc_data";
  if (key.includes("cutadapt")) return "cutadapt_report";
  if (key.includes("kraken2") || key.includes("bracken")) return "kraken2_report";
  return "generic";
}

interface Frontmatter {
  title?: string;
  level?: string;
  timeEstimation?: string;
  questions: string[];
  objectives: string[];
  keyPoints: string[];
}

function unquoteYaml(value: string): string {
  const s = value.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s
      .slice(1, -1)
      .replace(/\\U([0-9a-fA-F]{8})/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/\\"/g, '"');
  }
  return s;
}

function parseFrontmatter(markdown: string): { meta: Frontmatter; body: string } {
  const meta: Frontmatter = { questions: [], objectives: [], keyPoints: [] };
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { meta, body: markdown };

  const yamlText = match[1];
  const body = markdown.slice(match[0].length);
  const lines = yamlText.split(/\r?\n/);

  let currentList: "questions" | "objectives" | "keyPoints" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const keyMatch = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (keyMatch) {
      const [, key, rest] = keyMatch;
      currentList = null;
      if (key === "title") meta.title = unquoteYaml(rest);
      else if (key === "level") meta.level = unquoteYaml(rest);
      else if (key === "time_estimation") meta.timeEstimation = unquoteYaml(rest);
      else if (key === "questions") currentList = "questions";
      else if (key === "objectives") currentList = "objectives";
      else if (key === "key_points") currentList = "keyPoints";
      continue;
    }
    if (currentList) {
      const itemMatch = line.match(/^\s*-\s+(.*)$/);
      if (itemMatch) {
        meta[currentList].push(unquoteYaml(itemMatch[1]));
      } else if (/^\s{2,}\S/.test(line) && meta[currentList].length > 0) {
        const lastIdx = meta[currentList].length - 1;
        meta[currentList][lastIdx] = `${meta[currentList][lastIdx]} ${line.trim()}`;
      }
    }
  }
  return { meta, body };
}

/** Strip GTN Liquid/kramdown tags and image syntax for clean prose in questions/descriptions. */
export function cleanGtnText(raw: string): string {
  return raw
    .replace(/\{%\s*(?:snippet|cite|icon)[^%]*%\}/g, "")
    .replace(/\{%\s*tool\s+\[([^\]]+)\]\([^)]*\)+(?:\s*%\})?/g, "$1")
    .replace(/\{%\s*tool\s+([^%[]+?)\s*%\}/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "")
    .replace(/\{:\s*\.[^}]+\}/g, "")
    .replace(/\{\{\s*[^}]+\s*\}\}/g, "")
    .replace(/\s+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "step"
  );
}

interface KramdownBlock {
  kind: "hands_on" | "question" | "other";
  section: string;
  sectionLevel: number;
  title: string;
  lines: string[];
}

/** A code fence. With more backticks on the line, it is inline code such as "```'year'``` is". */
const FENCE = /^[\s>]*`{3,}[^`]*$/;

/** The class on a callout's closing line, however far that line is indented. */
function closerClass(line: string): string | null {
  return line.match(/^\s*\{:\s*\.([a-zA-Z0-9_-]+)\s*\}\s*$/)?.[1] ?? null;
}

/**
 * A callout is a hands-on or question box by its closing class. Authors also misspell the
 * class (`.hands-on`) or copy another box's closer, and then the title tag still says it.
 */
function boxKind(closingClass: string | null, lines: string[]): KramdownBlock["kind"] {
  if (closingClass === "hands_on" || closingClass === "question") return closingClass;
  const title = lines.find((l) => l.trim())?.match(/^\s*<(hands-on|question)-title>/i)?.[1];
  if (!title) return "other";
  return title.toLowerCase() === "question" ? "question" : "hands_on";
}

/**
 * How many lines from `lines[start]` finish a code fence that was opened inside a quote but
 * whose text lost its `>`, or 0. Left alone, the stray closing fence would read as an opening
 * one and hide every later box on the page.
 */
function unquotedFenceTail(lines: string[], start: number): number {
  for (let i = start; i < lines.length && !/^\s*>/.test(lines[i]); i++) {
    if (/^\s*```\s*$/.test(lines[i])) return i - start + 1;
    if (closerClass(lines[i]) !== null) return 0;
  }
  return 0;
}

/**
 * Read the callout that starts at `lines[start]`, inside a box whose own `>` is already
 * stripped. It ends where the quoting ends: closing lines are often indented differently
 * from the opening one, and waiting for an exact match loses the rest of the box.
 */
function readNestedCallout(lines: string[], start: number): { inner: string[]; next: number } {
  const inner: string[] = [];
  let i = start;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (closerClass(line) !== null) return { inner, next: i + 1 };
    const quoted = line.match(/^\s*> ?(.*)$/);
    if (quoted) {
      inner.push(quoted[1]);
    } else if (!line.trim()) {
      const following = lines.slice(i + 1).find((l) => l.trim());
      const continues =
        following !== undefined &&
        (closerClass(following) !== null ||
          (/^\s*>/.test(following) && !/^\s*>\s*<[a-z-]+-title>/i.test(following)));
      if (!continues) break;
      inner.push("");
    } else if (/^\s*(?:\d+\.|[-*])\s/.test(line)) {
      break;
    } else {
      // Wrapped text that lost its `>`; Markdown still reads it as part of the quote.
      inner.push(line.trim());
    }
  }
  return { inner, next: i };
}

/**
 * Extract top-level kramdown blockquote callouts (`> ...` closed by `{: .hands_on}`
 * or `{: .question}`) along with the active markdown heading above each block.
 */
function extractTopLevelBlocks(body: string): KramdownBlock[] {
  const lines = body.split(/\r?\n/);
  const blocks: KramdownBlock[] = [];
  let currentSection = "";
  let currentSectionLevel = 0;
  let inFence = false;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (FENCE.test(line)) {
      inFence = !inFence;
      i++;
      continue;
    }
    if (inFence) {
      i++;
      continue;
    }
    // Commented-out sections are not on the page, so a learner cannot follow their steps.
    if (/^ {0,3}<!--/.test(line)) {
      const end = lines.findIndex((l, n) => n >= i && l.includes("-->"));
      if (end !== -1) {
        i = end + 1;
        continue;
      }
    }
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      currentSectionLevel = headingMatch[1].length;
      currentSection = cleanGtnText(headingMatch[2]);
      i++;
      continue;
    }

    // Top-level GTN callout starts with `>` (possibly indented inside a list item,
    // e.g. `   > <question-title>` in taxonomic-profiling/tutorial.md).
    const startMatch = line.match(/^(\s*)>\s*(.*)$/);
    if (startMatch) {
      const baseIndent = startMatch[1];
      const blockLines: string[] = [];
      let closingClass: string | null = null;
      let inQuotedFence = false;
      let j = i;
      while (j < lines.length) {
        const candidate = lines[j];
        closingClass = closerClass(candidate);
        if (closingClass !== null) {
          j++;
          break;
        }
        const quoteMatch = candidate.match(new RegExp(`^${baseIndent} {0,3}> ?(.*)$`));
        if (quoteMatch) {
          if (FENCE.test(quoteMatch[1])) inQuotedFence = !inQuotedFence;
          blockLines.push(quoteMatch[1]);
          j++;
          continue;
        }
        const fenceTail = inQuotedFence ? unquotedFenceTail(lines, j) : 0;
        if (fenceTail > 0) {
          blockLines.push(...lines.slice(j, j + fenceTail));
          inQuotedFence = false;
          j += fenceTail;
          continue;
        }
        // Blank line inside indented list block before closing `{: .question}`
        if (candidate.trim() === "" && j + 1 < lines.length) {
          const next = lines[j + 1];
          if (next.startsWith(`${baseIndent}>`) || closerClass(next) !== null) {
            blockLines.push("");
            j++;
            continue;
          }
        }
        break;
      }

      const kind = boxKind(closingClass, blockLines);
      if (kind !== "other") {
        let title = "";
        if (blockLines.length > 0) {
          const titleMatch = blockLines[0].match(
            /<(?:hands-on|question)-title>(.*?)<\/(?:hands-on|question)-title>/i,
          );
          if (titleMatch) {
            title = cleanGtnText(titleMatch[1]);
          }
        }
        blocks.push({
          kind,
          section: currentSection,
          sectionLevel: currentSectionLevel,
          title,
          lines: blockLines,
        });
      }
      if (kind !== "other" || closingClass !== null) {
        i = j;
        continue;
      }
    }
    i++;
  }

  return blocks;
}

/**
 * Parse a `{: .question}` block (already stripped of its outer `> `) into one
 * or more `LessonQuestion` entries, separating nested `{: .solution}` blocks.
 */
function parseQuestionBlock(lines: string[]): LessonQuestion[] {
  const results: LessonQuestion[] = [];
  let promptLines: string[] = [];
  let solutionLines: string[] = [];
  let inSolution = false;

  const flush = () => {
    const prompt = cleanGtnText(promptLines.join("\n"));
    const solution = cleanGtnText(solutionLines.join("\n"));
    if (prompt) {
      results.push(solution ? { prompt, solution } : { prompt });
    }
    promptLines = [];
    solutionLines = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/^\s*<question-title>.*?<\/question-title>\s*/i, "");
    if (!inSolution) {
      const solStart = line.match(/^\s*>\s*<solution-title>.*?<\/solution-title>\s*(.*)$/i);
      if (solStart) {
        inSolution = true;
        if (solStart[1].trim()) solutionLines.push(solStart[1].trim());
        continue;
      }
      if (/^\s*\{:\s*\.question\s*\}\s*$/.test(line)) continue;
      promptLines.push(line);
    } else {
      if (/^\s*\{:\s*\.solution\s*\}\s*$/.test(line)) {
        inSolution = false;
        flush();
        continue;
      }
      const stripped = line.replace(/^\s*>\s?/, "");
      solutionLines.push(stripped);
    }
  }
  flush();
  return results;
}

interface ParsedToolCall {
  toolName: string;
  toolId: string;
  inputs: LessonInputExpectation[];
  settings: LessonSetting[];
  /** Raw value text that may say which earlier step an input came from. */
  sources: InputSource[];
  renames: Rename[];
  /** The number a reader sees on this item of the box. */
  itemNumber?: number;
}

/** Drop quotes left over at the ends of a label, but not the end of "default is 'x'". */
function trimStrayQuotes(label: string): string {
  let text = label.trim();
  for (const quote of ['"', "'"]) {
    const count = text.split(quote).length - 1;
    const wraps = count === 2 && text.startsWith(quote) && text.endsWith(quote);
    if (wraps) text = text.slice(1, -1).trim();
    else if (count % 2 === 1 && text.endsWith(quote)) text = text.slice(0, -1).trim();
    else if (count % 2 === 1 && text.startsWith(quote)) text = text.slice(1).trim();
  }
  return text;
}

function cleanLabel(raw: string): string {
  const text = raw
    .replace(/\{%\s*icon[^%]*%\}/g, "")
    .replace(/\*\*/g, "")
    .replace(/\\?[*`]/g, "");
  return trimStrayQuotes(text).replace(/:$/, "").trim();
}

function extractBacktickValues(raw: string): string {
  const matches = [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  if (matches.length > 0) return matches.join(", ");
  return cleanGtnText(raw.replace(/\*\*/g, "").replace(/[*_]/g, "")).trim();
}

/** "2. Set the following parameters:", as opposed to an item that names a tool or workflow. */
function introducesParameters(line: string): boolean {
  return (
    /\b(?:set|select|choose|use|enter|change)\s+the\s+following\s+(?:\w+\s+)?(?:parameters|settings|options)\b/i.test(
      line,
    ) && !/\*\*|\{%\s*(?:icon\s+)?tool|workflow/i.test(line)
  );
}

/** Prose or a value, as opposed to a list item, a quote, a tag or a fence. */
function isTextLine(line: string): boolean {
  return /^\s*[^\s>]/.test(line) && !/^\s*(?:\{:|\{%\s*snippet|!\[|<|```)/.test(line);
}

/**
 * The value under a parameter line that ends in its colon, which authors do when the value is
 * long: a quoted value, possibly wrapped, or a code block. Empty when a list follows instead.
 */
function readValueBelow(lines: string[], start: number): string {
  if (/^\s*```[^`]*$/.test(lines[start] ?? "")) {
    const end = lines.findIndex((l, i) => i > start && /^\s*```\s*$/.test(l));
    if (end === -1) return "";
    const code = lines.slice(start + 1, end);
    const indents = code.filter((l) => l.trim()).map((l) => l.search(/\S/));
    const margin = Math.min(...indents);
    return code
      .map((l) => l.slice(margin).trimEnd())
      .join("\n")
      .trim();
  }
  const text: string[] = [];
  for (let i = start; i < lines.length; i++) {
    if (!isTextLine(lines[i]) || /^\s*(?:[-*]|\d+\.)\s/.test(lines[i])) break;
    text.push(lines[i].trim());
  }
  // Unquoted prose here is a remark on the heading as often as it is a value.
  const value = text.join(" ");
  return value.includes("`") ? extractBacktickValues(value) : "";
}

/**
 * Parse a single `{: .hands_on}` block into tool calls + any nested question boxes.
 */
function parseHandsOnBlock(lines: string[]): {
  toolCalls: ParsedToolCall[];
  nestedQuestions: LessonQuestion[];
  hasUpload: boolean;
  expectedFormats: string[];
  /** Rename targets in a box, or part of one, that has run no tool yet. */
  looseNames: string[];
  /** Inputs the box wires up in the workflow editor. */
  connections: Connection[];
} {
  const toolCalls: ParsedToolCall[] = [];
  const nestedQuestions: LessonQuestion[] = [];
  const expectedFormats = new Set<string>();

  // First extract any nested `> <question-title>` blocks inside the hands-on box,
  // leaving the non-question lines for tool/parameter parsing.
  const bodyLines: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*>\s*<question-title>/i.test(line)) {
      const { inner, next } = readNestedCallout(lines, i);
      nestedQuestions.push(...parseQuestionBlock(inner));
      i = next;
      continue;
    }
    // Skip nested tip/comment/details callouts inside hands-on boxes.
    if (/^\s*>\s*<(?:tip|comment|details)-title>/i.test(line)) {
      i = readNestedCallout(lines, i).next;
      continue;
    }
    bodyLines.push(line);
    i++;
  }

  // Detect dataset formats mentioned for upload steps.
  const fullText = bodyLines.join("\n");
  const hasUpload =
    /\b(?:import|upload)\b/i.test(fullText) &&
    /zenodo\.org|datasets_import|fastqsanger|fastq|fasta/i.test(fullText);
  if (/fastqsanger\.gz/i.test(fullText)) expectedFormats.add("fastqsanger.gz");
  if (/\.fastq\.gz|\.fastq-\d+\.gz/i.test(fullText)) {
    expectedFormats.add("fastqsanger.gz");
    expectedFormats.add("fastqsanger");
  } else if (/\.fastq\b/i.test(fullText)) {
    expectedFormats.add("fastqsanger");
  }

  // Parse numbered/bulleted items looking for `{% tool [Name](id) %}` and its indented params.
  let currentTool: ParsedToolCall | null = null;
  let paramStack: { indent: number; label: string }[] = [];
  const looseNames: string[] = [];
  const numbered = bodyLines.flatMap((l) => l.match(/^(\s*)\d+\.\s/)?.[1].length ?? []);
  const itemIndent = Math.min(...numbered);
  let itemCount = 0;
  const connections = bodyLines.flatMap((line, n) => {
    const start = line.match(/^\s*[-*]\s+(connect\s.*)$/i)?.[1];
    if (!start) return [];
    // The receiving tool is often on the next line.
    const next = bodyLines[n + 1] ?? "";
    const wrapped = /^\s*(?:[-*]|\d+\.)\s/.test(next) ? "" : ` ${next.trim()}`;
    return parseConnection(start + wrapped) ?? [];
  });
  // The input text a wrapped line would continue.
  let openSource: InputSource | null = null;

  for (const [lineIndex, rawLine] of bodyLines.entries()) {
    const ran = toolCalls.at(-1);
    const renames = parseRenames(rawLine);
    if (ran) ran.renames.push(...renames);
    else looseNames.push(...renames.map((r) => r.to));

    const item = rawLine.match(/^(\s*)(\d+)\.\s/);
    const isItem = item !== null && item[1].length === itemIndent;
    if (isItem) itemCount++;

    // A tag may lack its closing `%}`. On a numbered line it is still the tool to run; in a
    // parameter it only says where an input comes from.
    const toolMatch =
      rawLine.match(/\{%\s*tool\s+\[([^\]]+)\]\(([^)]+)\)\s*%\}/) ??
      rawLine.match(/^\s*\d+\.\s.*?\{%\s*tool\s+\[([^\]]+)\]\(([^)]+)\)/);
    // `*"Label map"*: output of {% tool [X](id) %}` says where the running tool's input came
    // from. Nothing is run there, so the line is read as any other parameter.
    const isReference =
      ran !== undefined &&
      /^\s*[-*]\s[^{]*(?:\{%\s*icon[^%]*%\}[^{]*)?\*\s*:.*\b(?:of|from|by)\b.*\{%\s*tool/i.test(
        rawLine,
      );
    if (toolMatch && !isReference) {
      currentTool = {
        toolName: toolMatch[1].trim(),
        toolId: toolMatch[2].trim(),
        inputs: [],
        settings: [],
        sources: [],
        renames: [],
        // Markdown numbers a list by position. Where the source disagrees (other than by
        // writing "1." throughout), "step 3" could mean either item.
        itemNumber: isItem && [1, itemCount].includes(Number(item[2])) ? itemCount : undefined,
      };
      toolCalls.push(currentTool);
      paramStack = [];
      openSource = null;
      continue;
    }

    if (!currentTool) continue;

    // A new numbered step without a tool ends the current tool's parameter block, unless it
    // only introduces that tool's parameters.
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      if (introducesParameters(rawLine)) continue;
      currentTool = null;
      paramStack = [];
      openSource = null;
      continue;
    }

    const bulletMatch = rawLine.match(/^(\s*)[-*]\s+(.*)$/);
    if (!bulletMatch) {
      // Authors wrap long lines, often right before the tool an input comes from.
      if (openSource && isTextLine(rawLine)) openSource.text += ` ${rawLine.trim()}`;
      else openSource = null;
      continue;
    }
    openSource = null;

    const indent = bulletMatch[1].length;
    const content = bulletMatch[2].trim();
    if (!content) continue;

    // Pop stack entries at or deeper than current indent.
    while (paramStack.length > 0 && paramStack[paramStack.length - 1].indent >= indent) {
      paramStack.pop();
    }

    const datasetIcon = content.match(/^\{%\s*icon\s+param-(?:files?|collection)\s*%\}(.*)$/);
    // Everything after the label, so a bold label is not read as a tool name.
    const valueStart = content.search(/\*\s*:|:\*\*/);
    // Some tutorials write `"SNP Track Data" to `value`` instead of `*"Label"*: `value``.
    const plainPair = content.match(/^"([^"]+)"\s+to\s+(`.*)$/);
    openSource = {
      text:
        plainPair?.[2] ??
        (valueStart === -1 ? (datasetIcon?.[1] ?? content) : content.slice(valueStart + 1)),
      isDataset: datasetIcon !== null,
      label: plainPair?.[1] ?? (valueStart === -1 ? undefined : content.slice(0, valueStart)),
    };
    currentTool.sources.push(openSource);

    // Section / repeat container: `In *"Read 1 Adapters"*:` or `*"1: 3' (End) Adapters"*:`
    const sectionMatch = content.match(
      /^(?:In\s+)?(?:\{%\s*icon[^%]*%\}\s*)?\*"?([^*"\n]+?)"?\*:?\s*$/i,
    );
    if (sectionMatch) {
      const label = cleanLabel(sectionMatch[1]);
      const isParameter = /\*\s*:$/.test(content) && !datasetIcon && !/^In\s/i.test(content);
      const expectedValue = isParameter ? readValueBelow(bodyLines, lineIndex + 1) : "";
      if (label && expectedValue) {
        currentTool.settings.push({
          labelPath: [...paramStack.map((p) => p.label), label],
          expectedValue,
          importance: "notable",
        });
      }
      if (label) paramStack.push({ indent, label });
      continue;
    }

    // Key-value parameter line:
    //   `{% icon param-file %} *"FASTQ/A file"*: `Reads` (Input dataset)`
    //   `*"Quality cutoff(s) (R1)"*: `20``
    const kvMatch =
      content.match(/^(?:\{%\s*icon\s+([^\s%]+)\s*%\}\s*)?\*"?([^*"\n]+?)"?\*\s*:\s*(.+)$/) ??
      // A label can hold quotes or an asterisk of its own. Two labels on one line are not one.
      content.match(
        /^(?:\{%\s*icon\s+([^\s%]+)\s*%\}\s*)?\*"((?:(?!"\*\s)[^\n])+?)"\s*\*\s*:\s*(.+)$/,
      );
    if (kvMatch) {
      const iconKind = (kvMatch[1] ?? "").toLowerCase();
      const rawLabel = cleanLabel(kvMatch[2]);
      const rawValue = kvMatch[3].trim();
      if (!rawLabel) continue;

      const labelPath = [...paramStack.map((p) => p.label), rawLabel];

      // Dataset/collection inputs vs scalar settings
      if (
        iconKind === "param-file" ||
        iconKind === "param-files" ||
        iconKind === "param-collection"
      ) {
        currentTool.inputs.push({
          labelPath,
          description: cleanGtnText(rawValue),
          isCollection: iconKind === "param-collection",
        });
      } else {
        const expectedValue = extractBacktickValues(rawValue);
        currentTool.settings.push({
          labelPath,
          expectedValue,
          importance: "notable",
        });
        // Conditionals (e.g. `*"Single-end or Paired-end reads?"*: Single-end`) often have
        // child parameters nested underneath; push the label onto the stack as a parent.
        paramStack.push({ indent, label: rawLabel });
      }
    }
  }

  return {
    toolCalls,
    nestedQuestions,
    hasUpload,
    expectedFormats: [...expectedFormats],
    looseNames,
    connections,
  };
}

/**
 * Parse a GTN `tutorial.md` string into a structured `LessonSpec` draft.
 */
export function parseGtnTutorialMarkdown(
  markdown: string,
  options: ParseGtnTutorialOptions,
): LessonSpec {
  const { meta, body } = parseFrontmatter(markdown);
  const blocks = extractTopLevelBlocks(body);
  const steps: LessonStep[] = [];
  const toolSteps: UpstreamCandidate[] = [];
  const uploadNames = new Set<string>();

  for (const block of blocks) {
    if (block.kind === "question") {
      const questions = parseQuestionBlock(block.lines);
      if (questions.length > 0 && steps.length > 0) {
        // Attach standalone question boxes to the most recent step in the tutorial.
        steps[steps.length - 1].questions.push(...questions);
      }
      continue;
    }

    if (block.kind !== "hands_on") continue;
    const { toolCalls, nestedQuestions, hasUpload, expectedFormats, looseNames, connections } =
      parseHandsOnBlock(block.lines);
    for (const name of looseNames) uploadNames.add(outputNameKey(name));

    if (toolCalls.length === 0) {
      if (!options.toolsOnly && hasUpload) {
        const index = steps.length + 1;
        steps.push({
          id: `step-${String(index).padStart(2, "0")}-${slugify(block.title || "upload")}`,
          index,
          section: block.section,
          title: block.title || "Data upload",
          kind: "upload",
          expectedFormats: expectedFormats.length > 0 ? expectedFormats : undefined,
          inputs: [],
          settings: [],
          upstreamStepIds: [],
          outputParser: "generic",
          questions: nestedQuestions,
        });
      }
      continue;
    }

    const boxSteps = new Map<number, string>();
    const firstInBox = toolSteps.length;
    for (let t = 0; t < toolCalls.length; t++) {
      const call = toolCalls[t];
      const parsed = parseToolId(call.toolId);
      const index = steps.length + 1;
      const stepSlug = slugify(parsed.repo || call.toolName);
      const stepTitle =
        toolCalls.length === 1
          ? block.title || call.toolName
          : `${block.title || block.section}: ${call.toolName}`;

      const id = `step-${String(index).padStart(2, "0")}-${stepSlug}`;
      const upstreamStepIds = resolveUpstreamSteps(
        call.sources,
        toolSteps,
        uploadNames,
        boxSteps,
        parseToolId,
      );
      if (call.itemNumber !== undefined) boxSteps.set(call.itemNumber, id);
      const outputNames: string[] = [];
      for (const { from, to } of call.renames) {
        // "Rename `image` to `raw image`" may be about a dataset from before this step.
        const old = from === undefined ? "" : outputNameKey(from);
        const isOld = (name: string) => old !== "" && outputNameKey(name) === old;
        const owner = outputNames.some(isOld)
          ? undefined
          : toolSteps.filter((s) => s.outputNames.some(isOld)).pop();
        if (owner) owner.outputNames.push(to);
        else if (old && uploadNames.has(old) && !outputNames.some(isOld)) {
          uploadNames.add(outputNameKey(to));
        } else outputNames.push(to);
      }
      toolSteps.push({
        id,
        toolName: call.toolName,
        repo: parsed.repo,
        tool: parsed.tool,
        boxTitle: block.title,
        outputNames,
        methods: call.settings.flatMap((s) => parseMethods(s.expectedValue)),
        inputText: call.sources.map((s) => s.text).join("\n"),
      });

      steps.push({
        id,
        index,
        section: block.section,
        title: stepTitle,
        kind: "tool",
        toolName: call.toolName,
        toolId: parsed.raw,
        toolRepo: parsed.repo,
        toolVersion: parsed.version,
        inputs: call.inputs,
        settings: call.settings,
        upstreamStepIds,
        outputParser: inferOutputParser(parsed.repo || parsed.tool),
        // Attach nested questions to the final tool in the hands-on box.
        questions: t === toolCalls.length - 1 ? nestedQuestions : [],
      });
    }

    for (const connection of connections) {
      const ends = resolveConnection(connection, toolSteps.slice(firstInBox));
      const target = steps.find((s) => s.id === ends?.to);
      if (!ends || !target) continue;
      const ids = new Set([...target.upstreamStepIds, ends.from]);
      target.upstreamStepIds = steps.filter((s) => ids.has(s.id)).map((s) => s.id);
    }
  }

  return {
    schemaVersion: 1,
    id: options.lessonId ?? `gtn-${slugify(options.topic)}-${slugify(options.tutorial)}`,
    title: meta.title || options.tutorial,
    level: meta.level,
    timeEstimation: meta.timeEstimation,
    objectives: meta.objectives,
    keyPoints: meta.keyPoints,
    source: {
      topic: options.topic,
      tutorial: options.tutorial,
      gtnCommit: options.gtnCommit,
      workflows: options.workflows,
    },
    reviewed: false,
    steps,
  };
}
