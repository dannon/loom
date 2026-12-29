/**
 * Interprets a job's `parameters_display` rows using the Galaxy tool form.
 *
 * The rows alone are not enough to grade a setting: a conditional shows its case
 * value ("single") where the tutorial quotes the option label ("Single-end"),
 * sections show their internal name, and repeats show nothing at all.
 */

import type { GalaxyDisplayParameter, GalaxyToolInput } from "./types";

export interface FormSegment {
  /** Every name a tutorial could use for this container (title, label, internal name). */
  names: string[];
  /** 1-based instance number, for repeats. Missing when the rows do not settle it. */
  instance?: number;
}

export interface FormMatch {
  input: GalaxyToolInput;
  /** Enclosing sections, repeats and conditionals, outermost first. */
  parents: FormSegment[];
  /** For the selector of a conditional: its branches, including those the job did not use. */
  cases?: GalaxyToolInput["cases"];
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function namesOf(input: GalaxyToolInput): string[] {
  return [input.title, input.label, input.name].filter((n): n is string => Boolean(n));
}

/** Every field of a form, in all sections, repeats and conditional cases. */
export function listFormInputs(inputs: GalaxyToolInput[]): GalaxyToolInput[] {
  return inputs.flatMap((input) => {
    if (input.type === "conditional") {
      const cases = (input.cases ?? []).flatMap((c) => listFormInputs(c.inputs ?? []));
      return input.test_param ? [input.test_param, ...cases] : cases;
    }
    if (input.type === "section" || input.type === "repeat") {
      return listFormInputs(input.inputs ?? []);
    }
    return [input];
  });
}

function rowMatchesInput(
  row: GalaxyDisplayParameter,
  input: GalaxyToolInput,
  depth: number,
): boolean {
  if (input.type === "repeat") {
    return (
      row.depth > depth && (input.inputs ?? []).some((c) => rowMatchesInput(row, c, depth + 1))
    );
  }
  if (row.depth !== depth) return false;
  if (input.type === "section") return row.text === input.name;
  const shown = input.type === "conditional" ? input.test_param : input;
  return Boolean(shown) && row.text === (shown?.label || shown?.name);
}

/**
 * Pair display rows with the form inputs that produced them, by replaying the
 * order Galaxy emits them in. Rows that do not fit the form are left out.
 */
export function alignRowsToForm(
  rows: GalaxyDisplayParameter[],
  inputs: GalaxyToolInput[],
): Map<number, FormMatch> {
  const matches = new Map<number, FormMatch>();
  const instances = new Map<FormSegment, GalaxyToolInput>();
  const unclear = new Set<GalaxyToolInput>();
  let pos = 0;

  const walk = (
    level: GalaxyToolInput[],
    depth: number,
    parents: FormSegment[],
    repeats: { input: GalaxyToolInput; depth: number }[],
  ): void => {
    let next = 0;
    while (pos < rows.length && rows[pos].depth >= depth) {
      const row = rows[pos];
      const found = level.findIndex((input, i) => i >= next && rowMatchesInput(row, input, depth));
      // Not ours: a repeat after a conditional puts its rows at the conditional's child depth.
      if (found === -1) return;
      next = found + 1;
      const input = level[found];

      if (input.type === "repeat") {
        for (
          let instance = 1;
          pos < rows.length && rowMatchesInput(rows[pos], input, depth);
          instance++
        ) {
          // With nothing shown for a repeat, this row could also open the next enclosing block.
          const outer = repeats.findIndex((r) => rowMatchesInput(rows[pos], r.input, r.depth));
          if (instance > 1 && outer !== -1) {
            for (const r of [...repeats.slice(outer), { input }]) unclear.add(r.input);
          }
          const segment: FormSegment = { names: namesOf(input), instance };
          instances.set(segment, input);
          walk(
            input.inputs ?? [],
            depth + 1,
            [...parents, segment],
            [...repeats, { input, depth }],
          );
        }
      } else if (input.type === "section") {
        pos++;
        walk(input.inputs ?? [], depth + 1, [...parents, { names: namesOf(input) }], repeats);
      } else if (input.type === "conditional" && input.test_param) {
        matches.set(pos, { input: input.test_param, parents, cases: input.cases });
        pos++;
        const shown = String(row.value);
        // Case values can be flags that differ only in case, such as "-g" and "-G".
        const active =
          input.cases?.find((c) => String(c.value) === shown) ??
          input.cases?.find((c) => collapse(String(c.value)) === collapse(shown));
        walk(
          active?.inputs ?? [],
          depth + 1,
          [...parents, { names: namesOf(input.test_param) }],
          repeats,
        );
      } else {
        matches.set(pos, { input, parents });
        pos++;
      }
    }
  };

  while (pos < rows.length) {
    const before = pos;
    walk(inputs, 1, [], []);
    if (pos === before) pos++;
  }
  for (const [segment, input] of instances) {
    if (unclear.has(input)) segment.instance = undefined;
  }
  return matches;
}

function flattenOptions(raw: unknown): { label: string; value: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((option: unknown) => {
    if (Array.isArray(option)) {
      return [{ label: String(option[0] ?? ""), value: String(option[1] ?? "") }];
    }
    // drill_down parameters nest their options as objects.
    if (option && typeof option === "object" && "value" in option) {
      const node = option as { name?: unknown; value?: unknown; options?: unknown };
      return [
        { label: String(node.name ?? ""), value: String(node.value ?? "") },
        ...flattenOptions(node.options),
      ];
    }
    return [];
  });
}

/** The option value a piece of text names, or null when it names none or several. */
function resolveOption(text: string, options: { label: string; value: string }[]): string | null {
  const strip = (s: string) => collapse(s).replace(/[\s.:]+$/, "");
  const wanted = strip(text);
  if (!wanted) return null;
  const only = (hits: { value: string }[]) => {
    const values = new Set(hits.map((h) => h.value));
    return values.size === 1 ? [...values][0] : null;
  };
  // Option values can be flags that differ only in case, such as "-g" and "-G".
  const exact = options.filter((o) => [o.label, o.value].includes(text.trim()));
  if (exact.length > 0) return only(exact);
  const byLabel = options.filter((o) => strip(o.label) === wanted);
  const byValue = options.filter((o) => strip(o.value) === wanted);
  if (byLabel.length > 0 && byValue.length > 0) return only([...byLabel, ...byValue]);
  if (byLabel.length > 0) return only(byLabel);
  if (byValue.length > 0) return only(byValue);
  if (wanted.length < 4) return null;
  // Tutorials often shorten a long label; accept that only on whole words, and only if unique.
  const shortened = options.filter((o) => ` ${words(o.label)} `.includes(` ${words(wanted)} `));
  if (shortened.length > 0) return only(shortened);
  // Labels get retyped by hand, and tool updates change their punctuation and number format.
  const retyped = looseWords(text);
  if (!retyped) return null;
  const sameWords = options.filter((o) => looseWords(o.label) === retyped);
  if (sameWords.length > 0) return only(sameWords);
  const loose = options.filter((o) => ` ${looseWords(o.label)} `.includes(` ${retyped} `));
  if (loose.length > 0) return only(loose);
  // "Cow: bosTau9" for "Cow (Bos taurus) (ARS-UCD1.2): bosTau9": the value, and part of its label.
  const [, name, value] = text.trim().match(/^(.+):\s*(\S+)$/s) ?? [];
  if (!name) return null;
  const nameWords = looseWords(name).split(" ").filter(Boolean);
  return only(
    options.filter((o) => {
      const labelWords = new Set(looseWords(o.label).split(" "));
      return o.value === value && nameWords.length > 0 && nameWords.every((w) => labelWords.has(w));
    }),
  );
}

function words(text: string): string {
  return collapse(text)
    .replace(/[^\p{L}\p{N}_+.-]+/gu, " ")
    .trim();
}

/** The words of a label without its punctuation, with "1.5e6" and "1,500,000" as 1500000. */
export function looseWords(text: string): string {
  const plain = collapse(text)
    .replace(/(?<![\w.,])\d{1,3}(?:,\d{3})+(?![\w,]|\.\d)/g, (n) => n.replace(/,/g, ""))
    .replace(/(?<![\w.])\d+(?:\.\d+)?e\+?\d+(?![\w]|\.\d)/g, (n) =>
      Number.isSafeInteger(Number(n)) ? String(Number(n)) : n,
    );
  // A sign, or a point inside a number, changes the meaning; other dots only separate words.
  return words(plain.replace(/(?<=\p{L})\.|\.(?!\d)/gu, " "));
}

/** Whether this input is a select that has every option the tutorial names. */
export function offersValue(expected: string, input: GalaxyToolInput): boolean {
  return resolveSelection(expected, ", ", flattenOptions(input.options)) !== null;
}

/** Resolve one or more selections; option labels may themselves contain the separator. */
function resolveSelection(
  text: string,
  separator: string,
  options: { label: string; value: string }[],
): Set<string> | null {
  const whole = resolveOption(text, options);
  if (whole !== null) return new Set([whole]);
  const parts = text.split(separator);
  const values = new Set<string>();
  for (let start = 0; start < parts.length;) {
    let end = parts.length;
    let value: string | null = null;
    for (; end > start && value === null; end--) {
      value = resolveOption(parts.slice(start, end).join(separator), options);
    }
    if (value === null) return null;
    values.add(value);
    start = end + 1;
  }
  return values;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function parseBoolean(text: string, input: GalaxyToolInput): boolean | null {
  const t = collapse(text);
  if (["true", "yes", "on", "checked"].includes(t)) return true;
  if (["false", "no", "off", "unchecked"].includes(t)) return false;
  const yes = collapse(input.truevalue ?? "");
  const no = collapse(input.falsevalue ?? "");
  if (yes === no) return null;
  if (t === yes) return true;
  return t === no ? false : null;
}

function parseColumns(text: string): Set<string> | null {
  const columns = text
    .split(/[,\n]/)
    .map((part) => part.trim().match(/^(?:c|column)?\s*:?\s*(\d+)$/i)?.[1]);
  return columns.every((c) => c !== undefined) ? new Set(columns as string[]) : null;
}

/** "Column: 4" is how a column picker shows column 4; in a text field learners type "4". */
function parsePickedColumns(text: string): Set<string> | null {
  return /^\s*column\b/i.test(text) ? parseColumns(text) : null;
}

/** The one colour a text gives as `#rrggbb` or `rgb(r,g,b)`, or null. Names are not looked up. */
function parseColor(text: string): string | null {
  const hex = [...text.matchAll(/#([\da-f]{6})(?![\da-f])/gi)].map((m) => m[1].toLowerCase());
  const rgb = [...text.matchAll(/\brgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/gi)].map((m) =>
    m
      .slice(1)
      .map((n) => Number(n).toString(16).padStart(2, "0"))
      .join(""),
  );
  const colors = new Set([...hex, ...rgb]);
  return colors.size === 1 ? [...colors][0] : null;
}

const NUMBER = /^-?\d+(?:\.\d+)?$/;
// "Not available." is how Galaxy displays a stored value of None.
const UNSET =
  /^(?:empty|not available|nothing(?: selected)?|(?:leave|keep)(?: \w+){0,2} (?:empty|blank))\.?$/i;
const DEFAULT = /^(?:(?:leave|keep|use)\b.*\bdefaults?\b.*|defaults?(?: (?:values?|settings?))?)$/i;

/**
 * Drops the spaces around brackets, commas and comparisons, which mean nothing in a shape like
 * `(784, )` or a filter like `impact != 'LOW'`. Spaces inside quotes count, and so may any space
 * in a value with slashes, which can be a pattern.
 */
export function withoutLooseSpaces(value: string): string {
  if (/[\\/]/.test(value)) return value;
  return value
    .split(/('[^']*'|"[^"]*")/)
    .map((part, i) => (i % 2 ? part : part.replace(/\s*([()[\]{},]|[=!<>]=?)\s*/g, "$1")))
    .join("");
}

/**
 * Whether the tutorial's text and the job's displayed value mean the same thing for
 * this input. `null` means the form does not settle it, so the caller must not guess.
 */
export function compareWithForm(
  expected: string,
  actual: string,
  input: GalaxyToolInput,
): boolean | null {
  if (collapse(expected) === collapse(actual)) return true;
  if (UNSET.test(expected.trim())) return UNSET.test(actual.trim()) || actual.trim() === "";

  switch (input.type) {
    case "boolean": {
      const want = parseBoolean(expected, input);
      const got = parseBoolean(actual, input);
      return want === null || got === null ? null : want === got;
    }
    case "integer":
    case "float": {
      if (!expected.trim() || !Number.isFinite(Number(expected))) return null;
      return Number(expected) === (actual.trim() ? Number(actual) : NaN);
    }
    case "data_column": {
      const want = parseColumns(expected);
      const got = parseColumns(actual);
      return want && got ? sameSet(want, got) : null;
    }
    case "color": {
      const want = parseColor(expected);
      const got = parseColor(actual);
      return want && got ? want === got : null;
    }
    case "text": {
      if (DEFAULT.test(expected.trim())) return null;
      // Several quoted values are joined with commas by the parser, but typed on separate lines.
      if (collapse(expected) === collapse(actual.replace(/\s*\n\s*/g, ", "))) return true;
      if (withoutLooseSpaces(collapse(expected)) === withoutLooseSpaces(collapse(actual)))
        return true;
      if ([expected, actual].every((v) => NUMBER.test(v.trim()))) {
        return Number(expected) === Number(actual);
      }
      const want = parsePickedColumns(expected);
      const got = want && parseColumns(actual);
      return Boolean(want && got && sameSet(want, got));
    }
    default: {
      const options = flattenOptions(input.options);
      const want = resolveSelection(expected, ", ", options);
      if (!want) return null;
      if (UNSET.test(actual.trim())) return false;
      // A conditional shows its case value, and for many tools the default case is "".
      const got =
        actual === "" && options.some((o) => o.value === "")
          ? new Set([""])
          : resolveSelection(actual, "\n", options);
      return got ? sameSet(want, got) : null;
    }
  }
}
