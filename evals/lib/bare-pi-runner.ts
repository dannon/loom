/**
 * Bare-Pi baseline runner for Orbit's TACC eval matrix.
 *
 * Isolates Orbit's harness value from Pi's own agent loop by running the exact
 * same Pi runtime (`@earendil-works/pi-coding-agent`) with `--no-extensions`,
 * `--no-skills`, `--no-context-files`, `--no-session`, and `--mode json` --
 * same model config (`writePiModelsConfig`) and pinned `galaxy-mcp` via Pi's
 * built-in `mcp.json`, but without Orbit's prompt blocks, registry, gates, or
 * compaction ledger.
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath } from "url";
import { writePiModelsConfig } from "./matrix.js";
import { assertNonAdminGalaxyKey, resolveOrbitGalaxyOpsVersion } from "./opencode-runner.js";
import { makeRunId, substituteRunId } from "./runner.js";
import type { ActivityEvent, AnyEvent, ModelEntry, Scenario, ScenarioRun } from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), "..", "..");

function resolvePiBin(): string {
  const local = path.join(repoRoot, "node_modules", ".bin", "pi");
  return fs.existsSync(local) ? local : "pi";
}

/**
 * Build Pi's built-in `mcp.json` pointing at pinned `uvx galaxy-mcp==<version>`
 * using `${VAR}` environment references (never literal API keys on disk).
 */
export function buildBarePiMcpConfig(galaxyMcpVersion: string): Record<string, unknown> {
  return {
    mcpServers: {
      galaxy: {
        command: "uvx",
        args: [`galaxy-mcp==${galaxyMcpVersion}`],
        exposure: "direct",
        env: {
          GALAXY_URL: "${GALAXY_URL}",
          GALAXY_API_KEY: "${GALAXY_API_KEY}",
        },
      },
    },
  };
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

function parseJsonLines(stdout: string): AnyEvent[] {
  const events: AnyEvent[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      events.push({
        type: "stream_incomplete",
        reason: "truncated_json_line",
        rawLine: trimmed.slice(0, 200),
      });
    }
  }
  return events;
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

export async function runBarePiScenario(
  scenarioDir: string,
  model: ModelEntry | null,
  opts: { galaxyMcpVersion?: string } = {},
): Promise<ScenarioRun> {
  const scenarioPath = path.join(scenarioDir, "scenario.json");
  const scenario = JSON.parse(fs.readFileSync(scenarioPath, "utf-8")) as Scenario;

  if (scenario.requiresGalaxy) {
    const galaxyUrl = process.env.GALAXY_URL ?? "";
    const apiKey = process.env.GALAXY_API_KEY ?? "";
    await assertNonAdminGalaxyKey(galaxyUrl, apiKey);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-eval-bare-pi-"));
  const tmpCwd = path.join(tmpRoot, "cwd");
  const tmpAgentDir = path.join(tmpRoot, ".pi", "agent");
  fs.mkdirSync(tmpCwd, { recursive: true });
  fs.mkdirSync(tmpAgentDir, { recursive: true });

  const fixtureCwd = path.join(scenarioDir, "cwd");
  if (fs.existsSync(fixtureCwd)) {
    copyDir(fixtureCwd, tmpCwd);
  }

  const start = Date.now();
  const runId = makeRunId(new Date(start));
  const galaxyMcpVersion = opts.galaxyMcpVersion ?? resolveOrbitGalaxyOpsVersion();

  try {
    if (model) {
      writePiModelsConfig(model, tmpAgentDir);
    }
    if (scenario.requiresGalaxy) {
      const mcpConfig = buildBarePiMcpConfig(galaxyMcpVersion);
      fs.writeFileSync(path.join(tmpAgentDir, "mcp.json"), JSON.stringify(mcpConfig, null, 2));
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(scenario.env ?? {}),
      PI_CODING_AGENT_DIR: tmpAgentDir,
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      HOME: tmpRoot,
      USERPROFILE: tmpRoot,
    };

    const args = [
      "--mode",
      "json",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-session",
    ];
    if (!scenario.requiresGalaxy) {
      args.push("--no-mcp");
    }
    if (model) {
      args.push("--provider", model.provider, "--model", model.model);
    }
    for (const input of scenario.inputs) {
      args.push(substituteRunId(input, runId));
    }

    const timeoutMs = scenario.timeoutMs ?? 60000;
    const piBin = resolvePiBin();
    const res = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(piBin, args, {
          cwd: tmpCwd,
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
            stderr: stderr + (timedOut ? `\n[bare-pi-runner] timed out after ${timeoutMs}ms\n` : ""),
          });
        });
      },
    );

    return {
      scenarioDir,
      scenario,
      harness: "bare-pi",
      model,
      runId,
      exitCode: res.exitCode,
      events: parseJsonLines(res.stdout),
      stdout: res.stdout,
      stderr: res.stderr,
      notebookContent: readNotebook(tmpCwd),
      activityEvents: readActivityLog(tmpCwd),
      failures: [],
      durationMs: Date.now() - start,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
