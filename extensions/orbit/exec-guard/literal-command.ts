// Whether a one-line command is only what its text says it is.
//
// The classifier reads a command before the shell expands it, and its safe list
// is about commands that only read. Many of those commands also have options that
// do more, and the shell has many ways to spell a word so that it is not in the
// text. Listing the bad spellings never ends, so this goes the other way: every
// word has to have one reading, and every word that starts with a dash has to be
// an option known to be harmless for that command.
//
// This is a second scanner beside `shellTokens` in bash-risk.ts on purpose. That
// one makes what it can of any line, because its callers look for bad things in
// commands they only partly understand. This one gives up on anything unfamiliar.
//
// Dash words are judged one at a time, wherever they stand, and never taken for
// the value of the option before them. The BSD and GNU tools disagree about which
// options take a value and about what `--` does, so a guess at the grammar could
// skip a real option.

export interface LiteralWord {
  /** What the program receives, with `$HOME`, `$PWD` and `~` filled in. A
   *  wildcard stays as typed. */
  text: string;
  /** Offsets in `text` of wildcards the shell expands. */
  globs: number[];
}

export interface CommandVerdict {
  /** Null when every word is accounted for. */
  problem: string | null;
  /** Operands as the program receives them, for the workspace jail. */
  operands: string[];
  /** Those whose contents the command may print, for the credential floor. */
  contents: string[];
}

// Characters bash passes through unquoted. ASCII only: macOS's bash can split an
// unquoted word at a byte inside a UTF-8 character. `!` only means history in an
// interactive shell.
const PLAIN = /[A-Za-z0-9_@%+:,./^=!-]/;
const HOME_OR_PWD = /^\$(HOME|PWD)(?![A-Za-z0-9_])/;
// A value that is not split or expanded again when it is not quoted.
const UNSPLIT = /^[A-Za-z0-9_@%+:,./\\-]+$/;

/** The words bash makes of `command`, or null if any could have another reading. */
export function literalWords(command: string, home: string, cwd: string): LiteralWord[] | null {
  const words: LiteralWord[] = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === " " || command[i] === "\t") {
      i++;
      continue;
    }
    const start = i;
    const globs: number[] = [];
    let text = "";
    let quote = "";
    let quoted = false;
    const variable = (): boolean => {
      const m =
        i === start || (quote && i === start + 1)
          ? HOME_OR_PWD.exec(command.slice(i, i + 6))
          : null;
      const value = m ? (m[1] === "HOME" ? home : cwd) : "";
      if (!m || !value || (!quote && !UNSPLIT.test(value))) return false;
      text += value;
      i += m[0].length;
      return true;
    };
    while (i < command.length) {
      const c = command[i];
      if (quote) {
        if (c === quote) {
          quote = "";
          i++;
        } else if (quote === '"' && c === "$") {
          // `"foo$"`: a dollar with no name after it stays a dollar.
          if (/^[" ]$/.test(command[i + 1] ?? "")) {
            text += c;
            i++;
          } else if (!variable()) return null;
        } else if (quote === '"' && c === "`") {
          return null;
        } else if (quote === '"' && c === "\\" && '$`"\\'.includes(command[i + 1] ?? " ")) {
          text += command[i + 1];
          i += 2;
        } else {
          text += c;
          i++;
        }
        continue;
      }
      if (c === " " || c === "\t") break;
      if (c === "'" || c === '"') {
        quote = c;
        quoted = true;
        i++;
      } else if (c === "$") {
        if (!variable()) return null;
      } else if (c === "\\") {
        const next = command[i + 1] ?? "";
        if (!/^[!-~ ]$/.test(next)) return null;
        text += next;
        quoted = true;
        i += 2;
      } else if (c === "*" || c === "?") {
        globs.push(text.length);
        text += c;
        i++;
      } else if (c === "~" && i === start) {
        const next = command[i + 1] ?? " ";
        if (!home || !/[/ \t]/.test(next)) return null;
        text += home;
        i++;
      } else if (c === "~" && /[A-Za-z0-9^]/.test(command[i - 1])) {
        text += c; // `HEAD~1`
        i++;
      } else if (
        c === "{" &&
        command[i - 1] === "@" &&
        /^\{[A-Za-z0-9]+\}/.test(command.slice(i, i + 32))
      ) {
        // `HEAD@{1}`: braces around one plain word are not a brace expansion.
        const end = command.indexOf("}", i) + 1;
        text += command.slice(i, end);
        i = end;
      } else if (PLAIN.test(c)) {
        text += c;
        i++;
      } else {
        return null;
      }
    }
    if (quote) return null;
    // The path checks expand a leading `~` or `$HOME` themselves. One that is
    // still here was quoted, and names a file in the current directory.
    if (quoted && /^[~$]/.test(text)) {
      text = `./${text}`;
      for (let g = 0; g < globs.length; g++) globs[g] += 2;
    }
    words.push({ text, globs });
  }
  return words;
}

interface Options {
  /** The command prints what is in its operands, so the credential floor applies
   *  to them. */
  printsContents: boolean;
  /** Its operands are not files it opens. */
  operandsAreNames?: boolean;
  /** Letters that may be bundled after one dash. */
  short?: string;
  /** Letters whose value may be glued on: anything can follow them. */
  shortWithValue?: string;
  /** Long options, with or without `=value`. No abbreviations: getopt accepts
   *  them, and `--files0-f` is not on any list. */
  long?: string;
  /** Whole words after a single dash, as `find` spells its options. */
  words?: string;
  /** Anything else, matched against the whole dash word. */
  patterns?: RegExp[];
  /** The command lists names, counts or sizes, so a wildcard gives nothing away
   *  that listing the directory would not. */
  globs?: "within-a-directory" | "anywhere";
}

// Every one of ls, cat, head, tail, stat, df, uname and friends' options only
// changes what is printed.
const ANY_OPTION = /-{1,2}[A-Za-z0-9][A-Za-z0-9-]*(?:=.*)?/s;
const COUNT = /-[cn][+-]\d+[A-Za-z]*/;
// For all the paths of one command. Resolving a deep one is slow.
const MAX_CHECKED = 4096;

// The options left out of these lists on purpose, and why, are in
// tests/exec-guard-literal-command.test.ts, which checks that they stay out.
const DIFF_AND_LOG: Options = {
  printsContents: true,
  short: "0123456789BCDEFMPRWabcgimnpqrstuwz",
  shortWithValue: "GS",
  long:
    "abbrev abbrev-commit after all all-match author author-date-order before binary boundary branches cached " +
    "cc check cherry-pick color color-words committer compact-summary date date-order decorate " +
    "diff-algorithm diff-filter dirstat exit-code find-copies find-renames first-parent follow format " +
    "full-history full-index function-context graph grep histogram ignore-all-space ignore-blank-lines " +
    "ignore-cr-at-eol ignore-space-at-eol ignore-space-change ignore-submodules invert-grep left-right " +
    "max-count max-parents merge-base merges min-parents minimal name-only name-status " +
    "no-abbrev-commit no-color no-decorate no-ext-diff no-merges no-notes no-patch no-prefix no-renames " +
    "no-textconv no-walk numstat oneline patch patience pretty quiet raw regexp-ignore-case relative " +
    "remotes reverse shortstat simplify-by-decoration since skip source staged stat summary tags text " +
    "topo-order unified until word-diff word-diff-regex",
  patterns: [/-U\d+/, /-[MC]\d+%?/],
};

const OPTIONS: Record<string, Options> = {
  ls: { printsContents: false, patterns: [ANY_OPTION, /-[A-Za-z0-9@%,]+/], globs: "anywhere" },
  cat: { printsContents: true, patterns: [ANY_OPTION] },
  head: { printsContents: true, patterns: [ANY_OPTION, COUNT] },
  tail: { printsContents: true, patterns: [ANY_OPTION, COUNT] },
  stat: {
    printsContents: false,
    shortWithValue: "cf",
    patterns: [ANY_OPTION],
    globs: "anywhere",
  },
  df: { printsContents: false, patterns: [ANY_OPTION], globs: "anywhere" },
  pwd: { printsContents: false, patterns: [ANY_OPTION] },
  which: { printsContents: false, operandsAreNames: true, patterns: [ANY_OPTION] },
  whoami: { printsContents: false, patterns: [ANY_OPTION] },
  uname: { printsContents: false, patterns: [ANY_OPTION] },
  // wc, du and file can all be told to read a list of names. A file called
  // `--files0-from=x` is why `wc *` asks and `wc ./*` doesn't.
  wc: {
    printsContents: false,
    short: "Lclmw",
    long: "bytes chars lines max-line-length total words",
    globs: "within-a-directory",
  },
  du: {
    printsContents: false,
    short: "0123456789AHLPSacdghkmsx",
    long:
      "all apparent-size block-size bytes count-links dereference exclude human-readable max-depth " +
      "one-file-system separate-dirs si summarize threshold time total",
    globs: "within-a-directory",
  },
  file: {
    printsContents: false,
    short: "0ILNbhiknprs",
    long: "brief dereference keep-going mime mime-encoding mime-type no-dereference no-pad",
    globs: "within-a-directory",
  },
  grep: {
    printsContents: true,
    short: "0123456789ABCEFGHILPRTUZabcehilmnoqrsvwxyz",
    shortWithValue: "e",
    long:
      "after-context basic-regexp before-context binary-files byte-offset color colour context count " +
      "dereference-recursive exclude exclude-dir extended-regexp files-with-matches files-without-match " +
      "fixed-strings ignore-case include initial-tab invert-match line-buffered line-number line-regexp " +
      "max-count no-filename no-ignore-case no-messages null null-data only-matching perl-regexp quiet " +
      "recursive regexp silent text with-filename word-regexp",
  },
  rg: {
    printsContents: true,
    short: "0123456789.ABCEFHILMNPSTUabcdeghijlmnopqrstuvwx",
    shortWithValue: "Tegt",
    long:
      "after-context before-context binary block-buffered byte-offset case-sensitive color colors column " +
      "context context-separator count count-matches crlf encoding engine files files-with-matches " +
      "files-without-match fixed-strings follow glob glob-case-insensitive heading hidden iglob ignore-case " +
      "include-zero invert-match json line-buffered line-number line-regexp max-columns " +
      "max-columns-preview max-count max-depth max-filesize multiline multiline-dotall no-config " +
      "no-filename no-heading no-hidden no-ignore no-ignore-dot no-ignore-global no-ignore-parent " +
      "no-ignore-vcs no-line-number no-messages no-unicode null null-data one-file-system only-matching " +
      "passthru pcre2 pretty quiet regexp replace smart-case sort sortr stats stop-on-nonmatch text " +
      "threads trim type type-list type-not unrestricted vimgrep with-filename word-regexp",
  },
  fd: {
    printsContents: false,
    short: "0123456789EFHILSacdegijpstu",
    shortWithValue: "EScdejt",
    long:
      "absolute-path and case-sensitive changed-after changed-before changed-within color exact-depth " +
      "exclude extension fixed-strings follow full-path glob hidden ignore-case max-depth max-results " +
      "min-depth newer no-ignore no-ignore-parent no-ignore-vcs older one-file-system owner path-separator " +
      "print0 prune quiet regex relative-path show-errors size strip-cwd-prefix threads type unrestricted",
  },
  find: {
    printsContents: false,
    words:
      "E H L P a amin and anewer atime cmin cnewer ctime daystart depth empty executable false follow " +
      "fstype gid group iname inum ipath iregex iwholename links ls maxdepth mindepth mmin mount mtime " +
      "name newer nogroup not nouser o or path perm print print0 printf prune quit readable regex " +
      "regextype samefile size true type uid user wholename writable xdev xtype",
    patterns: [
      /-\d+(?:\.\d+)?[A-Za-z]?/,
      /-newer[aBcm][aBcmt]/,
      /-[ugoa]+[-+=][rwxXst]+/, // `-perm -u+x`
    ],
  },
  "git status": {
    printsContents: false,
    short: "bsvz",
    long:
      "ahead-behind branch column find-renames ignore-submodules ignored long no-ahead-behind no-column " +
      "no-renames porcelain renames short show-stash untracked-files verbose",
    patterns: [/-s?b?u(?:no|normal|all)?/],
  },
  "git diff": DIFF_AND_LOG,
  "git log": DIFF_AND_LOG,
  "git show": DIFF_AND_LOG,
};

function isKnownOption(text: string, options: Options): boolean {
  const letters = text.slice(1);
  if (options.short && letters && [...letters].every((c) => options.short?.includes(c))) {
    return true;
  }
  if (letters && options.shortWithValue?.includes(letters[0])) return true;
  if (options.words?.split(" ").includes(letters)) return true;
  const long = /^--([a-z][a-z0-9-]*)(?:=.*)?$/s.exec(text);
  if (long && options.long?.split(" ").includes(long[1])) return true;
  return (options.patterns ?? []).some((re) => re.exec(text)?.[0] === text);
}

function globProblem(word: LiteralWord, options: Options): string | null {
  const { text, globs } = word;
  if (globs.length === 0) return null;
  // `--include=*.py`: a match is a file whose name starts with `--include=`, so
  // it is still that option, and any value it brings is only a pattern. With a
  // slash it could be a path into a directory of that name.
  const eq = /^--(?:include|exclude|exclude-dir|glob|iglob)=/.exec(text);
  if (eq && globs[0] >= eq[0].length && !text.includes("/")) return null;
  if (!options.globs || text.startsWith("-")) return "a wildcard";
  // One segment at the front can match a file whose name starts with a dash.
  // None of the commands marked "anywhere" has an option that does harm.
  if (globs[0] === 0 && options.globs !== "anywhere") {
    return "a leading wildcard could match an option (start it with ./)";
  }
  const segments = text.split("/");
  // `.*` matches `..`, and a `..` past a wildcard climbs out of whatever matched.
  let at = 0;
  let seen = false;
  for (const s of segments) {
    const here = globs.some((g) => g >= at && g < at + s.length);
    if ((here && s.startsWith(".")) || (seen && s === "..")) return "a wildcard over hidden names";
    seen ||= here;
    at += s.length + 1;
  }
  return null;
}

// `date` sets the clock when it is given a bare operand, and GNU's -f and -r and
// BSD's -f and -r mean different things.
function dateProblem(args: LiteralWord[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const { text, globs } = args[i];
    if (globs.length) return "a wildcard";
    if (
      /^(?:\+.*|-u|-R|-I[a-z]*|--(?:utc|universal|iso-8601|rfc-3339|rfc-email)(?:=.*)?|--date=.*)$/s.test(
        text,
      )
    )
      continue;
    if (/^-v[+-]?\d+[ymwdHMS]$/.test(text)) continue;
    if (
      /^(?:-d|--date)$/.test(text) &&
      i + 1 < args.length &&
      /^(?:[^-+]|-\d+ [a-z ]+$)/.test(args[i + 1].text)
    ) {
      i++;
      continue;
    }
    return unknownOption(text);
  }
  return null;
}

const unknownOption = (text: string) => `'${text}' is not known to be read-only`;

// Whatever an unlisted option does, a path glued to it is one the command may
// open. In `-bf/x` only the shape says where the path starts.
function gluedPaths(text: string): string[] {
  if (text.startsWith("--")) {
    const eq = text.indexOf("=");
    return eq === -1 ? [] : [text.slice(eq + 1)];
  }
  const at = text.search(/[\\/.~]/);
  return at === -1 ? [] : [text.slice(2), text.slice(at)];
}

export function judgeSafeCommand(command: string, home: string, cwd: string): CommandVerdict {
  const words = literalWords(command, home, cwd);
  if (!words || words.length === 0) {
    return { problem: "the shell could expand it into something else", operands: [], contents: [] };
  }
  const isGit = words[0].text === "git";
  const name = isGit ? `git ${words[1]?.text ?? ""}` : words[0].text;
  const args = words.slice(isGit ? 2 : 1);
  if (name === "echo") {
    return {
      problem: args.some((w) => w.globs.length) ? "a wildcard" : null,
      operands: [],
      contents: [],
    };
  }
  if (name === "date") {
    const problem = dateProblem(args);
    // GNU's -f prints the lines of a file it can't read as dates.
    const paths = problem
      ? args.flatMap(({ text }) => (text.startsWith("-") ? gluedPaths(text) : [text]))
      : [];
    return { problem, operands: paths, contents: paths };
  }
  const options = Object.hasOwn(OPTIONS, name) ? OPTIONS[name] : undefined;
  if (!options)
    return { problem: `'${name}' has no list of known options`, operands: [], contents: [] };

  const operands: string[] = [];
  const contents: string[] = [];
  const addPath = (p: string) => {
    if (!options.operandsAreNames) operands.push(p);
    if (options.printsContents) contents.push(p);
  };
  let checked = 0;
  let problem: string | null = null;
  for (const word of args) {
    const { text } = word;
    problem ??= globProblem(word, options);
    // %G asks git to run gpg.
    if (isGit && /%[-+ ]?G/.test(text)) problem ??= `'${text}' may run gpg`;
    if (text === "") continue;
    checked += text.length;
    if (checked > MAX_CHECKED) {
      problem ??= "too long to check";
      break;
    }
    if (!text.startsWith("-") || text === "-") {
      addPath(text);
      // `HEAD:path`, `:0:path`, `HEAD^{/a:b}:path`: any colon could be the one.
      const parts = isGit ? text.split(":") : [];
      if (parts.length > 4) problem ??= `'${text}' has too many colons to check`;
      for (let i = 1; i < Math.min(parts.length, 5); i++) {
        const inTree = parts.slice(i).join(":");
        if (!inTree) continue;
        addPath(inTree);
        // `:(top)path`, `:!path`
        const bare = inTree.replace(/^(?:\([^)]*\)|[!^]+)/, "");
        if (bare && bare !== inTree) addPath(bare);
      }
      continue;
    }
    if (text === "--") continue;
    // After `--`, and for the BSD tools after the first operand, this is a file
    // name: `cat -- --include=x/../../y`.
    if (/[\\/]/.test(text)) addPath(text);
    if (isKnownOption(text, options)) continue;
    problem ??= unknownOption(text);
    const glued = gluedPaths(text);
    operands.push(...glued);
    contents.push(...glued);
  }
  return { problem, operands, contents };
}
