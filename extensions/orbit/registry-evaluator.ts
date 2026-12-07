/**
 * The evaluation writer: asks Galaxy about every registry attempt that has a
 * submission, evaluates it (`registry-evaluation.ts`), and writes the result
 * through the store, with one `registry.evaluated` row per evaluation that
 * changed something.
 *
 * It runs from the capture queue (`galaxy-reconcile.ts` `followThrough`), so on
 * session start, on every poller tick (which is where
 * terminal transitions and enrichment completions land), every Nth tick's
 * reconcile, `/reconcile`, and after a Page pull or resume. A tick only
 * re-asks about attempts whose evaluation isn't settled yet; everything else
 * re-asks about all of them, which is how an imported attempt comes back
 * through re-verification rather than inheriting what it claimed.
 *
 * Facts come from Galaxy only. The one thing Galaxy won't say -- a job's tool
 * version, which its job details drop -- is taken from the capture record's
 * submission-time seed when one exists, since that was Galaxy's own answer at
 * submission and lives under the `.loom/` floor; failing that, from a toolshed
 * id's version segment; failing that, it is unknown and conformity can't be
 * shown.
 */

import * as path from "path";
import { appendActivityEvent } from "./activity";
import {
  GalaxyApiError,
  INVOCATION_SCHEDULED_OK,
  INVOCATION_SCHEDULING_DONE,
  galaxyGetDataset,
  galaxyGetInvocation,
  galaxyGetJobDetails,
  getGalaxyConfig,
  isGalaxyFetchOverridden,
  type GalaxyJobDetailsResponse,
  type InvocationDetail,
} from "./galaxy-api";
import { parseDatasetRefs, versionFromToolId, walkInvocationJobs } from "./galaxy-enrich";
import {
  isTerminalJobState,
  locateJobBlock,
  upsertJobBlock,
  type JobYaml,
} from "./galaxy-job-block";
import type { HarnessBlockFields } from "./harness-block-fields";
import {
  NotebookChangedError,
  locateInvocationBlock,
  readNotebook,
  statNotebook,
  upsertInvocationBlock,
  withNotebookLock,
  writeNotebook,
  type InvocationYaml,
} from "./notebook-writer";
import { getNotebookPath } from "./state";
import { attemptOwns, listAttemptRecords, type AttemptRecord } from "./galaxy-provenance";
import {
  canonicalJson,
  computeHandoffEligible,
  normalizeServerUrl,
  sha256Hex,
  type Attempt,
  type AttemptId,
  type Registry,
} from "./registry";
import {
  evaluateAttempt,
  type RunDataset,
  type RunFacts,
  type RunJob,
} from "./registry-evaluation";
import { getSessionRegistry, sessionView, type SessionRegistry } from "./registry-runtime";

export type EvaluationTrigger =
  "session_start" | "tick" | "enrich" | "command" | "page_pull" | "page_resume";

export interface EvaluatorDeps {
  getJob: (jobId: string) => Promise<GalaxyJobDetailsResponse>;
  getInvocation: (invocationId: string) => Promise<InvocationDetail>;
  getDataset: (datasetId: string) => Promise<Record<string, unknown>>;
  /** Capture's records, for submission-time version seeds. */
  records: (analysisDir: string) => Promise<AttemptRecord[]>;
  now: () => number;
  registry: () => SessionRegistry | null;
  /** Whether there is a Galaxy to ask: credentials, or the Tier-1 fixture. */
  connected: () => boolean;
}

const defaultDeps: EvaluatorDeps = {
  getJob: (jobId) => galaxyGetJobDetails(jobId, undefined, { full: true }),
  getInvocation: (id) => galaxyGetInvocation(id),
  getDataset: (id) => galaxyGetDataset(id),
  records: (dir) => listAttemptRecords(dir),
  now: () => Date.now(),
  registry: getSessionRegistry,
  connected: () => !!getGalaxyConfig() || isGalaxyFetchOverridden(),
};

/** Galaxy calls per pass are bounded by this many attempts. */
const MAX_ATTEMPTS_PER_PASS = 25;
const FAILED_JOB_STATES = new Set(["error", "failed", "deleted"]);

function isNotFound(err: unknown): boolean {
  return err instanceof GalaxyApiError && (err.status === 404 || err.status === 400);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function recordMatchesServer(record: AttemptRecord, serverUrl?: string): boolean {
  if (!serverUrl) return true;
  if (!record.galaxy_server_url) return false;
  return normalizeServerUrl(record.galaxy_server_url) === normalizeServerUrl(serverUrl);
}

/** The submission-time version capture recorded for a job, when it was Galaxy's word. */
function seededVersion(
  records: readonly AttemptRecord[],
  jobId: string,
  opts?: { attemptId?: string; serverUrl?: string },
): string | undefined {
  const candidates = records.filter(
    (r) =>
      r.origin !== "notebook" &&
      !r.fixture &&
      recordMatchesServer(r, opts?.serverUrl) &&
      (attemptOwns(r, "job", jobId) || Boolean(r.ids.invocation_id && r.jobs[jobId])),
  );
  // Prefer the exact matching attempt record when available.
  const ordered = opts?.attemptId
    ? [
        ...candidates.filter((r) => r.attempt_id === opts.attemptId),
        ...candidates.filter((r) => r.attempt_id !== opts.attemptId),
      ]
    : candidates;
  for (const r of ordered) {
    const v = r.seeds?.[jobId]?.tool_version;
    if (v) return v;
  }
  return undefined;
}

async function datasetsFor(
  deps: EvaluatorDeps,
  ids: readonly string[],
): Promise<Map<string, Record<string, unknown> | null>> {
  const out = new Map<string, Record<string, unknown> | null>();
  for (const id of ids) {
    if (out.has(id)) continue;
    try {
      out.set(id, await deps.getDataset(id));
    } catch (err) {
      if (!isNotFound(err)) throw err;
      out.set(id, null);
    }
  }
  return out;
}

async function jobFacts(
  deps: EvaluatorDeps,
  jobId: string,
  records: readonly AttemptRecord[],
  stepVersion?: string,
  scope?: { attemptId?: string; serverUrl?: string },
): Promise<RunJob & { history_id?: string }> {
  let details: GalaxyJobDetailsResponse;
  try {
    details = await deps.getJob(jobId);
  } catch (err) {
    if (isNotFound(err)) return { job_id: jobId, unavailable: (err as Error).message };
    throw err;
  }
  if (!details || details.id !== jobId) {
    return { job_id: jobId, unavailable: `Galaxy answered for a different job than ${jobId}` };
  }
  const inputs = parseDatasetRefs(details.inputs);
  const outputs = parseDatasetRefs(details.outputs);
  const hdas = (outputs ?? []).filter((r) => (r.src ?? "hda") === "hda").map((r) => r.id);
  const datasets = await datasetsFor(deps, hdas);
  const toolId = str(details.tool_id);
  const toolVersion =
    seededVersion(records, jobId, scope) ??
    stepVersion ??
    (toolId ? versionFromToolId(toolId) : undefined);
  const params =
    details.params && typeof details.params === "object" && !Array.isArray(details.params)
      ? (details.params as Record<string, unknown>)
      : undefined;
  return {
    job_id: jobId,
    ...(str(details.history_id) ? { history_id: str(details.history_id) } : {}),
    ...(toolId ? { tool_id: toolId } : {}),
    ...(toolVersion ? { tool_version: toolVersion } : {}),
    ...(str(details.state) ? { state: str(details.state) } : {}),
    ...(params ? { params } : {}),
    ...(inputs ? { inputs: inputs.map((r) => ({ name: r.name, id: r.id, src: r.src })) } : {}),
    ...(outputs
      ? {
          outputs: outputs.map((r): RunDataset => {
            const d = datasets.get(r.id);
            return {
              name: r.name,
              id: r.id,
              ...(r.src ? { src: r.src } : {}),
              ...(d ? { ext: str(d.extension) ?? str(d.file_ext) } : {}),
              ...(d ? { state: str(d.state) } : {}),
            };
          }),
        }
      : {}),
  };
}

function jobRunState(job: RunJob): RunFacts["state"] {
  if (job.unavailable) return "unknown";
  if (job.state === "ok") return "success";
  if (FAILED_JOB_STATES.has(job.state ?? "")) return "failed";
  return isTerminalJobState(job.state) ? "unknown" : "running";
}

/**
 * Ask Galaxy about one submission. Null when Galaxy couldn't be asked (no
 * credentials, a 500, a dead network): nothing is written, and the next pass
 * asks again.
 */
export async function gatherRunFacts(
  deps: EvaluatorDeps,
  submission: NonNullable<Attempt["submission"]>,
  analysisDir: string,
  scope?: { attemptId?: string; serverUrl?: string },
): Promise<RunFacts | null> {
  const source = isGalaxyFetchOverridden() ? "fixture" : "galaxy";
  const records = await deps.records(analysisDir).catch(() => [] as AttemptRecord[]);
  try {
    if (submission.invocation_id) {
      const id = submission.invocation_id;
      let inv: InvocationDetail;
      try {
        inv = await deps.getInvocation(id);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        return {
          kind: "invocation",
          run_id: id,
          verified: false,
          state: "unknown",
          jobs: [],
          source,
        };
      }
      if (!inv || inv.id !== id) {
        return {
          kind: "invocation",
          run_id: id,
          verified: false,
          state: "unknown",
          jobs: [],
          source,
        };
      }
      const steps = await walkInvocationJobs(inv, deps.getInvocation);
      const jobs: RunJob[] = [];
      for (const s of steps) {
        const { history_id: _h, ...job } = await jobFacts(
          deps,
          s.jobId,
          records,
          s.toolVersion,
          scope,
        );
        jobs.push(job);
      }
      const done = INVOCATION_SCHEDULING_DONE.has(inv.state);
      const states = jobs.map(jobRunState);
      let state: RunFacts["state"];
      if (!done || states.includes("running")) state = "running";
      else if (inv.state === "failed" || inv.state === "cancelled" || states.includes("failed"))
        state = "failed";
      else if (
        INVOCATION_SCHEDULED_OK.has(inv.state) &&
        jobs.length > 0 &&
        states.every((s) => s === "success")
      )
        state = "success";
      else state = "unknown";
      const inputs: Record<string, { id: string; src?: string }> = {};
      for (const [k, v] of Object.entries((inv.inputs ?? {}) as Record<string, unknown>)) {
        const r = v as Record<string, unknown> | null;
        if (r && typeof r.id === "string")
          inputs[k] = { id: r.id, ...(str(r.src) ? { src: str(r.src) } : {}) };
      }
      return {
        kind: "invocation",
        run_id: id,
        verified: true,
        state,
        ...(str(inv.history_id) ? { history_id: str(inv.history_id) } : {}),
        jobs,
        workflow_inputs: inputs,
        source,
      };
    }
    const id = submission.job_id ?? submission.job_ids?.[0];
    if (!id) return null;
    // Prefer the authoritative plural job_ids persisted atomically on the
    // registry submission; fall back to server- and attempt-scoped provenance
    // only for older attempts recorded before submission.job_ids existed.
    let jobIds: string[];
    if (submission.job_ids && submission.job_ids.length > 0) {
      jobIds = [...submission.job_ids];
    } else {
      const serverRecords = records.filter(
        (r) =>
          r.origin !== "notebook" &&
          !r.fixture &&
          recordMatchesServer(r, scope?.serverUrl) &&
          attemptOwns(r, "job", id) &&
          Array.isArray(r.ids.job_ids) &&
          r.ids.job_ids.length > 1,
      );
      const ownedRecord =
        (scope?.attemptId
          ? serverRecords.find((r) => r.attempt_id === scope.attemptId)
          : undefined) ?? serverRecords[0];
      jobIds = ownedRecord?.ids.job_ids ?? [id];
    }
    const jobs: RunJob[] = [];
    const histories = new Set<string>();
    for (const jid of jobIds) {
      const { history_id: h, ...job } = await jobFacts(deps, jid, records, undefined, scope);
      if (h) histories.add(h);
      jobs.push(job);
    }
    if (jobs.every((j) => j.unavailable)) {
      return { kind: "job", run_id: id, verified: false, state: "unknown", jobs: [], source };
    }
    const states = jobs.map(jobRunState);
    let state: RunFacts["state"];
    if (states.includes("running")) state = "running";
    else if (states.includes("failed")) state = "failed";
    else if (states.includes("unknown")) state = "unknown";
    else if (states.every((s) => s === "success")) state = "success";
    else state = "unknown";
    const history = histories.size === 1 ? [...histories][0] : undefined;
    return {
      kind: "job",
      run_id: id,
      verified: jobs.every((j) => !j.unavailable),
      state,
      ...(history ? { history_id: history } : {}),
      jobs,
      source,
    };
  } catch {
    return null;
  }
}

/** Whether a tick should ask about this attempt again. */
function unsettled(a: Attempt): boolean {
  const ev = a.evaluation;
  return !ev || ev.authority !== "established" || ev.execution === "unknown";
}

function sameOutcome(a: Attempt, next: ReturnType<typeof evaluateAttempt>): boolean {
  if (!a.evaluation || !a.provenance || !a.submission) return false;
  const { evaluated_at: _a, ...was } = a.evaluation;
  const { evaluated_at: _b, ...now } = next.evaluation;
  return (
    canonicalJson(was) === canonicalJson(now) &&
    canonicalJson(a.provenance) === canonicalJson(next.provenance) &&
    canonicalJson(a.submission.check) === canonicalJson(next.check) &&
    a.submission.server_verified === next.server_verified
  );
}

export interface EvaluationPass {
  evaluated: AttemptId[];
  unchanged: AttemptId[];
  unreachable: AttemptId[];
  skipped?: string;
}

let running: Promise<EvaluationPass> | null = null;

/**
 * Evaluate this session's registry attempts that have a submission. One pass
 * at a time; a second caller gets the pass already running.
 */
export function evaluateRegistryAttempts(
  trigger: EvaluationTrigger,
  deps: Partial<EvaluatorDeps> = {},
): Promise<EvaluationPass> {
  if (running) return running;
  running = runPass(trigger, { ...defaultDeps, ...deps }).finally(() => {
    running = null;
  });
  return running;
}

async function runPass(trigger: EvaluationTrigger, deps: EvaluatorDeps): Promise<EvaluationPass> {
  const out: EvaluationPass = { evaluated: [], unchanged: [], unreachable: [] };
  const session = deps.registry();
  if (!session) return { ...out, skipped: "no registry in this session" };
  if (session.store.mode !== "writer") return { ...out, skipped: "registry is read-only" };
  if (!deps.connected()) return { ...out, skipped: "no Galaxy credentials" };
  const view: Registry = sessionView(session);
  const everything = trigger !== "tick" && trigger !== "enrich";
  const due = Object.values(view.attempts)
    .filter((a) => a.submission && (a.submission.invocation_id || a.submission.job_id))
    .filter((a) => everything || unsettled(a))
    .slice(0, MAX_ATTEMPTS_PER_PASS);

  for (const attempt of due) {
    const facts = await gatherRunFacts(deps, attempt.submission!, session.analysisDir, {
      attemptId: attempt.attempt_id,
      serverUrl: attempt.server_url,
    });
    if (!facts) {
      out.unreachable.push(attempt.attempt_id);
      continue;
    }
    // Content-addressed, so the same answer from Galaxy is the same file.
    const factsRef = path.posix.join(
      ".loom",
      "state",
      "templates",
      `${sha256Hex(canonicalJson(facts))}.json`,
    );
    const now = new Date(deps.now()).toISOString();
    const spec = attempt.approval?.spec_snapshot;
    const templateFrozen =
      !!spec && session.store.getTemplate(spec.template_ref.digest) !== undefined;
    const result = evaluateAttempt(attempt, facts, view.exceptions, {
      now,
      factsRef,
      templateFrozen,
    });
    if (sameOutcome(attempt, result)) {
      out.unchanged.push(attempt.attempt_id);
      continue;
    }
    try {
      session.store.putTemplate(facts);
    } catch (err) {
      out.unreachable.push(attempt.attempt_id);
      console.error("[registry] facts not stored:", err);
      continue;
    }
    let written: Registry;
    try {
      written = session.store.update((draft) => {
        const a = draft.attempts[attempt.attempt_id];
        if (!a?.submission) return;
        a.evaluation = result.evaluation;
        a.provenance = result.provenance;
        a.submission.check = result.check;
        a.submission.server_verified = result.server_verified;
      });
    } catch (err) {
      out.unreachable.push(attempt.attempt_id);
      console.error("[registry] evaluation not written:", err);
      continue;
    }
    const after = written.attempts[attempt.attempt_id];
    // The flag as this session reads it: a revocation held in memory counts.
    const held = sessionView(session).attempts[attempt.attempt_id] ?? after;
    out.evaluated.push(attempt.attempt_id);
    appendActivityEvent(session.analysisDir, {
      timestamp: now,
      kind: "registry.evaluated",
      source: "harness",
      payload: {
        attempt_id: attempt.attempt_id,
        step_anchor: attempt.binding.step_anchor,
        trigger,
        run: { kind: facts.kind, id: facts.run_id },
        execution: result.evaluation.execution,
        conformity: result.evaluation.conformity,
        check: result.check.outcome,
        predicate_result: result.evaluation.predicate_result,
        integrity: result.evaluation.integrity,
        authority: result.evaluation.authority,
        handoff_eligible: held
          ? computeHandoffEligible(held, sessionView(session).exceptions)
          : false,
        ...(result.check.diff ? { diff: result.check.diff } : {}),
        ...(facts.source === "fixture" ? { fixture: true } : {}),
      },
    });
  }
  try {
    await renderRegistryProjection(session);
  } catch (err) {
    console.error("[registry] projection not rendered:", err);
  }
  return out;
}

/** The block fields an attempt's evaluation renders as. */
export function projectionFields(a: Attempt, registry: Registry): HarnessBlockFields | null {
  if (!a.evaluation || !a.submission) return null;
  return {
    evaluation: {
      execution: a.evaluation.execution,
      conformity: a.evaluation.conformity,
      check: a.submission.check.outcome,
      predicate: a.evaluation.predicate_result,
      integrity: a.evaluation.integrity,
      authority: a.evaluation.authority,
    },
    handoffEligible: computeHandoffEligible(a, registry.exceptions),
    registryRevision: registry.revision,
  };
}

/**
 * Registry first, then render: write each evaluated attempt's verdict onto the
 * block for its run. Representation only -- nothing reads these fields back
 * for a decision -- so a block someone edited is simply rendered again, with a
 * `state.repaired` row.
 */
export async function renderRegistryProjection(
  session: SessionRegistry,
  nbPath: string | null = getNotebookPath(),
): Promise<number> {
  if (!nbPath) return 0;
  const view = sessionView(session);
  const targets = Object.values(view.attempts).filter(
    (a) => a.evaluation && (a.submission?.invocation_id || a.submission?.job_id),
  );
  if (targets.length === 0) return 0;
  return withNotebookLock(nbPath, async () => {
    for (let round = 0; ; round++) {
      const stamp = await statNotebook(nbPath);
      let content: string;
      try {
        content = await readNotebook(nbPath);
      } catch {
        return 0;
      }
      let next = content;
      const repaired: string[] = [];
      for (const a of targets) {
        const fields = projectionFields(a, view);
        if (!fields) continue;
        const sub = a.submission!;
        const located = sub.invocation_id
          ? locateInvocationBlock(next, sub.invocation_id)
          : locateJobBlock(next, sub.job_id!);
        const current = located.record;
        if (!current) continue;
        const rendered = sub.invocation_id
          ? upsertInvocationBlock(next, current as InvocationYaml, fields)
          : upsertJobBlock(next, current as JobYaml, fields);
        if (rendered === next) continue;
        // A block that already carried a verdict and now gets a different one
        // was either edited or rendered from an older revision.
        if (current.evaluation && current.registryRevision === view.revision) {
          repaired.push(a.attempt_id);
        }
        next = rendered;
      }
      if (next === content) return 0;
      try {
        await writeNotebook(nbPath, next, stamp ?? undefined);
      } catch (err) {
        if (!(err instanceof NotebookChangedError) || round >= 2) throw err;
        continue;
      }
      for (const id of repaired) {
        appendActivityEvent(session.analysisDir, {
          timestamp: new Date().toISOString(),
          kind: "state.repaired",
          source: "harness",
          payload: { attempt_id: id, registry_revision: view.revision },
        });
      }
      return 1;
    }
  });
}

/** Test reset. */
export function resetRegistryEvaluator(): void {
  running = null;
}
