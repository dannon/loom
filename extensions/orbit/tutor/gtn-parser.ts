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
  parseRenameTargets,
  resolveUpstreamSteps,
  type InputSource,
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
    const tool = parts[reposIdx + 3];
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
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      i++;
      continue;
    }
    if (inFence) {
      i++;
      continue;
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
      let j = i;
      while (j < lines.length) {
        const candidate = lines[j];
        const closeMatch = candidate.match(
          new RegExp(`^${baseIndent}\\{:\\s*\\.([a-zA-Z0-9_-]+)\\s*\\}\\s*$`),
        );
        if (closeMatch) {
          closingClass = closeMatch[1];
          j++;
          break;
        }
        const quoteMatch = candidate.match(new RegExp(`^${baseIndent}> ?(.*)$`));
        if (quoteMatch) {
          blockLines.push(quoteMatch[1]);
          j++;
          continue;
        }
        // Blank line inside indented list block before closing `{: .question}`
        if (candidate.trim() === "" && j + 1 < lines.length) {
          const next = lines[j + 1];
          if (
            next.startsWith(`${baseIndent}>`) ||
            new RegExp(`^${baseIndent}\\{:\\s*\\.`).test(next)
          ) {
            blockLines.push("");
            j++;
            continue;
          }
        }
        break;
      }

      if (closingClass === "hands_on" || closingClass === "question") {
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
          kind: closingClass,
          section: currentSection,
          sectionLevel: currentSectionLevel,
          title,
          lines: blockLines,
        });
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
  outputNames: string[];
  /** Opened by a tool tag in another tool's parameter, so nothing was run here. */
  isReference: boolean;
}

function cleanLabel(raw: string): string {
  return raw
    .replace(/\{%\s*icon[^%]*%\}/g, "")
    .replace(/\*\*/g, "")
    .replace(/[*`]/g, "")
    .replace(/^["']|["']$/g, "")
    .replace(/:$/, "")
    .trim();
}

function extractBacktickValues(raw: string): string {
  const matches = [...raw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  if (matches.length > 0) return matches.join(", ");
  return cleanGtnText(raw.replace(/\*\*/g, "").replace(/[*_]/g, "")).trim();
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
      const qIndent = line.match(/^(\s*)>/)?.[1] ?? "";
      const qLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        if (new RegExp(`^${qIndent}\\{:\\s*\\.question\\s*\\}\\s*$`).test(cur)) {
          i++;
          break;
        }
        const m = cur.match(new RegExp(`^${qIndent}> ?(.*)$`));
        if (m) {
          qLines.push(m[1]);
          i++;
          continue;
        }
        if (cur.trim() === "") {
          qLines.push("");
          i++;
          continue;
        }
        break;
      }
      nestedQuestions.push(...parseQuestionBlock(qLines));
      continue;
    }
    // Skip nested tip/comment/details callouts inside hands-on boxes.
    if (/^\s*>\s*<(?:tip|comment|details)-title>/i.test(line)) {
      const indent = line.match(/^(\s*)>/)?.[1] ?? "";
      while (i < lines.length) {
        const cur = lines[i];
        i++;
        if (new RegExp(`^${indent}\\{:\\s*\\.(?:tip|comment|details)\\s*\\}\\s*$`).test(cur)) {
          break;
        }
      }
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

  for (const rawLine of bodyLines) {
    const ran = toolCalls.filter((c) => !c.isReference).pop();
    (ran?.outputNames ?? looseNames).push(...parseRenameTargets(rawLine));

    const toolMatch = rawLine.match(/\{%\s*tool\s+\[([^\]]+)\]\(([^)]+)\)\s*%\}/);
    if (toolMatch) {
      // `*"Label map"*: output of {% tool [X](id) %}` says where the running tool's input came
      // from. It still opens a step of its own, but that step must not be linked to.
      const reference = rawLine.match(
        /^\s*[-*]\s[^:]*\*\s*:(.*\b(?:of|from|by)\b.*\{%\s*tool.*)$/i,
      );
      const isReference = ran !== undefined && reference !== null;
      if (isReference) {
        ran.sources.push({
          text: reference[1],
          isDataset: /icon\s+param-(?:file|coll)/.test(rawLine),
        });
      }
      currentTool = {
        toolName: toolMatch[1].trim(),
        toolId: toolMatch[2].trim(),
        inputs: [],
        settings: [],
        sources: [],
        outputNames: [],
        isReference,
      };
      toolCalls.push(currentTool);
      paramStack = [];
      continue;
    }

    if (!currentTool) continue;

    // A new numbered step without a tool ends the current tool's parameter block.
    if (/^\s*\d+\.\s+/.test(rawLine)) {
      currentTool = null;
      paramStack = [];
      continue;
    }

    const bulletMatch = rawLine.match(/^(\s*)[-*]\s+(.*)$/);
    if (!bulletMatch) continue;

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
    currentTool.sources.push({
      text: valueStart === -1 ? (datasetIcon?.[1] ?? content) : content.slice(valueStart + 1),
      isDataset: datasetIcon !== null,
    });

    // Section / repeat container: `In *"Read 1 Adapters"*:` or `*"1: 3' (End) Adapters"*:`
    const sectionMatch = content.match(
      /^(?:In\s+)?(?:\{%\s*icon[^%]*%\}\s*)?\*"?([^*"\n]+?)"?\*:?\s*$/i,
    );
    if (sectionMatch) {
      const label = cleanLabel(sectionMatch[1]);
      if (label) paramStack.push({ indent, label });
      continue;
    }

    // Key-value parameter line:
    //   `{% icon param-file %} *"FASTQ/A file"*: `Reads` (Input dataset)`
    //   `*"Quality cutoff(s) (R1)"*: `20``
    const kvMatch = content.match(
      /^(?:\{%\s*icon\s+([^\s%]+)\s*%\}\s*)?\*"?([^*"\n]+?)"?\*\s*:\s*(.+)$/,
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
    const { toolCalls, nestedQuestions, hasUpload, expectedFormats, looseNames } =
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
        parseToolId,
      );
      if (!call.isReference) {
        toolSteps.push({
          id,
          toolName: call.toolName,
          repo: parsed.repo,
          tool: parsed.tool,
          outputNames: call.outputNames,
          inputText: call.sources.map((s) => s.text).join("\n"),
        });
      }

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
