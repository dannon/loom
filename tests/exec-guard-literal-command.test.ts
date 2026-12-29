// The bash safe list only holds for a command that is exactly what its text
// says. These cover options that do more than read, words the shell could read
// another way, and the ordinary commands that must stay quiet.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyBash } from "../extensions/orbit/exec-guard/bash-risk";
import { judgeSafeCommand, literalWords } from "../extensions/orbit/exec-guard/literal-command";
import { createPathResolver, gitTrustsPlainDir } from "../extensions/orbit/exec-guard/path-jail";
import { decide } from "../extensions/orbit/exec-guard/policy";

let base: string, home: string, project: string;
beforeAll(() => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-literal-")));
  home = path.join(base, "home");
  project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
  // The path resolver works from the process's directory, and the credential
  // check looks the home dir up itself.
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(base, { recursive: true, force: true });
});

// As a command in a POSIX shell would spell it, on Windows too.
const sh = (p: string) => p.replaceAll("\\", "/");

function judge(command: string, trusted: string[] = []) {
  return decide(
    {
      toolName: "bash",
      toolInput: { command },
      modelTier: "trusted",
      config: {
        enabled: true,
        dangerouslyBypassPermissions: false,
        trustedWorkspaces: trusted,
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

describe("options that do more than read", () => {
  it.each([
    // run a program
    "find . -exec python3 p.py {} +",
    "find . -maxdepth 0 -execdir sh p.sh",
    "find . -ok sh p.sh",
    "fd p.py -x python3",
    "fd p.py -Hx python3",
    "fd p.py --exec-batch python3",
    "rg --pre bash x w.sh",
    "rg --pre=bash x w.sh",
    "rg --hostname-bin=./x x",
    "git diff --ext-diff",
    "git log --show-signature",
    "git log --format=%G?",
    "git log --format=%+G?",
    'git log "--format=% GS"',
    // write or delete
    "find . -delete",
    "find -- . -delete",
    "find . -fprintf out x",
    "git log -1 --format=x --output=/home/me/.zshenv",
    "git diff --output ../x",
    "file -C -m m",
    // print a file the option names
    "date -f notes",
    "date -f=x",
    "date --file=notes",
    "date -r notes",
    "file -f notes",
    "file -bf notes",
    "file --files-from=notes",
    "wc --files0-from=notes",
    "wc --files0-f=notes",
    "du --files0-from=notes",
    "find -files0-from notes",
    "rg -fnotes -e x",
    "grep -f notes x",
    "git diff --no-index a b",
    // set the clock
    "date 010100002030",
    "date -d",
    "date -d --set=x",
    "date +*",
  ])("asks: %s", (command) => expect(judge(command).decision).toBe("ask"));
});

// Each of these is off its command's list on purpose. On its own, so that adding
// one back can't hide behind another.
describe("options left out because they", () => {
  it.each([
    ["run a program", "rg", "--pre --pre=x --hostname-bin -z --search-zip"],
    ["run a program", "fd", "-x -X --exec --exec-batch -l --list-details"],
    ["run a program", "file", "-z -Z --uncompress --uncompress-noreport"],
    ["run a program", "find", "-exec -execdir -ok -okdir"],
    ["run a program", "git diff", "--ext-diff --textconv"],
    ["run a program", "git log", "--ext-diff --textconv --show-signature"],
    ["run a program", "git show", "--ext-diff --textconv --show-signature"],
    ["write or delete a file", "find", "-delete -fls -fprint -fprint0 -fprintf"],
    ["write or delete a file", "file", "-C --compile"],
    ["write or delete a file", "git diff", "--output --output=x"],
    ["write or delete a file", "git log", "--output --output=x"],
    ["read a file of their own", "git diff", "-O -Ox --no-index"],
    ["read a file of their own", "file", "-f --files-from -m --magic-file"],
    ["read a file of their own", "grep", "-f --file --exclude-from"],
    ["read a file of their own", "rg", "-f --file --ignore-file"],
    ["read a file of their own", "fd", "--ignore-file --base-directory --search-path"],
    ["read a file of their own", "wc", "--files0-from"],
    ["read a file of their own", "du", "-X --exclude-from --files0-from"],
    ["read a file of their own", "find", "-f -files0-from"],
    ["read a file or set the clock", "date", "-f --file -r --reference=x -s --set=x"],
  ])("%s: %s %s", (_why, command, options) => {
    for (const option of options.split(" "))
      expect(judge(`${command} ${option}`).decision, option).toBe("ask");
  });
});

describe("words the shell could turn into something else", () => {
  it.each([
    `find {p.py,"$@"-exec} python3 '{}' +`,
    `find {.,"$@"-delete}`,
    "fd p.py {4294967295..4294967295}xpython3",
    `rg {x,"$@"--pre=bash} p.sh`,
    "find . $!-exec sh p.sh",
    "find . ?exec sh p.sh",
    "find . \\-delete",
    `find . "-delete"`,
    `find . -"del"ete`,
    "find . -maxdepth 0 ! -name $'.\\'' -exec sh p.sh {} +",
    "file {a..},-f/x}",
    "file ?f.netrc",
    "file */x",
    // A wildcard for something that prints contents could match any file.
    "cat data/*.csv",
    "head ./*.csv",
    "tail data/*.log",
    "grep x data/*.log",
    "rg x src/*.ts",
    "git diff src/*.ts",
    // The matching file name would say what the format is.
    "git log --format=*",
    "git log --pretty=%*",
    "cat -- --include=x/../.e*",
    "git diff -- notes.txt --stat=x/../.e*",
    "git show 'HEAD^{/a:b}:../outside.txt'",
    "git show 'HEAD^{/a:b}:./.env'",
    "wc ?-files0*",
    "du -a ?-files0*",
    "git log HEAD@{0,--output=x}",
    "file 'x -f/x ' $BASH_EXECUTION_STRING",
    "rg x $(echo --pre=sh)",
    "echo $GALAXY_API_KEY",
    "echo ../*",
    "cat $X/Users/me/notes.txt",
    "cat ~other/notes.txt",
    "ls .*",
    "ls data/.*",
    "ls data/*/../../..",
    "cat a\u00a0b",
    "echo\fx/../../bin/sh p.sh",
    "git\fstatus\fx/../sh p.sh",
  ])("asks: %s", (command) => expect(judge(command).decision).toBe("ask"));

  it("checks the path the program receives, however it was quoted", () => {
    for (const command of [
      `cat "$HOME"/.aws/config`,
      `cat '${sh(home)}'/.aws/config`,
      `cat \\${sh(home)}/.aws/config`,
      `cat $PWD/../.aws/config`,
      `git diff /dev/null ${sh(home)}/.aws/config`,
      `file -f${sh(home)}/.aws/config`,
      `file -bf${sh(home)}/.aws/config`,
      `grep -hf${sh(home)}/.aws/config x`,
      `rg -nf../.aws/config x`,
      `date -f ${sh(home)}/.aws/config`,
      `date -f${sh(home)}/.aws/config`,
      `date --file=${sh(home)}/.aws/config`,
    ])
      expect(judge(command), command).toMatchObject({
        decision: "deny",
        category: "read:credential-store",
      });
    expect(judge(`rg -uu . "$PWD/.."`).category).toBe("read:escape");
    expect(judge(`ls '${sh(home)}/my docs'`).category).toBe("read:escape");
  });

  it("checks a word that looks like an option as a file name too", () => {
    const up = "x/../../.netrc";
    for (const command of [
      `cat -- --include=${up}`,
      `cat notes.txt --include=${up}`,
      `head -- -a=${up}`,
      `grep -h '' -- -e/../../.netrc`,
      `rg '' -- -g/../../.netrc`,
      `rg '' -- --glob=${up}`,
      `git diff -- notes.txt -S/../../.netrc`,
      `git diff -- notes.txt --stat=${up}`,
      "git show :0:../.netrc",
      "git diff ':(top)../.netrc'",
    ])
      expect(judge(command), command).toMatchObject({ decision: "deny" });
    for (const command of ["ls -- --a=x/../..", "stat -- -f/../../x", "fd . -- -E/../.."])
      expect(judge(command).category, command).toBe("read:escape");
  });

  it("keeps the outside-the-workspace verdict for a command it stops trusting", () => {
    // A trusted workspace allows unknown commands, so losing the path would
    // loosen these.
    for (const command of ["cat /etc/passwd {a,b}", "find /etc -delete", "wc --files0-from=/etc/x"])
      expect(judge(command, [project]).category, command).toBe("read:escape");
  });
});

describe("ordinary commands stay quiet", () => {
  it.each([
    "ls",
    "ls -la data",
    "ls *.csv",
    "ls -d */",
    "ls -lh data/*.fastq.gz",
    "ls --color=never $PWD/data",
    "cat 'my notes.txt'",
    "cat ~/project/notes.txt",
    "head -n 20 a.csv",
    "head -20 a.csv",
    "tail -n +2 a.csv",
    "tail -c-10 a",
    "wc -l ./*.csv",
    "wc -l data/a.csv data/b.csv",
    "du -sh data",
    "du -h --max-depth=1 .",
    "df -h",
    "stat -f%z a",
    "stat -c '%s %n' a",
    "file data/a.bam",
    "file --mime-type data/*.bam",
    "grep -rn 'def main' src",
    "grep -rn --include=*.py TODO .",
    'grep -E "foo.*bar\\." a.log',
    "grep -A3 -B 2 x a.log",
    "rg -n --hidden -g '*.ts' foo src",
    "rg -tpy foo",
    "fd -e py",
    "fd -tf main src",
    "find . -name '*.ts' -not -path './node_modules/*'",
    "find $PWD -name x",
    "find . ! -name x -type f -mtime -7 -size +10M",
    "find . \\( -name a -o -name b \\) -print",
    "find . -maxdepth 2 -printf '%p\\n'",
    "git status",
    "git status -sb",
    "git status --porcelain=v1",
    "git diff HEAD~1 -- src/a.ts",
    "git diff --stat main...HEAD",
    "git log --oneline -20",
    "git log --since='2 days ago' --format='%h %s'",
    "git log --author=dana -p -- src",
    "git show HEAD^:src/a.ts",
    "git show --stat HEAD",
    "git show -W --cc HEAD",
    "git diff -- . ':!package-lock.json'",
    "date",
    "date -u +%Y-%m-%dT%H:%M:%SZ",
    "date -d '2 days ago' +%F",
    "date -v-1d +%F",
    "date -d '-2 days' +%F",
    "date --date '2 days ago' +%F",
    'grep -n "foo$" a.log',
    "git log HEAD@{u}..HEAD",
    "git show stash@{0}",
    "rg -d 2 foo",
    "find . -perm -u+x -mmin -0.5",
    "grep -rn --include='src/*.ts' x .",
    "echo hello, world",
    'echo "it\'s done!"',
    "echo done!",
    "echo === start",
    "which python3",
    "which /usr/bin/python3",
    "uname -a",
    "pwd",
    "whoami",
  ])("%s", (command) => expect(judge(command)).toMatchObject({ decision: "allow" }));
});

describe("literalWords agrees with bash", () => {
  const FRAGMENTS = [
    ..."abz09_@%+:,./^=-~!#*?[]{}()'\"\\$ \t".split(""),
    ...[
      "-exec",
      "$HOME",
      "$PWD",
      '"$HOME"',
      "$HOME/",
      "$@",
      '"$@"',
      "$!",
      "~/",
      "''",
      '""',
      "{a,b}",
    ],
    ...[
      "a..b",
      "{1..3}",
      "@{0}",
      "@{u}",
      '"b$"',
      "{u}",
      "$'x'",
      '$"x"',
      "\\ ",
      "\\'",
      '\\"',
      "'a b'",
      '"a  b"',
      '"a\\$b"',
      '"\\x"',
      "\u00e0",
    ],
  ];
  // A fixed seed: a failure has to be repeatable.
  let seed = 20261227;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;

  it.skipIf(process.platform === "win32")("on generated words", () => {
    const cases: { command: string; words: string[] }[] = [];
    for (let i = 0; i < 30000; i++) {
      let command = "x";
      for (let k = next(7) + 1; k > 0; k--)
        command += (next(3) ? "" : " ") + FRAGMENTS[next(FRAGMENTS.length)];
      const words = literalWords(command, home, project);
      if (!words || words.some((w) => w.globs.length)) continue;
      cases.push({ command, words: words.map((w) => w.text) });
    }
    expect(cases.length).toBeGreaterThan(1000);
    const script = cases.map((c) => `printf '%s\\0' ${c.command}; printf '\\1\\0'`).join("\n");
    const out = execFileSync("bash", ["--noprofile", "--norc"], {
      // Linux caps one argument at 128 KiB.
      input: script,
      cwd: project,
      env: { PATH: process.env.PATH, HOME: home, LC_ALL: "en_US.UTF-8" },
      encoding: "utf8",
      maxBuffer: 1 << 26,
    }).split("\x01\0");
    cases.forEach((c, i) => {
      const got = out[i].split("\0").slice(0, -1);
      // `./` is put in front of a quoted `~` or `$` for the path checks.
      expect(
        c.words.map((w) => w.replace(/^\.\/(?=[~$])/, "")),
        c.command,
      ).toEqual(got.map((w) => w.replace(/^\.\/(?=[~$])/, "")));
    });
  });

  it("on names the shell would split or expand again", () => {
    expect(literalWords("ls $HOME", "/tmp/my home", project)).toBeNull();
    expect(literalWords('ls "$HOME"', "/tmp/my home", project)?.[1].text).toBe("/tmp/my home");
    // The path checks expand a leading `~` themselves, so a quoted one is marked.
    expect(literalWords("cat '~/x'", home, project)?.[1].text).toBe("./~/x");
    expect(literalWords("ls '~'/*", home, project)?.[1]).toEqual({ text: "./~/*", globs: [4] });
  });
});

describe("a long line", () => {
  it("is refused rather than checked", () => {
    const { problem } = judgeSafeCommand(`cat ${"a/".repeat(3000)}`, home, project);
    expect(problem).toBe("too long to check");
  });

  it("stays fast on a long line", () => {
    const started = performance.now();
    classifyBash(`find . ${"-name '*.x' -o ".repeat(4000)}-exec sh p.sh`, home, project);
    classifyBash(`cat ${'"$HOME"/a '.repeat(4000)}`, home, project);
    classifyBash(`git show HEAD:${"a/".repeat(24000)}`, home, project);
    judge(`git log ${"a/".repeat(24000)}`);
    judge(`git log ${`${"a/".repeat(2040)} `.repeat(12)}`);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

// A folder with a HEAD file and the rest of a bare repository is one to git,
// whose config there can name a program.
describe("git in a folder that could pass for a repository", () => {
  const write = (target: string, toolName = "write", key = "path") =>
    writeInput(toolName, { [key]: path.join(project, target), content: "x" });
  const writeInput = (toolName: string, toolInput: Record<string, unknown>) =>
    decide(
      {
        toolName,
        toolInput,
        modelTier: "trusted",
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
    ).decision;
  const head = () => path.join(project, "HEAD");
  const dotGit = () => path.join(project, ".git");
  afterEach(() => {
    for (const p of [head(), dotGit(), path.join(home, "HEAD")])
      fs.rmSync(p, { recursive: true, force: true });
  });

  it("asks when there is a HEAD file and no .git", () => {
    expect(judge("git status").decision).toBe("allow");
    fs.writeFileSync(head(), "ref: refs/heads/main\n");
    for (const command of ["git status", "git diff", "git log", "git show"])
      expect(judge(command).decision, command).toBe("ask");
    expect(judge("ls").decision).toBe("allow");
  });

  // A batch of tool calls is judged before any of it runs, so the write has to
  // ask: the check on the git command can't see it yet.
  it("asks before writing a HEAD file, or downloading one", () => {
    for (const target of ["HEAD", "head", "sub/HEAD"]) {
      expect(write(target), target).toBe("ask");
      expect(write(target, "download_dataset", "file_path"), target).toBe("ask");
    }
    expect(write("HEAD.csv")).toBe("allow");
    expect(write("HEAD.csv", "download_dataset", "file_path")).toBe("allow");
    expect(write(".git/config", "download_dataset", "file_path")).toBe("ask");
  });

  it("a download that names the record is denied whatever its other paths are", () => {
    for (const input of [
      { path: "HEAD", file_path: "notebook.md" },
      { file_path: "notebook.md", path: "HEAD" },
      { output_path: ".git/x", file_path: ".orbit/state/registry.json" },
    ])
      expect(writeInput("download_dataset", input), JSON.stringify(input)).toBe("deny");
  });

  it.skipIf(process.platform === "win32")("asks when it can't tell what the .git is", () => {
    fs.symlinkSync(".git", dotGit());
    expect(judge("git status").decision).toBe("ask");
    fs.unlinkSync(dotGit());
    fs.symlinkSync("gone", dotGit());
    fs.writeFileSync(head(), "x");
    expect(judge("git status").decision).toBe("ask");
  });

  it.skipIf(process.platform === "win32")("looks above where a linked cwd really is", () => {
    const real = path.join(home, "data", "ws");
    const link = path.join(project, "link");
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(real, link);
    try {
      expect(gitTrustsPlainDir(link)).toBe(false);
      fs.writeFileSync(path.join(home, "data", "HEAD"), "x");
      expect(gitTrustsPlainDir(link)).toBe(true);
    } finally {
      fs.rmSync(path.join(home, "data"), { recursive: true });
      fs.unlinkSync(link);
    }
  });

  it("asks when the .git is not a whole repository, or the HEAD is further up", () => {
    fs.mkdirSync(dotGit());
    fs.writeFileSync(head(), "x");
    expect(judge("git status").decision).toBe("ask");
    fs.writeFileSync(path.join(dotGit(), "HEAD"), "x");
    expect(judge("git status").decision).toBe("ask");
    fs.rmSync(head());
    fs.writeFileSync(path.join(home, "HEAD"), "x");
    expect(judge("git status").decision).toBe("ask");
  });

  it("stays quiet in a real repository or worktree, whose .git only a prompt can change", () => {
    fs.writeFileSync(head(), "x");
    fs.mkdirSync(dotGit());
    fs.writeFileSync(path.join(dotGit(), "HEAD"), "ref: refs/heads/main\n");
    for (const dir of ["objects", "refs"]) fs.mkdirSync(path.join(dotGit(), dir));
    expect(judge("git status").decision).toBe("allow");
    fs.rmSync(dotGit(), { recursive: true });
    fs.writeFileSync(dotGit(), "gitdir: elsewhere\n");
    expect(judge("git status").decision).toBe("allow");
    for (const target of [".git", ".git/HEAD", ".git/config"])
      expect(write(target), target).toBe("ask");
  });
});
