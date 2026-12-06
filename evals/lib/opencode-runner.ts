/**
 * OpenCode baseline runner for Orbit's TACC eval matrix.
 *
 * Drives `opencode run --standalone --archived --auto --format json` inside an
 * isolated temp workspace with the exact same TACC model config, context/token
 * limits, and pinned `galaxy-mcp` version as Orbit, then normalizes OpenCode's
 * NDJSON event stream into the Pi-shaped events `evals/lib/assertions.ts` and
 * `evals/lib/usage.ts` grade while keeping raw stdout untouched.
 *
 * Safety: before launching any unsandboxed baseline harness against a live
 * Galaxy server (`scenario.requiresGalaxy`), `assertNonAdminGalaxyKey` checks
 * `GET /api/users/current` and refuses admin keys or failed checks.
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { makeRunId, substituteRunId } from "./runner.js";
import type { ActivityEvent, AnyEvent, ModelEntry, Scenario, ScenarioRun } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const defaultRepoRoot = path.resolve(path.dirname(__filename), "..", "..");

/**
 * Confirm the Galaxy API key belongs to a non-admin account before handing it
 * to an unsandboxed baseline harness (OpenCode or bare Pi). Fails closed on
 * admin keys, non-2xx responses, invalid JSON, or missing `is_admin: false`.
 */
export async function assertNonAdminGalaxyKey(
  galaxyUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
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
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        "x-api-key": trimmedKey,
        Accept: "application/json",
      },
    });
  } catch (err) {
    throw new Error(
      `Galaxy non-admin key check failed (${err instanceof Error ? err.message : String(err)}); refusing to run unsandboxed harness`,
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
}

/**
 * Resolve the exact `@galaxyproject/galaxy-ops` version installed in Orbit so
 * baseline harnesses pin `uvx galaxy-mcp==<version>` to the matching release.
 */
export function resolveOrbitGalaxyOpsVersion(repoRoot: string = defaultRepoRoot): string {
  const installedPkg = path.join(
    repoRoot,
    "node_modules",
    "@galaxyproject",
    "galaxy-ops",
    "package.json",
  );
  if (fs.existsSync(installedPkg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(installedPkg, "utf-8")) as { version?: string };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // fall through to root package.json
    }
  }
  const rootPkg = path.join(repoRoot, "package.json");
  if (fs.existsSync(rootPkg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(rootPkg, "utf-8")) as {
        dependencies?: Record<string, string>;
      };
      const spec = parsed.dependencies?.["@galaxyproject/galaxy-ops"];
      if (typeof spec === "string") {
        const cleaned = spec.replace(/^[~^=<>]+/, "").trim();
        if (cleaned) return cleaned;
      }
    } catch {
      // fall through
    }
  }
  return "0.3.1";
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

function asNum(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Normalize OpenCode `--format json` NDJSON events into the Pi-shaped events
 * consumed by `evals/lib/assertions.ts` and `evals/lib/usage.ts`, while
 * surfacing incomplete streams and unfinished tool calls explicitly.
 */
export function normalizeOpenCodeEvents(ndjson: string): AnyEvent[] {
  const events: AnyEvent[] = [];
  const openTools = new Map<string, string>();
  let openSteps = 0;
  let synthCounter = 0;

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
      openSteps++;
      continue;
    }

    if (type === "text") {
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
      const callId =
        typeof part.callID === "string"
          ? part.callID
          : typeof part.id === "string"
            ? part.id
            : typeof parsed.callID === "string"
              ? parsed.callID
              : `oc-call-${++synthCounter}`;
      const toolName =
        typeof part.tool === "string"
          ? part.tool
          : typeof parsed.tool === "string"
            ? parsed.tool
            : "unknown";
      const state =
        part.state && typeof part.state === "object"
          ? (part.state as Record<string, unknown>)
          : {};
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
        const outputText =
          typeof outputRaw === "string" ? outputRaw : JSON.stringify(outputRaw);
        const details =
          state.metadata && typeof state.metadata === "object"
            ? (state.metadata as Record<string, unknown>)
            : {};
        events.push({
          type: "tool_execution_end",
          toolCallId: callId,
          toolName,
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
      if (openSteps > 0) openSteps--;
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
        error: parsed.error ?? parsed.message ?? "opencode error",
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

  if (scenario.requiresGalaxy) {
    const galaxyUrl = process.env.GALAXY_URL ?? "";
    const apiKey = process.env.GALAXY_API_KEY ?? "";
    await assertNonAdminGalaxyKey(galaxyUrl, apiKey);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-eval-opencode-"));
  const tmpCwd = path.join(tmpRoot, "cwd");
  const configDir = path.join(tmpRoot, ".config");
  const dataDir = path.join(tmpRoot, ".local", "share");
  const cacheDir = path.join(tmpRoot, ".cache");
  fs.mkdirSync(tmpCwd, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const fixtureCwd = path.join(scenarioDir, "cwd");
  if (fs.existsSync(fixtureCwd)) {
    copyDir(fixtureCwd, tmpCwd);
  }

  const start = Date.now();
  const runId = makeRunId(new Date(start));
  const galaxyMcpVersion = opts.galaxyMcpVersion ?? resolveOrbitGalaxyOpsVersion();

  try {
    const configPath = path.join(tmpRoot, "opencode.json");
    if (model) {
      const ocConfig = buildOpenCodeConfig(model, {
        galaxyEnabled: Boolean(scenario.requiresGalaxy),
        galaxyMcpVersion,
        skillsDir: opts.skillsDir,
      });
      fs.writeFileSync(configPath, JSON.stringify(ocConfig, null, 2));
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(scenario.env ?? {}),
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
      XDG_CONFIG_HOME: configDir,
      XDG_DATA_HOME: dataDir,
      XDG_CACHE_HOME: cacheDir,
      ...(model ? { OPENCODE_CONFIG: configPath } : {}),
    };

    const totalTimeoutMs = scenario.timeoutMs ?? 60000;
    let combinedStdout = "";
    let combinedStderr = "";
    let lastExitCode = 0;

    for (let i = 0; i < scenario.inputs.length; i++) {
      const remaining = Math.max(1000, totalTimeoutMs - (Date.now() - start));
      const input = substituteRunId(scenario.inputs[i], runId);
      const args = [
        "run",
        "--standalone",
        "--archived",
        "--auto",
        "--format",
        "json",
      ];
      if (model) {
        args.push("--model", `${model.provider}/${model.model}`);
      }
      if (i > 0) {
        args.push("--continue");
      }
      args.push(input);

      const res = await spawnOpenCodeTurn(args, tmpCwd, env, remaining);
      combinedStdout += (combinedStdout && !combinedStdout.endsWith("\n") ? "\n" : "") + res.stdout;
      combinedStderr += res.stderr;
      lastExitCode = res.exitCode;
      if (res.exitCode !== 0) break;
    }

    return {
      scenarioDir,
      scenario,
      harness: "opencode",
      model,
      runId,
      exitCode: lastExitCode,
      events: normalizeOpenCodeEvents(combinedStdout),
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
