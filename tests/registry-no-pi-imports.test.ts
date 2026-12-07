/**
 * The trusted core has to be servable unchanged from a standalone MCP process
 * or Galaxy's shared operations layer, so `registry.ts` and everything it
 * imports may use Node builtins, each other and the dependency-free modules
 * under shared/, and nothing else: no pi, no extension entry point, no session
 * state. This walks the real import graph.
 */

import * as fs from "fs";
import { builtinModules } from "module";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";

const EXT = path.join(__dirname, "..", "extensions", "orbit");
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const FORBIDDEN_LOCAL = new Set(["index.ts", "state.ts"]);

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;

function resolveLocal(fromFile: string, spec: string): string {
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ""));
  // A shared/*.js module is a real file, so the spec itself resolves too.
  const asIs = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [`${base}.ts`, path.join(base, "index.ts"), asIs]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${fromFile}`);
}

/** Every problem in `entry`'s import graph, as "file: specifier" strings. */
export function couplingViolations(entry: string): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, "utf-8");
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      const where = `${path.basename(file)}: ${spec}`;
      if (spec.startsWith(".")) {
        const target = resolveLocal(file, spec);
        if (FORBIDDEN_LOCAL.has(path.basename(target)) && path.dirname(target) === EXT) {
          problems.push(where);
        }
        queue.push(target);
      } else if (!BUILTINS.has(spec)) {
        problems.push(where);
      }
    }
  }
  return problems;
}

const FORBIDDEN_NODE_TOKEN_RE =
  /node:|\bBuffer\b|\btmpdir\b|process\.env|\bcrypto\b|\brequire\s*\(/;

/**
 * Strip `/*...*\/` block comments, `//...` line comments, and single/double-quoted string literals
 * so prose comments mentioning forbidden Node tokens do not trigger false positives, while keeping
 * real code (including `${...}` template expressions) intact.
 */
function stripCommentsAndStrings(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(n, i + 1);
      out += '""';
      continue;
    }
    if (ch === "`") {
      i++;
      out += " ";
      while (i < n && src[i] !== "`") {
        if (src[i] === "\\") {
          i += 2;
        } else if (src[i] === "$" && src[i + 1] === "{") {
          i += 2;
          let depth = 1;
          let expr = "";
          while (i < n && depth > 0) {
            if (src[i] === "{") depth++;
            else if (src[i] === "}") {
              depth--;
              if (depth === 0) {
                i++;
                break;
              }
            }
            expr += src[i++];
          }
          out += ` ${stripCommentsAndStrings(expr)} `;
        } else {
          i++;
        }
      }
      i = Math.min(n, i + 1);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripComments(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += src[i++];
      while (i < n && src[i] !== quote) {
        if (src[i] === "\\") {
          out += src[i++];
          if (i < n) out += src[i++];
        } else {
          out += src[i++];
        }
      }
      if (i < n) out += src[i++];
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Stricter check for browser-safe, zero-dependency pure modules: no third-party packages,
 * no Node builtins, no forbidden local modules, and no forbidden Node tokens anywhere in the
 * local import graph (after stripping comments and string literals).
 */
export function browserPureViolations(
  entry: string,
  opts?: { followRelative?: boolean; allowExternal?: boolean },
): string[] {
  const followRelative = opts?.followRelative ?? true;
  const allowExternal = opts?.allowExternal ?? false;
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, "utf-8");
    const stripped = stripCommentsAndStrings(src);
    const tokenMatch = stripped.match(FORBIDDEN_NODE_TOKEN_RE);
    if (tokenMatch) {
      problems.push(`${path.basename(file)}: token ${tokenMatch[0]}`);
    }
    for (const m of stripComments(src).matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      const where = `${path.basename(file)}: ${spec}`;
      if (spec.startsWith(".")) {
        const target = resolveLocal(file, spec);
        if (FORBIDDEN_LOCAL.has(path.basename(target)) && path.dirname(target) === EXT) {
          problems.push(where);
        }
        if (followRelative) queue.push(target);
      } else if (BUILTINS.has(spec) || !allowExternal) {
        problems.push(where);
      }
    }
  }
  return problems;
}

describe("registry has no harness coupling", () => {
  it("imports only Node builtins and its own modules", () => {
    expect(couplingViolations(path.join(EXT, "registry.ts"))).toEqual([]);
  });

  it("holds for the proposal and approval core too", () => {
    expect(couplingViolations(path.join(EXT, "registry-proposal.ts"))).toEqual([]);
  });

  it("holds for the evaluation core and the Page carrier codec too", () => {
    expect(couplingViolations(path.join(EXT, "registry-evaluation.ts"))).toEqual([]);
    expect(couplingViolations(path.join(EXT, "registry-carrier.ts"))).toEqual([]);
  });

  it("holds for zero-dependency browser-safe schema projector and preflight (no builtins or Node tokens)", () => {
    for (const name of ["galaxy-schema-projector.ts", "galaxy-preflight.ts"]) {
      const file = path.join(EXT, name);
      expect(couplingViolations(file), name).toEqual([]);
      expect(browserPureViolations(file), name).toEqual([]);
    }
  });

  it("keeps galaxy-schema-cache.ts free of Node builtins and forbidden Node tokens", () => {
    const file = path.join(EXT, "galaxy-schema-cache.ts");
    expect(browserPureViolations(file, { followRelative: false, allowExternal: true })).toEqual([]);
  });

  it("walks the whole graph, not just the entry file", () => {
    // Guard against the walker going quiet: it must reach the modules the
    // store is built from.
    const reached = new Set<string>();
    const src = fs.readFileSync(path.join(EXT, "registry.ts"), "utf-8");
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec.startsWith("."))
        reached.add(path.basename(resolveLocal(path.join(EXT, "registry.ts"), spec)));
    }
    expect([...reached].sort()).toEqual(
      expect.arrayContaining([
        "registry-eligibility.ts",
        "registry-import.ts",
        "registry-lock.ts",
        "registry-schema.ts",
        "ulid.ts",
      ]),
    );
  });

  describe("the check itself", () => {
    function graph(files: Record<string, string>): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-coupling-"));
      for (const [name, body] of Object.entries(files))
        fs.writeFileSync(path.join(dir, name), body);
      return path.join(dir, "entry.ts");
    }

    it("catches a pi import two hops away", () => {
      const entry = graph({
        "entry.ts": 'import { x } from "./mid";\n',
        "mid.ts": 'export * from "./deep";\n',
        "deep.ts": 'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\n',
      });
      expect(couplingViolations(entry)).toEqual(["deep.ts: @earendil-works/pi-coding-agent"]);
    });

    it("catches a dynamic import and a require", () => {
      const entry = graph({
        "entry.ts":
          'const a = await import("@earendil-works/pi-ai");\nconst b = require("yaml");\n',
      });
      expect(couplingViolations(entry).sort()).toEqual([
        "entry.ts: @earendil-works/pi-ai",
        "entry.ts: yaml",
      ]);
    });

    it("catches a multi-line import", () => {
      const entry = graph({
        "entry.ts": 'import {\n  a,\n  b,\n} from "@earendil-works/pi-coding-agent";\n',
      });
      expect(couplingViolations(entry)).toHaveLength(1);
    });

    it("browserPureViolations catches real Node tokens while ignoring comments and strings", () => {
      const clean = graph({
        "entry.ts":
          '// No Buffer, process.env, crypto, tmpdir, or require("fs") here\n' +
          "/* Also mentions node:fs in a block comment */\n" +
          'export const note = "Buffer and process.env are forbidden";\n',
      });
      expect(browserPureViolations(clean)).toEqual([]);

      const dirty = graph({
        "entry.ts": 'export const raw = Buffer.from("abc");\nexport const env = process.env.X;\n',
      });
      expect(browserPureViolations(dirty)).toEqual(["entry.ts: token Buffer"]);

      const dirtyTemplate = graph({
        "entry.ts": "export const s = `x=${process.env.HOME}`;\n",
      });
      expect(browserPureViolations(dirtyTemplate)).toEqual(["entry.ts: token process.env"]);
    });
  });
});
