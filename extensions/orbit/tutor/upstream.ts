/**
 * Works out which earlier lesson steps a step's inputs come from, using what the
 * tutorial says about them: "output of **Cutadapt**", "output of the previous
 * step", "output from step 2", or the name an earlier output was renamed to.
 *
 * An input whose origin the text does not settle gets no link, because a wrong
 * upstream step is worse for a learner than a missing one.
 */

export interface UpstreamCandidate {
  id: string;
  toolName: string;
  repo: string;
  tool: string;
  /** Title of the hands-on box that ran it; some tutorials cite that instead of the tool. */
  boxTitle?: string;
  /** Names the tutorial gives this step's outputs. */
  outputNames: string[];
  /** Functions its settings select, e.g. `pp.knn`; suites are often cited by these. */
  methods: string[];
  /** What the tutorial says about this step's own inputs; tells tagged runs apart. */
  inputText: string;
}

export interface InputSource {
  /** Tutorial text for the value, with Liquid tags still in place. */
  text: string;
  /** Marked with a dataset icon, so a tool named in the text can only be its origin. */
  isDataset: boolean;
  /** The parameter it fills, when the line gives one. */
  label?: string;
}

/** Raw tool output names, shared by too many tools to identify a step. */
const GENERIC_OUTPUT_NAMES = new Set([
  "output",
  "outputs",
  "outfile",
  "outfile1",
  "outfile2",
  "result",
]);

const STOP_WORDS = new Set(["a", "an", "and", "the", "of", "to", "tool"]);

const ORDINALS: Record<string, number> = { first: 0, second: 1, third: 2, fourth: 3 };

// The ID is optional: `{% tool MarkDuplicates %}` only names the tool.
const TOOL_TAG = /\{%\s*tool\s+(?:\[([^\]]+)\]\(([^)]+)\)+|([^[\]%]+?))\s*%\}/;
const MENTION = new RegExp(`${TOOL_TAG.source}|\\*\\*([^*]+)\\*\\*|__([^_]+(?:_[^_]+)*)__`, "g");

const OUTPUT_BEFORE =
  /\b(?:(?:outputs?|results?|files?|datasets?|collections?)\b[^.;]*\b(?:of|from|by)|(?:produced|generated|created|computed)\s+(?:by|with|from|using))\b[^.;]*$/i;
/** "the output of filtering the **CalMD** outputs" comes from the filter, not from CalMD. */
const PROCESSED_BEFORE =
  /\b(?:of|from|by)\s+(?!(?:running|using|launching|executing)\b)\w+ing\s+(?:the\s+)?$/i;
// Also "**fastp** `Paired-end output`".
const OUTPUT_AFTER = /^\s*(?:tool\s+)?(?:`[^`]*\b)?(?:outputs?|results?)\b/i;

function key(name: string): string {
  return name
    .toLowerCase()
    .replace(/\btool\s*$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

function words(name: string): string[] {
  return (name.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w));
}

function backtickNames(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
}

/** Text in single quotes. A quote mark next to a letter on its outer side is an apostrophe. */
const SINGLE_QUOTED = /(?<!\w)'([^'`]+)'(?!\w)/;

function singleQuotedNames(text: string): string[] {
  const plain = text.replace(/`[^`]*`/g, " ");
  return [...plain.matchAll(new RegExp(SINGLE_QUOTED, "g"))].map((m) => m[1].trim());
}

/** Library functions a setting's value names: "Compute a graph, using 'pp.knn'". */
export function parseMethods(value: string): string[] {
  return [...value.matchAll(/['(]([a-z]\w*(?:\.[a-z]\w*)+)[')]/gi)].map((m) => m[1]);
}

function stripIcons(text: string): string {
  return text.replace(/\{%\s*icon[^%]*%\}/g, " ").replace(/\s+/g, " ");
}

export interface Rename {
  /** The dataset being renamed, when the line quotes its current name. */
  from?: string;
  to: string;
}

/**
 * Names given to an output by a "Rename the output to `X`" line, or by the
 * rename snippet's `name` argument.
 */
export function parseRenames(line: string): Rename[] {
  const snippet = line.match(/(?:datasets|collections)_rename\.md[^%]*\bname="([^"]+)"/);
  if (snippet) return [{ to: snippet[1].trim() }];
  if (/\{%\s*snippet/.test(line)) return [];
  // `*"Rename sequence names in output file"*: `Yes`` is a tool's setting.
  if (/^\s*[-*]\s+(?:\{%\s*icon[^%]*%\}\s*)?\*"?[^*]*\*\s*:/.test(line)) return [];
  const start = line.search(/\brenam(?:e|ing)\b/i);
  if (start === -1 || /\bhistory\b/i.test(line.replace(/\([^)]*\)/g, ""))) return [];

  const text = stripIcons(line.slice(start)).replace(/\*\*/g, "");
  const quoted = [
    ...text.matchAll(new RegExp(`\`([^\`]+)\`|"([^"]+)"|${SINGLE_QUOTED.source}`, "g")),
  ];
  // "Rename `A` to `B`": only what follows the first "to"/"as" is a new name.
  const preposition = text.match(/\s(?:to|as|into)\s/);
  const from = preposition?.index ?? 0;
  const names = (matches: RegExpExecArray[]) => matches.map((m) => (m[1] ?? m[2] ?? m[3]).trim());
  const old = names(quoted.filter((m) => m.index < from));
  return names(quoted.filter((m) => m.index >= from)).map((to) =>
    old.length === 1 ? { from: old[0], to } : { to },
  );
}

/** "Convert compressed to uncompressed" and its reverse share every word but are two tools. */
function isReordered(a: string, b: string): boolean {
  const [x, y] = [words(a), words(b)];
  return x.join(" ") !== y.join(" ") && x.sort().join(" ") === y.sort().join(" ");
}

/** Earlier steps that ran the named tool, oldest first. */
function stepsForTool(
  name: string,
  earlier: UpstreamCandidate[],
  options: { toolId?: { repo: string; tool: string }; allowPartial: boolean },
): UpstreamCandidate[] {
  const { toolId } = options;
  if (toolId) return earlier.filter((s) => s.repo === toolId.repo && s.tool === toolId.tool);

  const wanted = key(name);
  if (!wanted) return [];
  const byName = earlier.filter((s) => key(s.toolName) === wanted);
  if (byName.length > 0) return byName;
  const byId = earlier.filter((s) => key(s.tool) === wanted || key(s.repo) === wanted);
  if (byId.length > 0) return byId;
  // "Kraken" for Kraken2: the bare name of a tool whose title carries its major version.
  const versioned = earlier.filter((s) => key(s.toolName).replace(/\d+$/, "") === wanted);
  if (versioned.length > 0) return versioned;
  // "Filter" for Filter1: Galaxy's oldest tools carry a number in their ID.
  const numberedId = earlier.filter((s) => key(s.tool).replace(/\d+$/, "") === wanted);
  if (numberedId.length > 0) return numberedId;
  const byMethod = earlier.filter((s) => s.methods.some((m) => key(m) === wanted));
  if (byMethod.length > 0) return byMethod;
  if (!options.allowPartial) return [];

  const wantedWords = words(name);
  if (wantedWords.length === 0) return [];
  const partial = earlier.filter((s) => {
    if (isReordered(name, s.toolName)) return false;
    const toolWords = words(s.toolName);
    return (
      wantedWords.every((w) => toolWords.includes(w)) ||
      // One-word tools ("Filter") would otherwise claim any longer name containing the word.
      (toolWords.length > 1 && toolWords.every((w) => wantedWords.includes(w)))
    );
  });
  // A shortened name only identifies a tool when a single tool fits it.
  if (partial.length > 0) {
    return new Set(partial.map((s) => `${s.repo}/${s.tool}`)).size === 1 ? partial : [];
  }
  // "log1p" for `pp.log1p`, unless another module has one too (`tl.umap`, `pl.umap`).
  const isShort = (m: string) => key(m.split(".").pop() ?? "") === wanted;
  const methods = new Set(earlier.flatMap((s) => s.methods.filter(isShort)));
  return methods.size === 1 ? earlier.filter((s) => s.methods.some(isShort)) : [];
}

/**
 * Runs from the hands-on box whose title has all of these words, for "output of
 * **PepPointer - SAV**" and a box called "PepPointer for SAV-derived peptides".
 */
function stepsForTitle(name: string, earlier: UpstreamCandidate[]): UpstreamCandidate[] {
  const wanted = words(name);
  if (wanted.length < 2) return [];
  const hits = earlier.filter((s) => {
    const title = words(s.boxTitle ?? "");
    return wanted.every((w) => title.includes(w));
  });
  return new Set(hits.map((s) => key(s.boxTitle ?? ""))).size === 1 ? hits : [];
}

/** Edits that turn one name into the other; two swapped letters count as one edit. */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/**
 * Runs of the one tool this name misspells: "Build lsit tool" for Build list. Tools that
 * differ by a letter exist (FASTA and FASTQ converters), so a format name must not change.
 */
function stepsForMisspelling(name: string, earlier: UpstreamCandidate[]): UpstreamCandidate[] {
  const wanted = key(name);
  const allowed = Math.floor(wanted.length / 7);
  const formats = (text: string) =>
    (text.match(/fast[aq]|[bcs]am|[bv]cf|bed|g[tf]f/gi) ?? []).join();
  const hits = earlier.filter((s) => {
    const tool = key(s.toolName);
    return (
      !isReordered(name, s.toolName) &&
      tool[0] === wanted[0] &&
      formats(tool) === formats(wanted) &&
      tool.replace(/\D/g, "") === wanted.replace(/\D/g, "") &&
      editDistance(wanted, tool) <= allowed
    );
  });
  return new Set(hits.map((s) => `${s.repo}/${s.tool}`)).size === 1 ? hits : [];
}

/** An output wired to an input in the workflow editor, by the names of the two tools. */
export interface Connection {
  from: string;
  to: string;
}

/** Reads "Connect the output of **4: Unzip** to the "Input" input of **5: Threshold image**". */
export function parseConnection(text: string): Connection | undefined {
  if (!/^\s*connect\s+the\s+output\b/i.test(text)) return undefined;
  const ends = [...stripIcons(text).matchAll(/\*\*\s*\d+:\s*([^*]+)\*\*/g)].map((m) => m[1].trim());
  return ends.length === 2 ? { from: ends[0], to: ends[1] } : undefined;
}

/**
 * The two steps of a connection. Only names count: editor numbers include the workflow's
 * inputs and shift while it is being built.
 */
export function resolveConnection(
  { from, to }: Connection,
  boxSteps: UpstreamCandidate[],
): { from: string; to: string } | undefined {
  const sources = stepsForTool(from, boxSteps, { allowPartial: false });
  const targets = stepsForTool(to, boxSteps, { allowPartial: false });
  if (sources.length !== 1 || targets.length !== 1) return undefined;
  if (boxSteps.indexOf(sources[0]) >= boxSteps.indexOf(targets[0])) return undefined;
  return { from: sources[0].id, to: targets[0].id };
}

function pickRun(
  runs: UpstreamCandidate[],
  before: string,
  names: string[],
  after = "",
): UpstreamCandidate | undefined {
  const named = runs.filter((s) => s.outputNames.some((n) => names.includes(key(n))));
  if (named.length > 0) return named[named.length - 1];
  const ordinal = before.match(/\b(first|second|third|fourth)\s*$/i)?.[1].toLowerCase();
  if (ordinal) return runs[ORDINALS[ordinal]];
  // Paired data run once per direction: "output of **dada** with `#forward` tag" is the
  // run that was itself given forward data. Galaxy tags follow the data downstream.
  const tag = after.match(/^[^*;,]*?\bwith\s+(?:the\s+)?`?#?(\w+)`?\s+tags?\b/i)?.[1];
  if (tag && runs.length > 1) {
    const tagged = runs.filter((s) => new RegExp(`\\b${tag}\\b`, "i").test(s.inputText));
    if (tagged.length > 0) return tagged[tagged.length - 1];
  }
  return runs[runs.length - 1];
}

/** Labels of settings that hold a name or pattern, which may equal a dataset's name by chance. */
const NAMING_LABEL =
  /\b(?:re)?names?\b|\b(?:titles?|identifiers?|keys?|regex|pattern|expression|prefix|suffix|annotations?|colou?r|method|level|tags?)\b/i;
const DATA_LABEL =
  /\b(?:files?|data|datasets?|collections?|inputs?|matrix|tables?|reads|sequences?|images?|genome|bam|bed|vcf|gff3?|gtf|fasta|fastq|pdb)\b/i;

/**
 * The run whose output was given the name that makes up this whole value: "`sorted fragments`"
 * for a dataset input that the tutorial does not mark with an icon.
 */
function runNamedByRename(
  { text, label }: InputSource,
  earlier: UpstreamCandidate[],
): UpstreamCandidate | undefined {
  const name = text.match(
    /^[\s:]*(?:select\s+)?(?:the\s+|your\s+)?`([^`]+)`\s*(?:files?|datasets?|collections?)?[\s.]*$/i,
  )?.[1];
  if (!name || !label || NAMING_LABEL.test(label)) return undefined;
  // A single plain word ("treated") is as likely to be a value as a dataset.
  if (!/\w[\s_.:-]+\w/.test(name.trim()) && !DATA_LABEL.test(label)) return undefined;
  const wanted = key(name);
  if (!wanted || GENERIC_OUTPUT_NAMES.has(wanted)) return undefined;
  return earlier.filter((s) => s.outputNames.some((n) => key(n) === wanted)).pop();
}

/**
 * Runs of the tool in a default dataset name. Galaxy uses the tool's own name there, which
 * tutorials may extend: "Text transformation on data 5" from "Text transformation with sed".
 */
function stepsForDefaultName(name: string, earlier: UpstreamCandidate[]): UpstreamCandidate[] {
  const exact = stepsForTool(name, earlier, { allowPartial: false });
  const cited = words(name);
  if (exact.length > 0 || cited.length < 2) return exact;
  const longer = earlier.filter((s) => {
    const toolWords = words(s.toolName);
    return cited.every((w, i) => toolWords[i] === w);
  });
  return new Set(longer.map((s) => `${s.repo}/${s.tool}`)).size === 1 ? longer : [];
}

/**
 * The run behind a value that is itself the name of a tool's output: Galaxy's default
 * "Snippy on collection 12 snps vcf file", or "Cut output file". Only an exact tool name
 * counts, because the value may as well be an ordinary setting.
 */
function runNamedByValue(
  { text, isDataset }: InputSource,
  earlier: UpstreamCandidate[],
  uploadNames: Set<string>,
): UpstreamCandidate | undefined {
  const value = text
    .replace(/^[\s:]+|[`*]/g, "")
    .replace(/^(?:select\s+)?(?:the\s+|your\s+)?/i, "")
    .replace(/[\s.]+$/, "");
  if (uploadNames.has(key(value))) return undefined;
  const renamed = earlier.filter((s) => s.outputNames.some((n) => key(n) === key(value)));

  // "X on data 61 with matched ID" was made from X's output by some other tool.
  const defaultName = value.match(
    /^(?:[^:]+: )?(.+?) on (?:(?:data|dataset|collection)\s*(?:\d+\b|[XYZN]+\b|\.{3}|…|$)|X+:)(?!\s+with\b)/,
  );
  // Some tools name outputs after a setting: "EBI SCXA Data Retrieval on E-MTAB-6945 genes.tsv".
  // One-word names ("Filter on ...") read too much like an ordinary setting.
  const customName = value.match(/^(\S+ .*?) on (?!(?:data|dataset|collection)\b)\S/)?.[1];
  if (customName && !defaultName && renamed.length === 0) {
    const runs = stepsForTool(customName, earlier, { allowPartial: false });
    if (runs.length === 1) return runs[0];
  }
  // "Trimmed and annotated file by NGSfilter".
  const maker = value.match(/\b(?:files?|datasets?|collections?)\s+(?:by|from)\s+(.+)$/i)?.[1];
  if (maker && !defaultName && renamed.length === 0) {
    const run = stepsForTool(maker, earlier, { allowPartial: false }).pop();
    if (run) return run;
  }
  const output =
    value.match(/^(.+?)\s+outputs?(?:\s+(?:files?|data|datasets?|collections?))?$/i) ??
    // "`#Concatenate` Merge Columns data file", where the first word is a tag on the data.
    (isDataset ? value.match(/^(?:#\w+\s+)*(.+?)\s+(?:data\s+files?|images?)$/i) : null);
  // "obitab on obiclean output file": the obitab run that was given obiclean's data.
  const [name, madeFrom] = defaultName ? [defaultName[1]] : (output?.[1].split(/\s+on\s+/) ?? []);
  if (!name) return undefined;
  if (renamed.length > 0) return renamed[renamed.length - 1];
  let runs =
    defaultName || isDataset
      ? stepsForDefaultName(name, earlier)
      : stepsForTool(name, earlier, { allowPartial: false });
  // "Cutadapt Read 1 Output": the tool, then which of its outputs.
  const parts = name.split(" ");
  for (let n = parts.length - 1; isDataset && !defaultName && runs.length === 0 && n > 0; n--) {
    const start = parts.slice(0, n).join(" ");
    // A renamed output may start with a tool's name: "CustomProDB Merged Fasta file output".
    runs = earlier.filter((s) => s.outputNames.some((o) => key(o) === key(start)));
    if (runs.length === 0) runs = stepsForTool(start, earlier, { allowPartial: false });
  }
  if (!madeFrom || runs.length < 2) return runs[runs.length - 1];
  const fed = runs.filter((s) => key(s.inputText).includes(key(madeFrom)));
  return fed[fed.length - 1];
}

/**
 * The run behind "`Single Cell Phenotyping`, an anndata file with ...": a tool's full name,
 * then words saying that a dataset is meant and not an option of that name.
 */
function runNamedByDescription(
  { text, label }: InputSource,
  earlier: UpstreamCandidate[],
): UpstreamCandidate | undefined {
  const name = text.match(
    /^[\s:]*`([^`]+)`,\s+(?:an?|the)\s+(?:\S+\s+){0,3}?(?:file|dataset|collection|output)\b/i,
  )?.[1];
  if (!name || !label || NAMING_LABEL.test(label) || words(name).length < 2) return undefined;
  return stepsForTool(name, earlier, { allowPartial: false }).pop();
}

/** The number in "the output from step 3" or "output of the first step". */
function citedStepNumber(text: string): number | undefined {
  const cited = text
    .replace(/[*_`]/g, "")
    .match(
      /\b(?:of|from|by|in|at)\s+(?:the\s+)?(?:step\s+(\d+)\b(?!\.\d)|(first|second|third|fourth)\s+step\b)(?!\s+of\b)/i,
    );
  if (!cited) return undefined;
  return cited[1] ? Number(cited[1]) : ORDINALS[cited[2].toLowerCase()] + 1;
}

function resolveSource(
  source: InputSource,
  earlier: UpstreamCandidate[],
  uploadNames: Set<string>,
  boxSteps: Map<number, string>,
  parseId: (toolId: string) => { repo: string; tool: string },
): string[] {
  const text = stripIcons(source.text);
  const names = backtickNames(text)
    .map(key)
    .filter((n) => n && !GENERIC_OUTPUT_NAMES.has(n));
  const found: string[] = [];

  let cursor = 0;
  for (const m of text.matchAll(MENTION)) {
    const before = text.slice(cursor, m.index);
    const after = text.slice(m.index + m[0].length);
    cursor = m.index + m[0].length;
    if (/^\s*workflow\b/i.test(after)) continue;
    if (PROCESSED_BEFORE.test(before)) continue;
    const saysOutput = OUTPUT_BEFORE.test(before) || OUTPUT_AFTER.test(after);
    // "`250` (from the **Show image info** result)" is a number read off a report, not an input.
    if (!source.isDataset && !(saysOutput && /\boutputs?\b/i.test(before + after))) continue;
    const name = m[1] ?? m[3] ?? m[4] ?? m[5];
    let runs = stepsForTool(name, earlier, {
      toolId: m[2] ? parseId(m[2]) : undefined,
      allowPartial: saysOutput,
    });
    if (runs.length === 0 && saysOutput && !m[2]) runs = stepsForTitle(name, earlier);
    if (runs.length === 0 && saysOutput && !m[2]) runs = stepsForMisspelling(name, earlier);
    const run = pickRun(runs, before, names, after);
    if (run) found.push(run.id);
  }
  if (found.length > 0) return found;

  const stepNumber = citedStepNumber(text);
  const citedStep = stepNumber === undefined ? undefined : boxSteps.get(stepNumber);
  if (citedStep && (source.isDataset || /\boutputs?\b/i.test(text))) return [citedStep];

  // The same phrase without bold: "output of last Cut".
  const plain = text.match(
    /\boutputs?\s+(?:(?:datasets?|files?|collections?)\s+)?(?:of|from)\s+(?:the\s+)?((?:first|second|third|fourth|last|latest|previous)\s+)?(?:"([^"]+)"|([^`*_{}().,;]+))/i,
  );
  if (plain) {
    const phrase = (plain[2] ?? plain[3]).trim().split(" ");
    for (let n = phrase.length; n > 0; n--) {
      const runs = stepsForTool(phrase.slice(0, n).join(" "), earlier, { allowPartial: false });
      const run = pickRun(runs, plain[1] ?? "", names);
      if (run) return [run.id];
    }
    const titled = plain[2] ? stepsForTitle(plain[2], earlier).pop() : undefined;
    if (titled) return [titled.id];
  }
  const namedRun =
    runNamedByValue({ ...source, text }, earlier, uploadNames) ??
    (source.isDataset
      ? undefined
      : (runNamedByRename({ ...source, text }, earlier) ??
        runNamedByDescription({ ...source, text }, earlier)));
  if (namedRun) return [namedRun.id];

  const fromPrevious =
    /\b(?:of|from|by)\s+(?:the\s+|our\s+)?previous\s+(?:step|tool|job|task)\b/i.test(text);
  const isDataset = source.isDataset || fromPrevious || /\boutputs?\s+(?:of|from)\b/i.test(text);
  if (!isDataset || /\binput dataset\b/i.test(text)) return [];

  const givenName = (wanted: string) =>
    earlier.filter((s) => s.outputNames.some((n) => key(n) === wanted));
  const quotedNames = [
    ...backtickNames(text),
    ...(source.isDataset ? singleQuotedNames(text) : []),
  ];
  for (const quoted of quotedNames) {
    // "`spots.tsv`" for the output renamed to "spots".
    const bare = quoted.replace(/\.[a-z][a-z0-9]{1,6}(?:\.gz)?$/i, "");
    const isExact =
      givenName(key(quoted)).length > 0 ||
      uploadNames.has(key(quoted)) ||
      stepsForTool(quoted, earlier, { allowPartial: false }).length > 0;
    const name = isExact ? quoted : bare;
    const wanted = key(name);
    if (!wanted || GENERIC_OUTPUT_NAMES.has(wanted)) continue;
    const renamed = givenName(wanted);
    if (renamed.length > 0) {
      found.push(renamed[renamed.length - 1].id);
      continue;
    }
    if (uploadNames.has(wanted)) continue;
    // Galaxy's default output names: "Cutadapt on data 3: Report", "Report: Kraken2 on data 3".
    const defaultName = name.match(/^(?:[^:]+: )?(.+?) on (?:data|dataset|collection)\b/i);
    if (defaultName) {
      const run = pickRun(stepsForTool(defaultName[1], earlier, { allowPartial: false }), "", []);
      if (run) found.push(run.id);
      continue;
    }
    // "Filter on y_train": the run that was given y_train, when there are several.
    const [, tool, given] = name.match(/^(.+?) on (\S+)$/i) ?? [];
    const runs = tool ? stepsForTool(tool, earlier, { allowPartial: false }) : [];
    if (runs.length > 0) {
      const fed = runs.filter((s) => key(s.inputText).includes(key(given)));
      const named = runs.length === 1 ? runs[0] : fed.pop();
      if (named) found.push(named.id);
      continue;
    }
    // "output of `Samtools view`": a dataset called exactly like a tool that was run.
    const run = stepsForTool(name, earlier, { allowPartial: false }).pop();
    if (run) found.push(run.id);
  }
  if (found.length > 0) return found;

  // "`variants.sqlite` from CustomProDB", "`Bed file from the Pep Pointer tool`".
  if (source.isDataset) {
    const origin = text
      .replace(/[`"*]/g, "")
      .match(/.*\b(?:from|of|by)\s+(?:the\s+)?(?:tool\s+)?(.+?)[\s.]*$/i)?.[1];
    const run = stepsForTool(origin ?? "", earlier, { allowPartial: false }).pop();
    if (run) return [run.id];

    // "GRO file produced by the solvation tool", "`SDF output for Reaction maker`".
    const maker = text
      .replace(/[`"'*]/g, "")
      .match(
        /\b(?:(?:produced|generated|created)\s+(?:by|with)|outputs?\s+for)\s+(?:the\s+)?([^.,;()]+?)(?:\s+(?:tool|step))?\s*(?:[.,;()]|$)/i,
      )?.[1];
    if (maker) {
      const named = stepsForTool(maker, earlier, { allowPartial: true });
      const made = (named.length > 0 ? named : stepsForTitle(maker, earlier)).pop();
      if (made) return [made.id];
    }
    const misspelt = stepsForMisspelling(origin ?? "", earlier).pop();
    if (misspelt) return [misspelt.id];
  }

  if (fromPrevious && earlier.length > 0) {
    return [earlier[earlier.length - 1].id];
  }
  return [];
}

/**
 * IDs of the earlier steps these inputs name as their origin, in tutorial order.
 * `boxSteps` maps the numbers in the same hands-on box to the steps they ran.
 */
export function resolveUpstreamSteps(
  sources: InputSource[],
  earlier: UpstreamCandidate[],
  uploadNames: Set<string>,
  boxSteps: Map<number, string>,
  parseId: (toolId: string) => { repo: string; tool: string },
): string[] {
  const ids = new Set(
    sources.flatMap((s) => resolveSource(s, earlier, uploadNames, boxSteps, parseId)),
  );
  return earlier.filter((s) => ids.has(s.id)).map((s) => s.id);
}

/** Comparable form of an output name, for `uploadNames`. */
export const outputNameKey = key;
