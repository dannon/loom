import * as path from "path";
import { classifyBash } from "./bash-risk";
import { expandHome, gitTrustsPlainDir } from "./path-jail";
import { piOpenedPath } from "../pi-tool-path";
import {
  isSensitivePath,
  isCredentialStore,
  isProtectedWritePath,
  isOrbitStatePath,
  isRecordStorePath,
} from "./sensitive-read";
import type { PolicyDeps, PolicyRequest, PolicyResult } from "./types";
import {
  classifyGalaxyDestructive,
  describeGalaxyDestructive,
  isGalaxyDestructiveCurl,
} from "../../../shared/galaxy-destructive.js";
import type { GalaxyDestructiveOp } from "../../../shared/galaxy-destructive.js";

// A dedicated credential store's CONTENTS are never readable by the agent --
// denied for every tier, not downgraded to an ask. This is the floor that closes
// #183: a capable model that gets to read ~/.orbit/config.json echoes the keys
// straight into the provider's request logs. Approval can't override it.
function denyCredentialStore(p: string, home: string): PolicyResult {
  return {
    decision: "deny",
    category: "read:credential-store",
    reason: `access to credential store ${shown(p, home)} blocked for all models`,
  };
}

// Reasons land in the activity log, and a path the classifier resolved is
// absolute; spelling the home dir as `~` keeps the username out of it.
// Slashes and case are folded only where the host does the same: on Linux and
// macOS a backslash is part of a name, and turning it into a slash would name a
// different file.
function shown(p: string, home: string): string {
  const slashed = (s: string) => (path.sep === "\\" ? s.replace(/\\/g, "/") : s);
  const folded = (s: string) => (process.platform === "linux" ? s : s.toLowerCase());
  const fp = slashed(p);
  const fh = slashed(home).replace(/\/+$/, "");
  if (!fh) return p;
  if (folded(fp) === folded(fh)) return "~";
  return folded(fp).startsWith(folded(fh) + "/") ? `~/${fp.slice(fh.length + 1)}` : p;
}

const FILE_WRITE_TOOLS = new Set(["write", "edit"]);
// Tools that write a local file they're handed a path for. Readers that take a
// path (the local uploader) are left alone: reading the notebook is fine.
const LOCAL_WRITER_TOOL = /download/i;
// Parameter names those tools use for the destination.
const LOCAL_PATH_KEY = /^(?:file_?path|path|output_?path|dest(?:ination)?(?:_path)?|out_?file)$/i;
// The record files only the hooked file tools may write.
const RECORD_BASENAMES = new Set(["notebook.md", "activity.jsonl"]);
// Read-like pi tools that take an optional `path`. grep reads file CONTENTS, so
// `grep <pat> ~/.ssh/id_rsa` is a credential-leak vector; ls/find/glob enumerate
// names under a path. All face the sensitive-path floor AND the workspace jail --
// a read pointed outside the work dir prompts, same as a write. A path-less call
// (e.g. grep with just a pattern) searches the cwd and is allowed.
const FILE_READ_TOOLS = new Set(["read", "grep", "ls", "find", "glob"]);

function pick(toolInput: Record<string, unknown>, key: string): string | undefined {
  const v = toolInput[key];
  return typeof v === "string" ? v : undefined;
}

// pi declares its file tools with a `path` parameter, but every one of their
// renderers resolves `file_path ?? path` (dist/core/tools/{edit,write,read}.js):
// the Anthropic spelling arrives often enough that pi displays it. A floor must
// not assume one spelling, so both keys are collected and each check below runs
// across all of them -- a benign `path` cannot launder a sensitive `file_path`,
// and the path the human is asked about is one the tool could actually touch.
const PATH_KEYS = ["path", "file_path"];

interface PathTarget {
  /** How the path is named in a reason. */
  raw: string;
  /** Absolute, symlinks not followed. */
  lexical: string;
  resolved: string;
  inside: boolean;
}

interface FileTargets {
  targets: PathTarget[];
  /** The file pi opens, when `path` as typed doesn't plainly name it. */
  opens?: string;
}

/** Every reading of the paths a file tool was given: as the model typed them,
 *  with the home dir expanded, and as pi rewrites them before opening, so a
 *  floor holds if either one trips it. Null when pi can't open `path` at all; a
 *  `file_path` it can't open is judged as typed only, since pi never opens it. */
function fileTargets(req: PolicyRequest, deps: PolicyDeps): FileTargets | null {
  const typed: PathTarget[] = [];
  const opened: PathTarget[] = [];
  let opens: string | undefined;
  for (const key of PATH_KEYS) {
    const raw = pick(req.toolInput, key);
    if (!raw || typed.some((t) => t.raw === raw)) continue;
    const lexical = path.resolve(req.cwd, expandHome(raw, deps.home));
    typed.push({ raw, lexical, ...deps.resolver.contains(raw) });
    const file = piOpenedPath(req.toolName, raw, req.cwd, deps.home);
    if (file === null) {
      if (key === "path") return null;
      continue;
    }
    // Name the file pi opens, not the spelling that hid it.
    const target = path.resolve(file);
    const name = target === lexical ? raw : shown(target, deps.home);
    // Only `path` is ever opened, so a `file_path` beside it must not be the one
    // the prompt leads with.
    const beside = pick(req.toolInput, "file_path");
    const alone = !beside || beside === raw;
    if (key === "path" && (target !== lexical || !alone || !isPlainSpelling(raw))) {
      opens = printable(shown(target, deps.home));
    }
    opened.push({ raw: name, lexical: target, ...deps.resolver.contains(file) });
  }
  return { targets: [...typed, ...opened], opens };
}

// `x/../../y` is a harmless way to write a path, but a long one can push the name
// that matters into the part a prompt cuts out. So can a long run of `../`, which
// normalizing keeps.
const LONG_SPELLING = 200;
function isPlainSpelling(raw: string): boolean {
  const slashed = (p: string) => p.replace(/\\/g, "/");
  return raw.length <= LONG_SPELLING && slashed(path.normalize(raw)) === slashed(raw);
}

// A name can hold a line break or a text-direction mark, which would let it pass
// for part of the prompt.
export function printable(p: string): string {
  return p.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

function unopenable(req: PolicyRequest): PolicyResult {
  return {
    decision: "deny",
    category: "path:unresolvable",
    reason: `${req.toolName} path is not a usable file URL; pass a plain path`,
  };
}

// Apply the weak-model + non-interactive modifiers to an `ask`.
function finalizeAsk(
  req: PolicyRequest,
  category: string,
  reason: string,
  opens?: string,
): PolicyResult {
  if (req.modelTier === "weak") {
    return { decision: "deny", category, reason: `${reason} (denied: low-capability model)` };
  }
  if (!req.interactive) {
    return {
      decision: "deny",
      category,
      reason: `${reason} (denied: no interactive session to approve)`,
    };
  }
  return { decision: "ask", category, reason, ...(opens && { opens }) };
}

// A destructive, irreversible Galaxy operation (#338). Always confirm -- regardless of
// model tier, so it deliberately does NOT go through finalizeAsk (no weak->deny downgrade).
// A non-interactive session has no one to approve, so it denies rather than running silently.
function destructiveGalaxy(req: PolicyRequest, op: GalaxyDestructiveOp): PolicyResult {
  const headline = describeGalaxyDestructive(op).headline;
  if (!req.interactive) {
    return {
      decision: "deny",
      category: "galaxy:destructive",
      reason: `${headline} (denied: no interactive session to approve)`,
    };
  }
  return { decision: "ask", category: "galaxy:destructive", reason: headline };
}

export function decide(req: PolicyRequest, deps: PolicyDeps): PolicyResult {
  // 1. Bypass short-circuit (human-only; see guardian-config.resolveBypass).
  if (req.config.dangerouslyBypassPermissions) {
    return { decision: "allow", category: "bypass", reason: "permissions bypassed" };
  }

  // pi emits its built-in file tools lowercase ("bash"/"read"/"write"/"edit"); we
  // normalize so a future capitalized or renamed emission can't slip past the jail
  // into the "other -> allow" bucket. (Verified: pi has exactly write+edit, lowercase.)
  const toolName = req.toolName.toLowerCase();

  if (toolName === "bash") {
    const command = pick(req.toolInput, "command") ?? "";
    let c = classifyBash(command, deps.home, req.cwd);
    if (c.kind === "safe" && /^\s*git\s/.test(command) && gitTrustsPlainDir(req.cwd)) {
      c = {
        ...c,
        kind: "unknown",
        reason: "git may take a folder with a HEAD file in it for a repository",
      };
    }
    if (c.kind === "catastrophic") {
      return { decision: "deny", category: "bash:catastrophic", reason: c.reason };
    }
    // The classifier judges the command string; only this layer has a resolver.
    // A write target that looks like ordinary work product in the analysis
    // workspace but realpaths into Orbit's own state is still Orbit's own state.
    for (const p of c.stateDirWriteTargets) {
      if (isOrbitStatePath(deps.resolver.contains(p).resolved, deps.home)) {
        return {
          decision: "deny",
          category: "bash:catastrophic",
          reason: "write to the Orbit config directory",
        };
      }
    }
    // Sensitive-read floor: every content-read target, including inside a pipe or
    // compound command (closes the `cat secret | tool` evasion). A dedicated
    // credential store is denied for ALL tiers; any other sensitive path
    // downgrades to an ask (deny for weak / non-interactive).
    // Targets resolved after a cd go first, so the credential store a cd reached
    // is denied even when the operand as typed is only basename-sensitive
    // (`cd ~/.ssh && cat id_rsa`). A command with no cd has none, and keeps the
    // single first-match pass it always had.
    const cdReads = c.cdReadPaths.map((p) => ({ p, ...deps.resolver.contains(p) }));
    for (const { p, resolved } of cdReads) {
      if (isCredentialStore(resolved, deps.home)) return denyCredentialStore(p, deps.home);
    }
    for (const p of c.sensitiveReadPaths) {
      const { resolved } = deps.resolver.contains(p);
      if (isCredentialStore(resolved, deps.home)) return denyCredentialStore(p, deps.home);
      if (isSensitivePath(resolved, deps.home)) {
        return finalizeAsk(req, "read:sensitive", `read of sensitive path ${shown(p, deps.home)}`);
      }
    }
    for (const { p, resolved } of cdReads) {
      if (isSensitivePath(resolved, deps.home)) {
        return finalizeAsk(req, "read:sensitive", `read of sensitive path ${shown(p, deps.home)}`);
      }
    }
    // Workspace-jail floor: only confidently-parsed simple read commands, so a
    // compound command's jail semantics stay unchanged (it falls to "unknown").
    for (const p of c.readPaths) {
      const { inside } = deps.resolver.contains(p);
      if (!inside) {
        return finalizeAsk(req, "read:escape", `read outside workspace: ${p}`);
      }
    }
    if (c.kind === "safe") {
      return { decision: "allow", category: "bash:safe", reason: c.reason };
    }
    // Destructive Galaxy API call via raw curl/wget (DELETE /api/histories/{id}). A
    // guardrail, not a boundary -- routes the unknown command to the same destructive
    // confirm as the tool path (asks even a weak model) instead of a generic "unknown" ask.
    // Catastrophic pipes were already denied above, so they never reach here.
    {
      const op = isGalaxyDestructiveCurl(command);
      if (op) return destructiveGalaxy(req, op);
    }
    // Unknown command. A trusted workspace relaxes by one notch only, and only
    // for this category: trusted model ask->allow, weak model deny->ask (the
    // human stays in the loop). It never lifts the catastrophic/jail/sensitive
    // floor above, and it never covers a command run after a cd into Orbit's own
    // state or a credential store -- trusting the workspace says nothing about
    // those directories.
    // Nor a line that names the analysis record or the registry: what an
    // interpreter or script does with them is beyond this classifier, and the
    // shell write forms it does model are denied above.
    if (req.config.trustedWorkspaces.includes(req.cwd) && !c.guardedCwd && !c.namesRecord) {
      if (req.modelTier === "trusted") {
        return {
          decision: "allow",
          category: "bash:trusted-workspace",
          reason: "unknown command in trusted workspace",
        };
      }
      if (!req.interactive) {
        return {
          decision: "deny",
          category: "bash:unknown",
          reason: `${c.reason} (denied: no interactive session to approve)`,
        };
      }
      return { decision: "ask", category: "bash:trusted-workspace", reason: c.reason };
    }
    // Unrecognized command in an untrusted workspace. Both tiers get a human
    // approval prompt when interactive -- a weak model is no longer hard-denied
    // here, so a user who explicitly chose local execution can approve routine
    // local work (run a script it just wrote, a compound/redirected command)
    // instead of being stuck (#232). Nothing is auto-allowed: the silent pass
    // stays reserved for a trusted model in a trusted workspace (above), and the
    // catastrophic / credential-store / sensitive-read / jail floors are all
    // enforced before this point, so this branch only governs the residual
    // "command we can't reason about" case. A headless session still denies --
    // there is no one to approve.
    if (!req.interactive) {
      return {
        decision: "deny",
        category: "bash:unknown",
        reason: `${c.reason} (denied: no interactive session to approve)`,
      };
    }
    return { decision: "ask", category: "bash:unknown", reason: c.reason };
  }

  if (FILE_READ_TOOLS.has(toolName)) {
    // Each floor sweeps every target before the next one runs, so the strictest
    // verdict wins no matter which key carries the offending path.
    const files = fileTargets(req, deps);
    if (!files) return unopenable(req);
    const { targets, opens } = files;
    for (const t of targets) {
      if (isCredentialStore(t.resolved, deps.home)) return denyCredentialStore(t.raw, deps.home);
    }
    for (const t of targets) {
      if (isSensitivePath(t.resolved, deps.home)) {
        return finalizeAsk(
          req,
          "read:sensitive",
          `${req.toolName} of sensitive path ${t.raw}`,
          opens,
        );
      }
    }
    // Out-of-workspace reads prompt. Sensitive paths are floored above.
    for (const t of targets) {
      if (!t.inside) {
        return finalizeAsk(
          req,
          "read:escape",
          `${req.toolName} outside workspace: ${t.raw}`,
          opens,
        );
      }
    }
    return { decision: "allow", category: "read:ok", reason: "non-sensitive read" };
  }

  if (FILE_WRITE_TOOLS.has(toolName)) {
    const files = fileTargets(req, deps);
    if (!files) return unopenable(req);
    const { targets, opens } = files;
    if (targets.length === 0) {
      return finalizeAsk(req, "write:no-path", "write with no resolvable path");
    }
    // The registry and provenance are a floor, not an ask: approving the
    // model's write to its own approval record would make the approval mean
    // nothing.
    for (const t of targets) {
      if (isRecordStorePath(t.resolved) || isRecordStorePath(t.lexical)) {
        return {
          decision: "deny",
          category: "write:record-store",
          reason: `write to Orbit's harness-owned record ${t.raw} (approvals, run evaluations, provenance) blocked for all models`,
        };
      }
    }
    // Credential-shaped writes are floored regardless of jail membership, mirroring
    // the read branch -- a secret dropped inside the workspace is still a secret.
    for (const t of targets) {
      if (isSensitivePath(t.resolved, deps.home)) {
        return finalizeAsk(req, "write:sensitive", `write to sensitive path ${t.raw}`, opens);
      }
    }
    // Gated even inside the jail: a script under .git/hooks runs on the next git
    // operation, and .loom/ is Orbit's own state -- these always prompt, regardless
    // of being in the workspace. The lone carve-out is the $HOME/.loom/analyses
    // tree (Orbit's default cwd), where the analysis's own files are work product;
    // a .git/.loom/.orbit nested inside an analysis still gates. See
    // isProtectedWritePath.
    //
    // The path as written is checked as well as the realpath: a state dir that
    // is itself a symlink (onto a bigger disk, say) realpaths to somewhere with
    // no state segment, and since it is also a jail root the write would
    // otherwise pass silently.
    for (const t of targets) {
      if ([t.resolved, t.lexical].some((p) => isProtectedWritePath(p, deps.home))) {
        return finalizeAsk(req, "write:protected", `write to protected path ${t.raw}`, opens);
      }
    }
    for (const t of targets) {
      if (!t.inside) {
        return finalizeAsk(req, "write:escape", `write outside workspace: ${t.raw}`, opens);
      }
    }
    return { decision: "allow", category: "write:in-jail", reason: "write inside workspace" };
  }

  // A tool that writes a local file it is handed a path for -- download_dataset
  // with `file_path` is the one that exists -- must not land
  // on the analysis record or the harness-owned registry, any more than the
  // shell may. Lexical and resolved both, as for the write tools, and every
  // argument is checked against the record before any of them can ask.
  const written: Array<{ value: string; places: string[] }> = [];
  for (const [key, value] of LOCAL_WRITER_TOOL.test(toolName)
    ? Object.entries(req.toolInput)
    : []) {
    if (typeof value !== "string" || !LOCAL_PATH_KEY.test(key) || value.length === 0) continue;
    const lexical = path.resolve(req.cwd, expandHome(value, deps.home));
    written.push({ value, places: [lexical, deps.resolver.contains(value).resolved] });
  }
  for (const { value, places } of written) {
    if (
      places.some(
        (p) => RECORD_BASENAMES.has(path.basename(p).toLowerCase()) || isRecordStorePath(p),
      )
    ) {
      return {
        decision: "deny",
        category: "write:record-store",
        reason: `${req.toolName} would write ${value}, part of the analysis record`,
      };
    }
  }
  for (const { value, places } of written) {
    if (places.some((p) => isProtectedWritePath(p, deps.home))) {
      return finalizeAsk(req, "write:protected", `${req.toolName} to protected path ${value}`);
    }
  }

  // Destructive Galaxy operations (whole-history delete/purge) -- called directly or
  // dispatched through the code-mode run_galaxy_tool envelope -- must be confirmed
  // regardless of tier (#338). Non-destructive Galaxy/MCP tools fall through to the allow.
  {
    const op = classifyGalaxyDestructive(toolName, req.toolInput);
    if (op) return destructiveGalaxy(req, op);
  }

  // Everything else is allowed: Galaxy/notebook tools, web fetchers, MCP. These are
  // the remote/egress surface (notebook_push_to_galaxy, galaxy_upload_*/run_user_tool,
  // skills_fetch's ~/.loom cache write) and are deliberately OUT of scope
  // for the working-dir write-jail -- a local write boundary cannot and does not
  // promise anything about data leaving the machine. Gating egress is separate future
  // work; do not let this fallthrough be read as "confined".
  return { decision: "allow", category: "other", reason: "non-local-execution tool" };
}
