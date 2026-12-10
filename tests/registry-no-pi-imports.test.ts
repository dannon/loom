/**
 * The trusted core has to be servable unchanged from a standalone MCP process
 * or Galaxy's shared operations layer, so `registry.ts` and everything it
 * imports may use Node builtins, each other and the dependency-free modules
 * under shared/, and nothing else: no pi, no extension entry point, no session
 * state. This walks the real import graph via TypeScript's AST parser.
 */

import * as fs from "fs";
import { builtinModules } from "module";
import * as os from "os";
import * as path from "path";
import * as ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

const EXT = path.join(__dirname, "..", "extensions", "orbit");
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const FORBIDDEN_LOCAL = new Set(["index.ts", "state.ts"]);
const FORBIDDEN_GLOBALS = new Set(["Buffer", "tmpdir", "crypto", "require"]);
const FORBIDDEN_PROCESS_PROPS = new Set(["env", "argv", "cwd"]);

function resolveLocal(fromFile: string, spec: string): string {
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ""));
  // A shared/*.js module is a real file, so the spec itself resolves too.
  const asIs = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [`${base}.ts`, path.join(base, "index.ts"), asIs]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${fromFile}`);
}

function parseSource(file: string, src: string): ts.SourceFile {
  const kind = file.endsWith(".js") || file.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
}

function collectSpecifiers(sf: ts.SourceFile): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const first = node.arguments[0];
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequireCall) && ts.isStringLiteral(first)) {
        specs.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function isPropertyOrTypeName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isPropertySignature(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  return false;
}

function findForbiddenTokens(sf: ts.SourceFile): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    if (!seen.has(label)) {
      seen.add(label);
      tokens.push(label);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "process" &&
        FORBIDDEN_PROCESS_PROPS.has(node.name.text)
      ) {
        add(`process.${node.name.text}`);
      }
    } else if (ts.isIdentifier(node) && !isPropertyOrTypeName(node)) {
      if (FORBIDDEN_GLOBALS.has(node.text)) {
        add(node.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tokens;
}

function collectModuleGraph(
  entry: string,
  inspectFile: (file: string, sf: ts.SourceFile, specs: string[], problems: string[]) => void,
): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = fs.readFileSync(file, "utf-8");
    const sf = parseSource(file, src);
    const specs = collectSpecifiers(sf);
    inspectFile(file, sf, specs, problems);
    for (const spec of specs) {
      if (!spec.startsWith(".")) continue;
      const target = resolveLocal(file, spec);
      if (FORBIDDEN_LOCAL.has(path.basename(target)) && path.dirname(target) === EXT) {
        problems.push(`${path.basename(file)}: ${spec}`);
      }
      queue.push(target);
    }
  }
  return problems;
}

/** Every problem in `entry`'s import graph, as "file: specifier" strings. */
export function couplingViolations(entry: string): string[] {
  return collectModuleGraph(entry, (file, _sf, specs, problems) => {
    for (const spec of specs) {
      if (!spec.startsWith(".") && !BUILTINS.has(spec)) {
        problems.push(`${path.basename(file)}: ${spec}`);
      }
    }
  });
}

/** Every Node/harness violation in `entry`'s import graph for browser-safe modules. */
export function browserPureViolations(entry: string): string[] {
  return collectModuleGraph(entry, (file, sf, specs, problems) => {
    const base = path.basename(file);
    for (const token of findForbiddenTokens(sf)) {
      problems.push(`${base}: token ${token}`);
    }
    for (const spec of specs) {
      if (!spec.startsWith(".")) {
        problems.push(`${base}: ${spec}`);
      }
    }
  });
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

  it("holds with zero Node builtins or browser-unsafe globals for pure Move 2 and Track 3A modules", () => {
    for (const name of [
      "galaxy-qc-parsers.ts",
      "galaxy-dossier.ts",
      "galaxy-early-fail.ts",
      "auto-resume-turn.ts",
      "galaxy-tool-exposure.ts",
      "stale-tool-results.ts",
    ]) {
      const file = path.join(EXT, name);
      expect(couplingViolations(file), name).toEqual([]);
      expect(browserPureViolations(file), name).toEqual([]);
    }
  });

  it("keeps galaxy-dossier-fetch free of Node builtins and browser-unsafe globals", () => {
    const file = path.join(EXT, "galaxy-dossier-fetch.ts");
    const sf = parseSource(file, fs.readFileSync(file, "utf-8"));
    expect(collectSpecifiers(sf).filter((spec) => BUILTINS.has(spec))).toEqual([]);
    expect(findForbiddenTokens(sf)).toEqual([]);
  });

  it("walks the whole graph, not just the entry file", () => {
    // Guard against the walker going quiet: it must reach the modules the
    // store is built from.
    const sf = parseSource(
      path.join(EXT, "registry.ts"),
      fs.readFileSync(path.join(EXT, "registry.ts"), "utf-8"),
    );
    const reached = new Set(
      collectSpecifiers(sf)
        .filter((spec) => spec.startsWith("."))
        .map((spec) => path.basename(resolveLocal(path.join(EXT, "registry.ts"), spec))),
    );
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
    const tempDirs: string[] = [];
    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    function graph(files: Record<string, string>): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-coupling-"));
      tempDirs.push(dir);
      for (const [name, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), body);
      }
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

    it("browserPureViolations catches Node builtins and globals while ignoring comments, strings, and regex literals", () => {
      const bad = graph({
        "entry.ts":
          'import fs from "node:fs";\nexport const x = process.env.HOME;\nexport const y = Buffer.from("a");\nexport const d = process.cwd();\n',
      });
      expect(browserPureViolations(bad)).toEqual([
        "entry.ts: token process.env",
        "entry.ts: token Buffer",
        "entry.ts: token process.cwd",
        "entry.ts: node:fs",
      ]);

      const clean = graph({
        "entry.ts":
          '// Mentions process.env and Buffer in a comment only\nexport const note = "node:fs is forbidden";\n',
      });
      expect(browserPureViolations(clean)).toEqual([]);

      const afterRegex = graph({
        "entry.ts":
          "export const re = /[\"']([^\"'\\s]+)/g;\nexport const leak = process.env.SECRET;\n",
      });
      expect(browserPureViolations(afterRegex)).toEqual(["entry.ts: token process.env"]);
    });
  });
});
