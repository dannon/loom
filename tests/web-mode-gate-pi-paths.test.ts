// Remote mode's gate keeps the file tools on notebook.md. pi rewrites their path
// argument before opening it, so the gate has to judge the path pi ends up with
// and not only the string the model sent.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { resolveToCwd } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";
import { shouldBlockTool } from "../web/extensions/web-mode-gate";

// Judging a path must never open it. While `armed`, any open outside the
// project is recorded and refused.
const opens = vi.hoisted(() => ({ armed: false, project: "", paths: [] as string[] }));
const guardOpens = vi.hoisted(() => (actual: Record<string, unknown>) => {
  const guarded: Record<string, unknown> = { ...actual };
  for (const name of [
    ...["open", "openSync", "readFile", "readFileSync", "writeFile", "writeFileSync"],
    ...["appendFile", "appendFileSync", "createReadStream", "createWriteStream"],
  ]) {
    const real = actual[name] as ((...args: unknown[]) => unknown) | undefined;
    if (!real) continue;
    guarded[name] = (...args: unknown[]) => {
      if (opens.armed && !String(args[0]).startsWith(opens.project)) {
        opens.paths.push(String(args[0]));
        throw new Error("file open outside the project");
      }
      return real(...args);
    };
  }
  if (actual.promises) guarded.promises = guardOpens(actual.promises as Record<string, unknown>);
  return { ...guarded, default: guarded };
});
vi.mock("fs", async (original) => guardOpens(await original()));
vi.mock("node:fs", async (original) => guardOpens(await original()));
vi.mock("fs/promises", async (original) => guardOpens(await original()));
vi.mock("node:fs/promises", async (original) => guardOpens(await original()));

let base: string, home: string, project: string, outside: string;
const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-pi-paths-")));
  home = path.join(base, "home");
  project = path.join(home, "project");
  outside = path.join(base, "outside");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outside);
  // pi reads the home dir from the environment.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Orbit runs in the workspace. The path resolver works from process.cwd().
  vi.spyOn(process, "cwd").mockReturnValue(project);
  opens.project = project;
  opens.paths = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(base, { recursive: true, force: true });
});

function withoutOpens<T>(run: () => T): T {
  opens.armed = true;
  try {
    return run();
  } finally {
    opens.armed = false;
    expect(opens.paths).toEqual([]);
  }
}

// A file: URL for `target` that reads as `<cwd>/<name>` when taken as a plain
// relative path: one `..` for each segment of the URL. pi drops everything from
// the `?` or `#`.
function urlReadingAs(name: string, target: string, mark: "?" | "#"): string {
  const href = pathToFileURL(target).href;
  return `${href}${mark}/${"../".repeat(href.split("/").filter(Boolean).length)}${name}`;
}

describe("web-mode gate -- paths pi rewrites before opening", () => {
  const TOOLS = ["read", "write", "edit"];
  let notebook: string;
  beforeEach(() => {
    notebook = path.join(project, "notebook.md");
  });
  const gate = (toolName: string, input: Record<string, unknown>) =>
    withoutOpens(() => shouldBlockTool(toolName, input, [notebook], project));
  // Whether or not the notebook has been written yet.
  const bothWays = (check: () => void) => {
    check();
    fs.writeFileSync(notebook, "");
    check();
  };

  it.each([
    ["file: URL + query", () => urlReadingAs("notebook.md", path.join(outside, "f.txt"), "?")],
    ["file: URL + fragment", () => urlReadingAs("notebook.md", path.join(outside, "f.txt"), "#")],
    ["@ taken as part of a segment", () => "@../x/../../notebook.md"],
  ])("blocks a path that reads as the notebook while pi opens another file: %s", (_name, make) => {
    const p = make();
    expect(path.resolve(project, p)).toBe(notebook);
    expect(resolveToCwd(p, project)).not.toBe(notebook);
    bothWays(() => {
      for (const toolName of TOOLS) {
        expect(gate(toolName, { path: p }), toolName).toMatchObject({ block: true });
        expect(gate(toolName, { file_path: p }), toolName).toMatchObject({ block: true });
      }
    });
  });

  it("blocks a file: URL pi throws on, though it reads as the notebook", () => {
    const p = "file:///a%2Fb?/../../notebook.md";
    expect(path.resolve(project, p)).toBe(notebook);
    expect(() => resolveToCwd(p, project)).toThrow();
    for (const toolName of TOOLS)
      expect(gate(toolName, { path: p }), toolName).toMatchObject({ block: true });
  });

  it("blocks a read that falls back from a missing notebook to another file", () => {
    const quoted = path.join(project, "it's");
    const curly = path.join(project, "it\u2019s");
    fs.mkdirSync(quoted);
    fs.mkdirSync(curly);
    fs.writeFileSync(path.join(curly, "notebook.md"), "");
    const inQuoted = (toolName: string) =>
      withoutOpens(() =>
        shouldBlockTool(
          toolName,
          { path: "notebook.md" },
          [path.join(quoted, "notebook.md")],
          quoted,
        ),
      );
    expect(inQuoted("read")).toMatchObject({ block: true });
    expect(inQuoted("write")).toBeUndefined();
    fs.writeFileSync(path.join(quoted, "notebook.md"), "");
    expect(inQuoted("read")).toBeUndefined();
  });

  it("still allows the notebook, and no spelling it refused before", () => {
    bothWays(() => {
      for (const toolName of TOOLS) {
        for (const p of ["notebook.md", "./notebook.md", "x/../notebook.md", notebook])
          expect(gate(toolName, { path: p }), `${toolName} ${p}`).toBeUndefined();
        for (const p of ["@notebook.md", "~/project/notebook.md", pathToFileURL(notebook).href])
          expect(gate(toolName, { path: p }), `${toolName} ${p}`).toMatchObject({ block: true });
      }
    });
  });
});
