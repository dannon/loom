/**
 * OpenCode baseline runner for Orbit's TACC eval matrix.
 *
 * Drives `opencode run --standalone --archived --auto --format json` inside an
 * isolated temp workspace with the exact same TACC model config, context/token
 * limits, and pinned PyPI `galaxy-mcp` release, then normalizes OpenCode's
 * NDJSON event stream into the Pi-shaped events `evals/lib/assertions.ts` and
 * `evals/lib/usage.ts` grade while keeping raw stdout untouched.
 *
 * Safety: constructs the exact child env first (stripping Galaxy credentials
 * when `!scenario.requiresGalaxy` and clearing inherited `OPENCODE_CONFIG*`
 * overrides), and before launching against a live Galaxy server validates the
 * exact child credentials via `assertNonAdminGalaxyKey` with `redirect: "error"`
 * and a bounded timeout.
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { makeRunId, substituteRunId } from "./runner.js";
import type { ActivityEvent, AnyEvent, ModelEntry, Scenario, ScenarioRun } from "./types.js";

/** Verified PyPI release of `galaxy-mcp` (distinct from npm `@galaxyproject/galaxy-ops`). */
export const DEFAULT_GALAXY_MCP_VERSION = "1.9.0";

const PYPI_VERSION_RE = /^\d+\.\d+\.\d+([a-zA-Z0-9._+-]*)?$/;
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 10_000;

const GALAXY_CRED_ENV_KEYS = [
  "GALAXY_URL",
  "GALAXY_API_KEY",
  "ORBIT_GALAXY_URL",
  "ORBIT_GALAXY_API_KEY",
  "LOOM_GALAXY_URL",
  "LOOM_GALAXY_API_KEY",
] as const;

const OPENCODE_OVERRIDE_ENV_KEYS = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
] as const;

/**
 * Confirm the Galaxy API key belongs to a non-admin account before handing it
 * to an unsandboxed baseline harness (OpenCode or bare Pi). Fails closed on
 * redirects (`redirect: "error"`), timeouts, admin keys, non-2xx responses,
 * invalid JSON, or missing `is_admin: false`.
 */
export async function assertNonAdminGalaxyKey(
  galaxyUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = DEFAULT_PREFLIGHT_TIMEOUT_MS,
): Promise<void> {
  const trimmedUrl = galaxyUrl.trim();
  const trimmedKey = apiKey.trim();
  if (!trimmedUrl || !/^https?:\/\//i.test(trimmedUrl)) {
    throw new Error("Galaxy non-admin key check failed: GALAXY_URL must be an http(s) URL");
  }
  if (!trimmedKey) {
    throw new Error("Galaxy non-admin key check failed: GALAXY_API_KEY is empty");
  }

  const endpoint = `${trimmedUrl.replace(/\/+$/, "")}/api/users/current`;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "x-api-key": trimmedKey,
          Accept: "application/json",
        },
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(
          `Galaxy non-admin key check timed out after ${timeoutMs}ms; refusing to run unsandboxed harness`,
          { cause: err },
        );
      }
      throw new Error(
        `Galaxy non-admin key check failed (${err instanceof Error ? err.message : String(err)}); refusing to run unsandboxed harness`,
        { cause: err },
      );
    }

    if (!res.ok) {
      throw new Error(
        `Galaxy non-admin key check failed (HTTP ${res.status} from /api/users/current); refusing to run unsandboxed harness`,
      );
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      if (timedOut) {
        throw new Error(
          `Galaxy non-admin key check timed out after ${timeoutMs}ms reading response; refusing to run unsandboxed harness`,
        );
      }
      throw new Error(
        "Galaxy non-admin key check failed: /api/users/current did not return valid JSON",
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Galaxy non-admin key check failed: unexpected /api/users/current payload");
    }
    const isAdmin = (body as { is_admin?: unknown }).is_admin;
    if (isAdmin === true) {
      throw new Error(
        "Refusing to run unsandboxed baseline harness with a Galaxy admin API key (is_admin: true); use a non-admin test account",
      );
    }
    if (isAdmin !== false) {
      throw new Error(
        `Galaxy non-admin key check failed: expected boolean is_admin === false, got ${String(isAdmin)}`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the pinned PyPI `galaxy-mcp` release for baseline harnesses.
 * Defaults to `DEFAULT_GALAXY_MCP_VERSION` ("1.9.0") and can be overridden via
 * `ORBIT_EVAL_GALAXY_MCP_VERSION` (never conflated with npm `@galaxyproject/galaxy-ops`).
 */
export function resolvePinnedGalaxyMcpVersion(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = (
    override ??
    env.ORBIT_EVAL_GALAXY_MCP_VERSION ??
    DEFAULT_GALAXY_MCP_VERSION
  ).trim();
  if (!PYPI_VERSION_RE.test(candidate)) {
    throw new Error(`Invalid galaxy-mcp version '${candidate}'`);
  }
  return candidate;
}

export interface OpenCodeConfigOptions {
  galaxyEnabled: boolean;
  galaxyMcpVersion: string;
  skillsDir?: string;
}

/**
 * Build an `opencode.json` config for one eval model using `{env:VAR}`
 * references so no raw API keys or proxy URLs are written to disk.
 */
export function buildOpenCodeConfig(
  model: ModelEntry,
  opts: OpenCodeConfigOptions,
): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
  };

  if (model.providerConfig) {
    const pc = model.providerConfig;
    const baseURL = pc.baseUrlIsEnvVar ? `{env:${pc.baseUrl}}` : pc.baseUrl;
    const apiKey = `{env:${pc.apiKeyEnvVar}}`;
    cfg.provider = {
      [model.provider]: {
        npm: "@ai-sdk/openai-compatible",
        name: model.provider,
        options: {
          baseURL,
          apiKey,
        },
        models: {
          [model.model]: {
            name: model.model,
            limit: {
              context: pc.contextWindow ?? 32000,
              output: pc.maxTokens ?? 4096,
            },
          },
        },
      },
    };
  }

  if (opts.galaxyEnabled) {
    cfg.mcp = {
      galaxy: {
        type: "local",
        command: ["uvx", `galaxy-mcp==${opts.galaxyMcpVersion}`],
        enabled: true,
        environment: {
          GALAXY_URL: "{env:GALAXY_URL}",
          GALAXY_API_KEY: "{env:GALAXY_API_KEY}",
        },
      },
    };
  }

  if (opts.skillsDir) {
    cfg.instructions = [opts.skillsDir];
  }

  return cfg;
}

export interface BuildOpenCodeEnvOptions {
  baseEnv: NodeJS.ProcessEnv;
  scenarioEnv?: Record<string, string>;
  galaxyEnabled: boolean;
  tmpRoot: string;
  configPath?: string;
}

/**
 * Build the isolated child environment for an OpenCode run. Clears inherited
 * `OPENCODE_CONFIG*` overrides so host configs/plugins never leak in, and
 * strips all Galaxy credentials whenever `galaxyEnabled` is false.
 */
export function buildOpenCodeEnv(opts: BuildOpenCodeEnvOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...opts.baseEnv,
    ...(opts.scenarioEnv ?? {}),
  };
  for (const key of OPENCODE_OVERRIDE_ENV_KEYS) {
    delete env[key];
  }
  if (!opts.galaxyEnabled) {
    for (const key of GALAXY_CRED_ENV_KEYS) {
      delete env[key];
    }
  }
  env.HOME = opts.tmpRoot;
  env.USERPROFILE = opts.tmpRoot;
  env.XDG_CONFIG_HOME = path.join(opts.tmpRoot, ".config");
  env.XDG_DATA_HOME = path.join(opts.tmpRoot, ".local", "share");
  env.XDG_CACHE_HOME = path.join(opts.tmpRoot, ".cache");
  if (opts.configPath) {
    env.OPENCODE_CONFIG = opts.configPath;
  }
  return env;
}

export function buildOpenCodeRunArgs(opts: {
  model: ModelEntry | null;
  input: string;
  sessionId?: string;
}): string[] {
  const args = ["run", "--standalone", "--archived", "--auto", "--format", "json"];
  if (opts.model) {
    args.push("--model", `${opts.model.provider}/${opts.model.model}`);
  }
  if (opts.sessionId) {
    args.push("--session", opts.sessionId);
  }
  args.push(opts.input);
  return args;
}

/**
 * Extract the first `sessionID` emitted in OpenCode's `--format json` NDJSON
 * stream so multi-turn archived runs continue via `--session <id>` rather than
 * `--continue` (which ignores archived sessions).
 */
export function extractOpenCodeSessionId(ndjson: string): string | null {
  for (const rawLine of ndjson.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { sessionID?: unknown };
      if (typeof parsed.sessionID === "string" && parsed.sessionID.length > 0) {
        return parsed.sessionID;
      }
    } catch {
      // ignore truncated line
    }
  }
  return null;
}

/** Strip OpenCode's `galaxy_` MCP server namespace so bare tool assertions match. */
function normalizeOpenCodeToolName(rawName: string): string {
  if (rawName.startsWith("galaxy_") && rawName.length > "galaxy_".length) {
    return rawName.slice("galaxy_".length);
  }
  return rawName;
}

function asNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Normalize OpenCode `--format json` NDJSON events into the Pi-shaped events
 * consumed by `evals/lib/assertions.ts` and `evals/lib/usage.ts`, mapping
 * lifecycle events (`agent_start`, `turn_start`, `turn_end`, `agent_end`),
 * stripping the `galaxy_` MCP namespace while preserving `rawToolName`, and
 * surfacing incomplete streams explicitly.
 */
export function normalizeOpenCodeEvents(ndjson: string): AnyEvent[] {
  const events: AnyEvent[] = [];
  const openTools = new Map<string, string>();
  let openSteps = 0;
  let synthCounter = 0;
  let emittedAgentStart = false;

  const ensureAgentStart = () => {
    if (!emittedAgentStart) {
      emittedAgentStart = true;
      events.push({ type: "agent_start" });
    }
  };

  for (const rawLine of ndjson.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("{")) continue;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      events.push({
        type: "stream_incomplete",
        reason: "truncated_json_line",
        rawLine: line.slice(0, 200),
      });
      continue;
    }

    const type = typeof parsed.type === "string" ? parsed.type : "";
    const part =
      parsed.part && typeof parsed.part === "object"
        ? (parsed.part as Record<string, unknown>)
        : {};

    if (type === "step_start") {
      ensureAgentStart();
      openSteps++;
      events.push({ type: "turn_start" });
      continue;
    }

    if (type === "text") {
      ensureAgentStart();
      const text =
        typeof part.text === "string"
          ? part.text
          : typeof parsed.text === "string"
            ? parsed.text
            : "";
      if (text) {
        events.push({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: text },
        });
      }
      continue;
    }

    if (type === "tool_use") {
      ensureAgentStart();
      const callId =
        typeof part.callID === "string"
          ? part.callID
          : typeof part.id === "string"
            ? part.id
            : typeof parsed.callID === "string"
              ? parsed.callID
              : `oc-call-${++synthCounter}`;
      const rawToolName =
        typeof part.tool === "string"
          ? part.tool
          : typeof parsed.tool === "string"
            ? parsed.tool
            : "unknown";
      const toolName = normalizeOpenCodeToolName(rawToolName);
      const state =
        part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : {};
      const args =
        state.input && typeof state.input === "object"
          ? state.input
          : part.input && typeof part.input === "object"
            ? part.input
            : {};

      if (!openTools.has(callId)) {
        events.push({
          type: "tool_execution_start",
          toolCallId: callId,
          toolName,
          rawToolName,
          args,
        });
      }

      const status = typeof state.status === "string" ? state.status : "";
      const finished =
        status === "completed" ||
        status === "error" ||
        state.output !== undefined ||
        state.error !== undefined;
      if (finished) {
        openTools.delete(callId);
        const isError = status === "error" || Boolean(state.error);
        const outputRaw = isError ? (state.error ?? state.output ?? "") : (state.output ?? "");
        const outputText = typeof outputRaw === "string" ? outputRaw : JSON.stringify(outputRaw);
        const details =
          state.metadata && typeof state.metadata === "object"
            ? (state.metadata as Record<string, unknown>)
            : {};
        events.push({
          type: "tool_execution_end",
          toolCallId: callId,
          toolName,
          rawToolName,
          isError,
          result: {
            content: [{ type: "text", text: outputText }],
            details,
          },
        });
      } else {
        openTools.set(callId, toolName);
      }
      continue;
    }

    if (type === "step_finish") {
      ensureAgentStart();
      if (openSteps > 0) openSteps--;
      const tokens =
        part.tokens && typeof part.tokens === "object"
          ? (part.tokens as Record<string, unknown>)
          : {};
      const cache =
        tokens.cache && typeof tokens.cache === "object"
          ? (tokens.cache as Record<string, unknown>)
          : {};
      const input = asNum(tokens.input);
      const output = asNum(tokens.output) + asNum(tokens.reasoning);
      const cacheRead = asNum(cache.read);
      const cacheWrite = asNum(cache.write);
      const totalTokens =
        typeof tokens.total === "number" && Number.isFinite(tokens.total)
          ? tokens.total
          : input + output + cacheRead + cacheWrite;
      const reason = typeof part.reason === "string" ? part.reason : "stop";
      const stopReason = reason === "error" || reason === "aborted" ? reason : "stop";
      events.push({
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason,
          usage: {
            input,
            output,
            cacheRead,
            cacheWrite,
            totalTokens,
            cost: { total: asNum(part.cost) },
          },
        },
      });
      continue;
    }

    if (type === "error") {
      ensureAgentStart();
      if (openSteps > 0) openSteps--;
      const errDetail = parsed.error ?? parsed.message ?? "opencode error";
      events.push({
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "error",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { total: 0 },
          },
        },
        error: errDetail,
      });
      events.push({
        type: "stream_incomplete",
        reason: "provider_error",
        error: errDetail,
      });
    }
  }

  for (const [toolCallId, toolName] of openTools.entries()) {
    events.push({
      type: "stream_incomplete",
      reason: "unfinished_tool_call",
      toolCallId,
      toolName,
    });
  }
  if (openSteps > 0) {
    events.push({
      type: "stream_incomplete",
      reason: "unfinished_step",
      openSteps,
    });
  }
  if (emittedAgentStart) {
    events.push({ type: "agent_end" });
  }

  return events;
}

function copyDir(src: string, dest: string): void {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyDir(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function readNotebook(cwd: string): string | null {
  const nbPath = path.join(cwd, "notebook.md");
  if (!fs.existsSync(nbPath)) return null;
  try {
    return fs.readFileSync(nbPath, "utf-8");
  } catch {
    return null;
  }
}

function readActivityLog(cwd: string): ActivityEvent[] {
  const file = path.join(cwd, "activity.jsonl");
  if (!fs.existsSync(file)) return [];
  const out: ActivityEvent[] = [];
  try {
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as ActivityEvent);
      } catch {
        // skip
      }
    }
  } catch {
    return out;
  }
  return out;
}

interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function spawnOpenCodeTurn(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<SpawnResult> {
  const bin = process.env.OPENCODE_BIN || "opencode";
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000);
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? -2 : (code ?? -1),
        stdout,
        stderr: stderr + (timedOut ? `\n[opencode-runner] timed out after ${timeoutMs}ms\n` : ""),
      });
    });
  });
}

export async function runOpenCodeScenario(
  scenarioDir: string,
  model: ModelEntry | null,
  opts: { galaxyMcpVersion?: string; skillsDir?: string } = {},
): Promise<ScenarioRun> {
  const scenarioPath = path.join(scenarioDir, "scenario.json");
  const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf-8")) as Scenario;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-eval-opencode-"));
  const tmpCwd = path.join(tmpRoot, "cwd");
  const configPath = model ? path.join(tmpRoot, "opencode.json") : undefined;
  fs.mkdirSync(tmpCwd, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, ".config"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, ".local", "share"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, ".cache"), { recursive: true });

  const fixtureCwd = path.join(scenarioDir, "cwd");
  if (fs.existsSync(fixtureCwd)) {
    copyDir(fixtureCwd, tmpCwd);
  }

  const start = Date.now();
  const runId = makeRunId(new Date(start));
  const galaxyMcpVersion = resolvePinnedGalaxyMcpVersion(opts.galaxyMcpVersion);

  try {
    const env = buildOpenCodeEnv({
      baseEnv: process.env,
      scenarioEnv: scenario.env,
      galaxyEnabled: Boolean(scenario.requiresGalaxy),
      tmpRoot,
      configPath,
    });

    if (scenario.requiresGalaxy) {
      await assertNonAdminGalaxyKey(env.GALAXY_URL ?? "", env.GALAXY_API_KEY ?? "");
    }

    if (model && configPath) {
      const ocConfig = buildOpenCodeConfig(model, {
        galaxyEnabled: Boolean(scenario.requiresGalaxy),
        galaxyMcpVersion,
        skillsDir: opts.skillsDir,
      });
      fs.writeFileSync(configPath, JSON.stringify(ocConfig, null, 2));
    }

    const totalTimeoutMs = scenario.timeoutMs ?? 60000;
    let combinedStdout = "";
    let combinedStderr = "";
    let lastExitCode = 0;
    let sessionId: string | undefined;
    let missingSessionId = false;

    for (let i = 0; i < scenario.inputs.length; i++) {
      if (i > 0 && !sessionId) {
        missingSessionId = true;
        combinedStderr +=
          "\n[opencode-runner] cannot continue multi-turn scenario: turn 0 emitted no sessionID\n";
        lastExitCode = -1;
        break;
      }
      const remaining = Math.max(1000, totalTimeoutMs - (Date.now() - start));
      const input = substituteRunId(scenario.inputs[i], runId);
      const args = buildOpenCodeRunArgs({ model, input, sessionId });

      const res = await spawnOpenCodeTurn(args, tmpCwd, env, remaining);
      combinedStdout += (combinedStdout && !combinedStdout.endsWith("\n") ? "\n" : "") + res.stdout;
      combinedStderr += res.stderr;
      lastExitCode = res.exitCode;
      if (!sessionId) {
        sessionId = extractOpenCodeSessionId(res.stdout) ?? undefined;
      }
      if (res.exitCode !== 0) break;
    }

    const events = normalizeOpenCodeEvents(combinedStdout);
    if (missingSessionId) {
      events.push({ type: "stream_incomplete", reason: "missing_session_id" });
    }

    return {
      scenarioDir,
      scenario,
      harness: "opencode",
      model,
      runId,
      exitCode: lastExitCode,
      events,
      stdout: combinedStdout,
      stderr: combinedStderr,
      notebookContent: readNotebook(tmpCwd),
      activityEvents: readActivityLog(tmpCwd),
      failures: [],
      durationMs: Date.now() - start,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
