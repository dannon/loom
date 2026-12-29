// pi rewrites a model-supplied path before its file tools open it: file URLs, a
// leading `@`, `~`, Unicode spaces, and for read the macOS filename spellings.
// The guard has to judge the file pi will open as well as the path as typed, so
// these run the policy against the real path resolver and compare the guard's
// copy of the rules with pi's.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  resolveReadPathAsync,
  resolveToCwd,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";
import { createPathResolver } from "../extensions/orbit/exec-guard/path-jail";
import { piReadPath, piToolPath } from "../extensions/orbit/pi-tool-path";
import { decide } from "../extensions/orbit/exec-guard/policy";
import type { ModelTier } from "../extensions/orbit/exec-guard/types";

// Judging a path must never open it.
const opens = vi.hoisted(() => [] as string[]);
vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  const trap = (name: string) => (p: unknown) => {
    opens.push(`${name} ${String(p)}`);
    throw new Error(`unexpected ${name}`);
  };
  const names = [
    "open",
    "openSync",
    "readFile",
    "readFileSync",
    "writeFile",
    "writeFileSync",
    "appendFile",
    "appendFileSync",
    "createReadStream",
    "createWriteStream",
  ];
  const traps = Object.fromEntries(names.map((n) => [n, trap(n)]));
  return { ...actual, ...traps, default: { ...actual, ...traps } };
});
const fs = await vi.importActual<typeof import("fs")>("fs");

// pi and the credential-store check look the home dir up themselves.
const HOME_VARS = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR"] as const;
const savedEnv = HOME_VARS.map((name) => [name, process.env[name]] as const);

let home: string, project: string;
const runFrom = (dir: string) => vi.spyOn(process, "cwd").mockReturnValue(dir);
beforeEach(() => {
  opens.length = 0;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-pi-paths-")));
  project = path.join(home, "project");
  fs.mkdirSync(project);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
  // An ordinary session runs in its own workspace.
  runFrom(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
  expect(opens).toEqual([]);
});

const url = (p: string) => pathToFileURL(p).href;

function judgeInput(
  toolName: string,
  toolInput: Record<string, unknown>,
  modelTier: ModelTier = "trusted",
) {
  return decide(
    {
      toolName,
      toolInput: { content: "x", ...toolInput },
      modelTier,
      config: {
        enabled: true,
        dangerouslyBypassPermissions: false,
        trustedWorkspaces: [],
        extraWorkspaceRoots: [],
        consentAcknowledged: null,
        sandbox: false,
      },
      interactive: true,
      cwd: project,
    },
    { resolver: createPathResolver([project], home), home },
  );
}
const judge = (toolName: string, target: string, modelTier?: ModelTier) =>
  judgeInput(toolName, { path: target }, modelTier);

function expectAsk(toolName: string, target: string, category: string) {
  const trusted = judge(toolName, target);
  expect(trusted, target).toMatchObject({ decision: "ask", category });
  const weak = judge(toolName, target, "weak");
  expect(weak, `${target} (weak)`).toMatchObject({ decision: "deny", category });
}
function expectAllow(toolName: string, target: string) {
  for (const tier of ["trusted", "weak"] as const)
    expect(judge(toolName, target, tier).decision, `${target} (${tier})`).toBe("allow");
}

// Spellings pi turns into the absolute path they are built from.
const SPELLINGS: [string, (p: string) => string][] = [
  ["file URL", url],
  ["@ and a file URL", (p) => `@${url(p)}`],
  ["percent-encoded file URL", (p) => url(p).replaceAll("/.", "/%2E")],
  ["@ and an absolute path", (p) => `@${p}`],
  ["@ and ~", (p) => `@~/${path.relative(home, p)}`],
];

describe.each(SPELLINGS)("file tools given %s", (_name, spell) => {
  it.each(["read", "grep", "ls", "find"])("%s of a credential store is denied", (tool) => {
    for (const file of [".netrc", ".kube/config", ".ssh/id_ed25519"]) {
      const target = spell(path.join(home, file));
      expect(judge(tool, target), file).toMatchObject({
        decision: "deny",
        category: "read:credential-store",
      });
      expect(judge(tool, target, "weak").decision, file).toBe("deny");
    }
  });

  it.each(["write", "edit"])("%s outside the workspace asks, or denies a weak model", (tool) => {
    expectAsk(tool, spell(path.join(home, ".zshrc")), "write:escape");
  });

  it("a read outside the workspace asks", () => {
    for (const tool of ["read", "grep", "ls", "find"])
      expectAsk(tool, spell(path.join(home, "notes.txt")), "read:escape");
  });

  it("the protected and harness-owned write floors still apply inside the workspace", () => {
    expect(judge("write", spell(path.join(project, ".git/hooks/pre-commit"))).category).toBe(
      "write:protected",
    );
    expect(judge("write", spell(path.join(project, ".orbit/state/registry.json")))).toMatchObject({
      decision: "deny",
      category: "write:record-store",
    });
  });

  it("a state dir that is a symlink is still recognised by its name", () => {
    fs.mkdirSync(path.join(project, "elsewhere"));
    fs.symlinkSync(path.join(project, "elsewhere"), path.join(project, ".orbit"));
    expect(judge("write", spell(path.join(project, ".orbit/state/registry.json"))).category).toBe(
      "write:record-store",
    );
  });

  it("a file inside the workspace is allowed without a prompt", () => {
    for (const tool of ["read", "write", "edit"])
      expectAllow(tool, spell(path.join(project, "out.txt")));
  });
});

describe("file tools, other spellings", () => {
  it("a relative path is judged from the session cwd, as pi resolves it", () => {
    expectAllow("write", "out.txt");
    expectAsk("write", "../.zshrc", "write:escape");
    // From here the path as typed stays in the workspace, but pi's does not.
    runFrom(path.join(project, "sub"));
    expectAsk("write", "../.zshrc", "write:escape");
  });

  it("a Unicode space reaches the name pi opens", () => {
    fs.symlinkSync(home, path.join(project, "my data"));
    expect(judge("write", "my\u00A0data/.zshrc").category).toBe("write:escape");
  });

  it("read judges the macOS spelling pi falls back to", () => {
    fs.symlinkSync(path.join(home, "secret.txt"), path.join(project, "it\u2019s.txt"));
    fs.writeFileSync(path.join(home, "secret.txt"), "x");
    expect(judge("read", "it's.txt").category).toBe("read:escape");
    // Write has no such fallback: it makes a new file under the name as typed.
    expect(judge("write", "it's.txt").decision).toBe("allow");
  });

  it("a workspace whose own name has such a spelling still reads and writes freely", () => {
    project = path.join(home, "l'\u00E9tude 9 PM.d");
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "a.txt"), "x");
    for (const target of ["a.txt", "missing.txt"].map((f) => path.join(project, f))) {
      expect(judge("read", target).decision, target).toBe("allow");
      expect(judge("write", target).decision, target).toBe("allow");
    }
  });

  it.each(["?", "#"])("a file URL is judged without what follows its %s", (mark) => {
    const href = url(path.join(home, "notes.txt"));
    const target = `${href}${mark}/${"../".repeat(href.split("/").filter(Boolean).length)}out.txt`;
    expect(path.resolve(project, target)).toBe(path.join(project, "out.txt"));
    expectAsk("read", target, "read:escape");
    expectAsk("write", target, "write:escape");
  });

  it("an ask names the file pi opens when the path as typed doesn't", () => {
    const target = url(path.join(home, "notes.txt")).replace("notes", "n%6Ftes");
    expect(judge("write", target)).toMatchObject({
      reason: "write outside workspace: ~/notes.txt",
      opens: "~/notes.txt",
    });
    expect(judge("write", "~/notes.txt")).not.toHaveProperty("opens");
    expect(judge("write", "../notes.txt")).not.toHaveProperty("opens");
  });

  // On Windows a backslash really is a separator.
  it.skipIf(process.platform === "win32")("an ask keeps a backslash that is part of a name", () => {
    const name = "x\\..\\..\\report.txt";
    expect(judge("write", `@~/${name}`)).toMatchObject({ decision: "ask", opens: `~/${name}` });
  });

  it.runIf(process.platform === "linux")("an ask keeps a folder that differs in case", () => {
    const other = path.join(path.dirname(home), path.basename(home).toUpperCase(), "notes.txt");
    expect(judge("write", `@${other}`)).toMatchObject({ decision: "ask", opens: other });
  });

  it("a file URL that names no local path is denied", () => {
    for (const tool of ["read", "write"])
      expect(judge(tool, "file:///a%2Fb")).toMatchObject({
        decision: "deny",
        category: "path:unresolvable",
      });
  });

  it("an unresolvable file_path does not block a call, since pi only opens path", () => {
    const file_path = "file:///a%2Fb";
    for (const tool of ["read", "write"])
      for (const tier of ["trusted", "weak"] as const) {
        const verdict = (target: string) =>
          judgeInput(tool, { path: target, file_path }, tier).decision;
        expect(verdict("out.txt"), `${tool}/${tier}`).toBe("allow");
        expect(verdict(url(path.join(home, ".zshrc"))), `${tool}/${tier}`).not.toBe("allow");
        expect(judgeInput(tool, { file_path }, tier).decision, `${tool}/${tier}`).toBe("allow");
      }
  });
});

// The path as typed keeps its verdict, so judging pi's reading as well only ever
// tightens one.
describe("a path that already asked or was denied still does", () => {
  it("a Unicode space in an absolute path to the workspace", () => {
    project = path.join(home, "my data");
    fs.mkdirSync(project);
    runFrom(project);
    const target = path.join(home, "my\u00A0data", "out.txt");
    expect(piToolPath(target, project, home)).toBe(path.join(project, "out.txt"));
    expectAsk("write", target, "write:escape");
    expectAsk("read", target, "read:escape");
  });

  it("a record-store path whose decoded name is credential-shaped", () => {
    const target = `${url(path.join(project, ".orbit/state"))}/x%2Epem`;
    expect(judge("write", target)).toMatchObject({
      decision: "deny",
      category: "write:record-store",
    });
  });
});

it("a credential-shaped query string does not soften the record-store floor", () => {
  const target = `${url(path.join(project, ".orbit/state/registry.json"))}?/.env`;
  expect(judge("write", target)).toMatchObject({
    decision: "deny",
    category: "write:record-store",
  });
});

// A model that writes `$HOME/x` means the home dir, but pi opens
// <cwd>/$HOME/x, so both are judged.
describe("$HOME in a file-tool path", () => {
  it("still counts as the home dir", () => {
    expect(judge("read", "$HOME/.netrc").category).toBe("read:credential-store");
    expectAsk("write", "${HOME}/.zshrc", "write:escape");
  });

  it("does not hide where pi's literal reading lands", () => {
    // Expanded, this is a workspace file; pi opens it from <project>/$HOME.
    const { root } = path.parse(home);
    const rel = path.join(path.relative(home, root), path.relative(root, project), "x.txt");
    expect(path.resolve(home, rel)).toBe(path.join(project, "x.txt"));
    expectAsk("write", `$HOME/${rel}`, "write:escape");
  });

  describe.each([".orbit", ".loom"])("from an analysis under ~/%s", (state) => {
    beforeEach(() => {
      project = path.join(home, state, "analyses", "foo");
      fs.mkdirSync(project, { recursive: true });
      runFrom(project);
    });

    it("the analysis's own files are allowed through ~", () => {
      for (const tool of ["read", "write", "edit"])
        expectAllow(tool, `~/${state}/analyses/foo/notebook.md`);
    });

    // pi would make a directory called $HOME here and leave the real file alone.
    it.each(["$HOME", "${HOME}"])("a write through %s asks, naming where it lands", (dir) => {
      const rel = `${dir}/${state}/analyses/foo/notebook.md`;
      expectAsk("write", rel, "write:protected");
      expect(judge("write", rel).opens).toBe(`~/${state}/analyses/foo/${rel}`);
    });

    it("its protected paths and the rest of the state dir still ask", () => {
      const analysis = `$HOME/${state}/analyses/foo`;
      for (const target of [
        `${analysis}/.git/hooks/pre-commit`,
        `${analysis}/.orbit/activity.jsonl`,
        `${analysis}/.loom/activity.jsonl`,
        `$HOME/${state}/sessions/x`,
        "$HOME/../.git/hooks/pre-commit",
        "$HOME/../.orbit/activity.jsonl",
      ])
        expectAsk("write", target, "write:protected");
    });

    it("a symlink below the literal directory is judged where it lands", () => {
      const literal = path.join(project, "$HOME", state, "analyses");
      fs.mkdirSync(literal, { recursive: true });
      fs.mkdirSync(path.join(project, ".git", "hooks"), { recursive: true });
      fs.symlinkSync(path.join(project, ".git", "hooks"), path.join(literal, "foo"));
      expectAsk("write", `$HOME/${state}/analyses/foo/pre-commit`, "write:protected");
    });
  });
});

// The real check that the copy in pi-tool-path.ts has not drifted from pi.
describe("piToolPath and piReadPath agree with pi", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  afterEach(() => Object.defineProperty(process, "platform", platform));

  const outcome = async (fn: () => string | Promise<string>) => {
    try {
      return path.resolve(await fn());
    } catch {
      return "throws";
    }
  };
  const abs = path.resolve("/test-home/alice/x y.txt");
  const RAW = [
    "out.txt",
    "./a/../b",
    "../x",
    ".",
    "@",
    "~",
    "~/",
    "~/x",
    "~x",
    "~\\x",
    "@~/x",
    "@~\\x",
    "@out.txt",
    "@@out.txt",
    " @out.txt",
    abs,
    `@${abs}`,
    url(abs),
    `@${url(abs)}`,
    "a\u00A0b\u2003c\u202Fd\u205Fe\u3000f",
    "a\u1680b",
    "file:/test-home/x",
    "FILE:///test-home/x",
    "file:///a%2Fb",
    "file:///a%zz",
    "file://",
    "http://192.0.2.1/x",
    "$HOME/x",
    "/c/Users/alice/x",
    "/mnt/c/Users/alice",
    "/cygdrive/d",
    "/mnt/data/x",
    "//c/x",
    "/c\\x",
  ];

  it.each([process.platform, "win32"])("for every spelling (%s)", async (name) => {
    Object.defineProperty(process, "platform", { ...platform, value: name });
    for (const raw of RAW) {
      const pi = await outcome(() => resolveToCwd(raw, project));
      expect(await outcome(() => piToolPath(raw, project, home)), raw).toBe(pi);
      expect(await outcome(() => piReadPath(raw, project, home)), raw).toBe(
        await outcome(() => resolveReadPathAsync(raw, project)),
      );
    }
  });

  it("for every Unicode space, and the ones pi leaves alone", () => {
    const codes = [0x20, 0x85, 0xa0, 0x1680, 0x180e, 0x202f, 0x205f, 0x2028, 0x3000, 0xfeff];
    for (let code = 0x2000; code <= 0x200b; code++) codes.push(code);
    for (const space of codes.map((code) => String.fromCharCode(code)))
      for (const raw of [`a${space}b`, `${space}@x`, `@${space}~/x`])
        expect(path.resolve(piToolPath(raw, project, home)), JSON.stringify(raw)).toBe(
          resolveToCwd(raw, project),
        );
  });

  it("for the filenames read falls back to", async () => {
    const names = [
      "Shot 9.15.00\u202FPM.png",
      "e\u0301t.png",
      "l\u2019a.png",
      "l\u2019e\u0301.png",
    ];
    for (const n of names) fs.writeFileSync(path.join(project, n), "");
    for (const raw of [
      "Shot 9.15.00 PM.png",
      "\u00E9t.png",
      "l'a.png",
      "l'\u00E9.png",
      "no 1 AM.x",
    ]) {
      const pi = await resolveReadPathAsync(raw, project);
      expect(path.resolve(piReadPath(raw, project, home)), raw).toBe(pi);
    }
  });
});
