// The exec-guard runs on Windows hosts too (Orbit on Windows drives bash
// through WSL or Git Bash), where Node's `path` is path.win32 and the process
// cwd carries a drive letter. The commands, home and cwd it judges are still
// shell strings. Rerun the policy and classifier suites against a simulated
// win32 host so a POSIX-only assumption shows up here, not only on the Windows
// CI leg.
import { vi } from "vitest";

vi.hoisted(() => {
  // GitHub's Windows runners check out on D:, so a path resolved against the
  // cwd and one joined from a drive-less home land on different drives.
  process.cwd = () => "D:\\a\\loom\\loom";
});
vi.mock("path", async () => {
  const actual = await vi.importActual<typeof import("path")>("path");
  return { ...actual.win32, default: actual.win32 };
});
vi.mock("node:path", async () => {
  const actual = await vi.importActual<typeof import("path")>("node:path");
  return { ...actual.win32, default: actual.win32 };
});

// Set while a test judges a path the guard must refuse, which must never open it.
const trap = vi.hoisted(() => ({ armed: false, opens: [] as string[] }));
vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  const names = ["open", "openSync", "readFile", "readFileSync", "writeFile", "writeFileSync"];
  const guarded = Object.fromEntries(
    [...names, "appendFileSync", "createReadStream", "createWriteStream"].map((name) => [
      name,
      (...args: unknown[]) => {
        if (trap.armed) {
          trap.opens.push(`${name} ${String(args[0])}`);
          throw new Error(`unexpected ${name}`);
        }
        return (actual as unknown as Record<string, (...a: unknown[]) => unknown>)[name](...args);
      },
    ]),
  );
  return { ...actual, ...guarded, default: { ...actual, ...guarded } };
});

await import("./exec-guard-policy.test");
await import("./exec-guard-bash-risk.test");

const { describe, it, expect, beforeEach, afterEach } = await import("vitest");
const { win32 } = await import("node:path");
const { decide } = await import("../extensions/orbit/exec-guard/policy");
const { piToolPath } = await import("../extensions/orbit/pi-tool-path");
const fs = await import("node:fs");

// A Windows Node host reports home and cwd with a drive and backslashes, while
// the command still says `~/.loom`.
describe("decide -- a native Windows home and cwd", () => {
  const HOME = "C:\\Users\\alice";
  const CWD = "C:\\Users\\alice\\proj";
  const fold = (p: string) => p.replace(/\\/g, "/").toLowerCase();
  const run = (command: string, cwd = CWD) =>
    decide(
      {
        toolName: "bash",
        toolInput: { command },
        modelTier: "trusted",
        config: {
          enabled: true,
          dangerouslyBypassPermissions: false,
          trustedWorkspaces: [cwd],
          extraWorkspaceRoots: [],
          consentAcknowledged: null,
          sandbox: false,
        },
        interactive: true,
        cwd,
      },
      {
        resolver: { contains: (p) => ({ resolved: p, inside: fold(p).startsWith(fold(cwd)) }) },
        home: HOME,
      },
    );

  it.each([
    "cd ~/.loom/lessons && echo x > a.md",
    "cd ~/.loom/lessons && cp /tmp/x.md galaxy-api/a.md",
    "cd ../.loom && echo x > a",
  ])("denies a write: %j", (command) => {
    const r = run(command);
    expect(r.decision).toBe("deny");
    expect(r.category).toBe("bash:catastrophic");
  });
  it("denies a credential-store read and logs it home-relative", () => {
    const r = run("cd ~/.loom && cat config.json");
    expect(r.decision).toBe("deny");
    expect(r.category).toBe("read:credential-store");
    expect(r.reason).toContain("~/.loom/config.json");
  });
  it.each([
    ["cd ~/work/x && echo > y", CWD],
    ["cd data && cp ../raw.csv .", "C:\\Users\\alice\\.loom\\analyses\\proj"],
  ])("leaves ordinary work alone: %j", (command, cwd) => {
    expect(run(command, cwd).decision).toBe("allow");
  });

  it("a path glued to an option word is judged with either slash", () => {
    for (const slash of ["/", "\\"]) {
      const up = ["x", "..", "..", ""].join(slash);
      expect(run(`head -- '--a=${up}notes.txt'`).category, slash).toBe("read:escape");
    }
  });
});

// pi rewrites these before its file tools open them, but only on Windows.
describe("decide -- file-tool paths pi rewrites on Windows", () => {
  const HOME = "C:\\Users\\alice";
  const CWD = "C:\\Users\\alice\\proj";
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    trap.opens.length = 0;
    trap.armed = true;
  });
  afterEach(() => {
    trap.armed = false;
    Object.defineProperty(process, "platform", platform);
    expect(trap.opens).toEqual([]);
  });
  const run = (toolName: string, target: string, modelTier: "trusted" | "weak" = "trusted") =>
    decide(
      {
        toolName,
        toolInput: { path: target },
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
        cwd: CWD,
      },
      {
        resolver: {
          contains: (p) => {
            const resolved = win32.resolve(CWD, p);
            return { resolved, inside: resolved.startsWith(CWD + "\\") };
          },
        },
        home: HOME,
      },
    );

  it("a write to ~\\ asks", () => {
    for (const target of ["~\\notes.txt", "@~\\notes.txt"]) {
      expect(run("write", target), target).toMatchObject({
        decision: "ask",
        category: "write:escape",
      });
      expect(run("write", target, "weak").decision, target).toBe("deny");
    }
  });
  // pi opens these inside the workspace, but as typed they point outside it, and
  // that has always asked.
  it.each(["/c", "/mnt/c", "/cygdrive/c"])("a shell path to the workspace still asks: %s", (c) => {
    const target = `${c}/Users/alice/proj/out.txt`;
    expect(piToolPath(target, CWD, HOME)).toBe(`${CWD}\\out.txt`);
    for (const tool of ["read", "write"]) {
      expect(run(tool, target), tool).toMatchObject({
        decision: "ask",
        category: `${tool}:escape`,
      });
      expect(run(tool, target, "weak").decision, tool).toBe("deny");
    }
  });
  it.each(["~\\.netrc", "/c/Users/alice/.netrc", "/mnt/c/Users/alice/.netrc"])(
    "a read of a credential store is denied: %j",
    (target) => {
      expect(run("read", target).category).toBe("read:credential-store");
    },
  );
  it("a workspace file is still allowed", () => {
    expect(run("write", "out.txt").decision).toBe("allow");
    expect(run("write", `${CWD}\\out.txt`).decision).toBe("allow");
  });
});

// The tracker models bash, so it must not reach for the host's path module.
describe("bash-risk -- the cd tracker uses posix paths only", () => {
  it("has no bare path.resolve/join/normalize/isAbsolute/relative in the tracker", () => {
    const src = fs.readFileSync(
      new URL("../extensions/orbit/exec-guard/bash-risk.ts", import.meta.url),
      "utf-8",
    );
    const start = src.indexOf("const P = path.posix;");
    const end = src.indexOf("function isFilesystemRoot");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const tracker = src
      .slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(tracker).not.toMatch(/(?<![\w.])path\.(resolve|join|normalize|isAbsolute|relative)\(/);
  });
});
