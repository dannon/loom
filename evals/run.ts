/**
 * Eval runner entry point. Discovers scenarios under evals/scenarios/,
 * crosses Tier 2 scenarios with the model matrix in evals/models.json,
 * runs each (scenario × model) cell, evaluates assertions, prints a report,
 * and exits non-zero on any failure.
 *
 * Tier 1 scenarios that don't traverse the matrix run once with model=null.
 *
 * Usage:
 *   npm run evals                       -- run all scenarios × all available models
 *   npm run evals -- <scenario>         -- filter to a single scenario directory
 *   npm run evals -- --model <id>       -- filter to a single model id
 *   npm run evals -- --harness opencode -- run against OpenCode baseline (orbit|opencode|bare-pi)
 *   npm run evals -- <scenario> --model <id>
 *   npm run evals -- galaxy-tools --galaxy-cleanup -- purge this run's loom-eval-* histories
 *
 * A scenario filter that isn't an exact directory name matches as a prefix.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { evaluate } from "./lib/assertions.js";
import { loadDotEnv } from "./lib/env.js";
import { loadMatrix } from "./lib/matrix.js";
import { aggregateCells } from "./lib/aggregate.js";
import { renderLeaderboard, report } from "./lib/report.js";
import { writeResultsJsonl } from "./lib/persist.js";
import { renderUsageTable } from "./lib/usage.js";
import { runScenario } from "./lib/runner.js";
import { assertNonAdminGalaxyKey, runOpenCodeScenario } from "./lib/opencode-runner.js";
import { runBarePiScenario } from "./lib/bare-pi-runner.js";
import { filterScenarioDirs } from "./lib/select.js";
import { EVAL_HISTORY_PREFIX, purgeEvalHistories } from "./lib/galaxy-teardown.js";
import type { EvalHarness, ModelEntry, Scenario, ScenarioRun } from "./lib/types.js";

const __filename = fileURLToPath(import.meta.url);
const evalsDir = path.dirname(__filename);
const scenariosDir = path.join(evalsDir, "scenarios");

const VALID_HARNESSES = new Set<EvalHarness>(["orbit", "opencode", "bare-pi"]);

export class CliArgError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "CliArgError";
  }
}

export interface CliArgs {
  scenarioFilter?: string;
  modelFilter?: string[];
  galaxyCleanup?: boolean;
  harness: EvalHarness;
}

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { harness: "orbit" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model") {
      const next = argv[++i];
      if (!next) {
        throw new CliArgError("--model requires an id (or comma-separated ids)");
      }
      out.modelFilter = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (a === "--harness") {
      const next = argv[++i];
      if (!next || !VALID_HARNESSES.has(next as EvalHarness)) {
        throw new CliArgError(
          `--harness must be one of orbit, opencode, bare-pi (got ${next ? `'${next}'` : "nothing"})`,
        );
      }
      out.harness = next as EvalHarness;
    } else if (a === "--galaxy-cleanup") {
      out.galaxyCleanup = true;
    } else if (!a.startsWith("--") && !out.scenarioFilter) {
      out.scenarioFilter = a;
    } else {
      throw new CliArgError(`unknown argument: ${a}`);
    }
  }
  return out;
}

/**
 * Return a human-readable skip reason when a scenario should not run on the
 * selected harness, or null when it should run.
 */
export function shouldSkipScenarioForHarness(
  scenario: Scenario,
  harness: EvalHarness,
): string | null {
  if (harness === "orbit") return null;
  if (scenario.orbitOnly) {
    return `orbitOnly scenario skipped on harness '${harness}'`;
  }
  if (!scenario.requiresModel) {
    return `Tier 1 Orbit-internal scenario skipped on harness '${harness}'`;
  }
  if (scenario.assertions.activity) {
    return `Orbit-specific activity.jsonl assertion skipped on harness '${harness}'`;
  }
  if (scenario.assertions.notebook) {
    return `Orbit-specific notebook.md assertion skipped on harness '${harness}'`;
  }
  if (scenario.config) {
    return `Orbit-specific ~/.loom/config.json scenario skipped on harness '${harness}'`;
  }
  return null;
}

function executeScenario(
  harness: EvalHarness,
  dir: string,
  model: ModelEntry | null,
): Promise<ScenarioRun> {
  if (harness === "opencode") return runOpenCodeScenario(dir, model);
  if (harness === "bare-pi") return runBarePiScenario(dir, model);
  return runScenario(dir, model);
}

async function main() {
  loadDotEnv();

  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliArgError) {
      console.error(err.message);
      process.exit(err.exitCode);
    }
    throw err;
  }

  const scenarioDirs = discoverScenarios(args.scenarioFilter);
  if (scenarioDirs.length === 0) {
    console.error(
      args.scenarioFilter ? `no scenario matches '${args.scenarioFilter}'` : "no scenarios found",
    );
    process.exit(2);
  }

  const matrix = loadMatrix(args.modelFilter);

  // Guard 1: --model filter matched nothing in models.json at all.
  if (args.modelFilter && matrix.available.length === 0 && matrix.skipped.length === 0) {
    console.error(
      `error: --model filter matched no models in models.json: ${args.modelFilter.join(", ")}`,
    );
    process.exit(2);
  }

  for (const { model, missing } of matrix.skipped) {
    console.warn(`[skip] ${model.id} -- missing env: ${missing.join(", ")}`);
  }

  const runs: ScenarioRun[] = [];
  let hasRequiresModel = false;
  let modelCellsRun = 0;
  const verifiedGalaxyCreds = new Set<string>();

  for (const dir of scenarioDirs) {
    const scenario = readScenario(dir);
    const skipReason = shouldSkipScenarioForHarness(scenario, args.harness);
    if (skipReason) {
      console.warn(`[skip] ${scenario.name} -- ${skipReason}`);
      continue;
    }
    const effectiveGalaxyUrl = scenario.env?.GALAXY_URL ?? process.env.GALAXY_URL ?? "";
    const effectiveGalaxyKey = scenario.env?.GALAXY_API_KEY ?? process.env.GALAXY_API_KEY ?? "";
    if (scenario.requiresGalaxy && !(effectiveGalaxyUrl && effectiveGalaxyKey)) {
      console.warn(`[skip] ${scenario.name} -- requiresGalaxy but GALAXY_URL/GALAXY_API_KEY unset`);
      continue;
    }
    if (scenario.requiresGalaxy && args.harness !== "orbit") {
      const credKey = `${effectiveGalaxyUrl}\0${effectiveGalaxyKey}`;
      if (!verifiedGalaxyCreds.has(credKey)) {
        await assertNonAdminGalaxyKey(effectiveGalaxyUrl, effectiveGalaxyKey);
        verifiedGalaxyCreds.add(credKey);
      }
    }

    const cells: (ModelEntry | null)[] = scenario.requiresModel ? [...matrix.available] : [null];
    if (scenario.requiresModel) {
      hasRequiresModel = true;
    }
    for (const model of cells) {
      if (model !== null) modelCellsRun++;
      const runCount = scenario.requiresModel ? (scenario.runs ?? 3) : (scenario.runs ?? 1);
      for (let i = 0; i < runCount; i++) {
        const run = await executeScenario(args.harness, dir, model);
        run.harness = args.harness;
        run.runIndex = i;
        run.failures = evaluate(run);
        runs.push(run);
      }
    }
    if (scenario.requiresModel && matrix.available.length === 0) {
      console.warn(`[skip] ${scenario.name} -- requiresModel but no available models in matrix`);
    }
  }

  // Guard 2: had requiresModel scenarios but no model actually ran (no creds).
  if (hasRequiresModel && modelCellsRun === 0) {
    console.error("error: no models available; graded 0 model evals -- check credentials");
    process.exit(1);
  }

  if (args.galaxyCleanup) {
    await cleanupGalaxy(runs.filter((r) => r.scenario.requiresGalaxy).map((r) => r.runId ?? ""));
  }

  report(runs);

  const cells = aggregateCells(runs);
  if (cells.some((c) => c.modelId !== "(none)")) {
    console.log("");
    console.log(renderLeaderboard(cells));
  }

  const usageTable = renderUsageTable(runs);
  if (usageTable) {
    console.log("");
    console.log(usageTable);
  }

  const resultsDir = path.join(evalsDir, "results");
  const written = writeResultsJsonl(runs, resultsDir);
  if (written) console.log(`\nresults: ${path.relative(process.cwd(), written)}`);

  const anyDimFailed = cells.some((c) => Object.values(c.dimensions).some((d) => d && !d.verdict));
  process.exit(anyDimFailed ? 1 : 0);
}

async function cleanupGalaxy(runIds: string[]): Promise<void> {
  const galaxyUrl = process.env.GALAXY_URL;
  const apiKey = process.env.GALAXY_API_KEY;
  if (!galaxyUrl || !apiKey || runIds.length === 0) return;
  try {
    const { purged, failed } = await purgeEvalHistories({ galaxyUrl, apiKey, runIds });
    console.log(
      `[galaxy-cleanup] purged ${purged.length} '${EVAL_HISTORY_PREFIX}*' histories from this run's ${runIds.length} Galaxy run(s)`,
    );
    for (const h of purged) console.log(`  purged ${h.id} ${h.name}`);
    for (const h of failed) console.warn(`  FAILED ${h.id} ${h.name}: ${h.error}`);
  } catch (err) {
    // Cleanup trouble shouldn't hide the eval results; say so and move on.
    console.warn(`[galaxy-cleanup] failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readScenario(dir: string): Scenario {
  return JSON.parse(fs.readFileSync(path.join(dir, "scenario.json"), "utf-8")) as Scenario;
}

function discoverScenarios(filter: string | undefined): string[] {
  const all = fs
    .readdirSync(scenariosDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(scenariosDir, e.name))
    .filter((dir) => fs.existsSync(path.join(dir, "scenario.json")));
  return filterScenarioDirs(all, filter);
}

const isEntryPoint =
  typeof process.argv[1] === "string" && path.resolve(process.argv[1]) === __filename;

if (isEntryPoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
