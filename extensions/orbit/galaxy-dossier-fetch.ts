/**
 * Bounded Galaxy batch collector for Wake-Up Dossiers.
 *
 * Runs under a single batch AbortController (8 s default), bounded concurrency
 * (4), and explicit batch-wide caps (6 failed jobs, 20 outputs, 4 QC fetches
 * prioritizing MultiQC over FastQC). Propagates HTTP 401/403 in `authError`
 * rather than swallowing them into anonymous omissions.
 *
 * Zero Node builtins and zero Node-only globals -- bundles cleanly for
 * browser workers as well as Node/Electron.
 */

import type { GalaxyFollowUp } from "./auto-resume";
import {
  GalaxyApiError,
  galaxyGet,
  galaxyGetDataset,
  galaxyGetDatasetHead,
  galaxyGetInvocation,
  galaxyGetJobDetails,
  getGalaxyConfig,
  type GalaxyJobDetailsResponse,
  type InvocationDetail,
} from "./galaxy-api";
import {
  buildWakeUpDossierBatch,
  coalesceOmissions,
  groupFailedJobs,
  type CoalescedOmission,
  type FailureJobEvidence,
  type OutputInventoryItem,
  type RunDossier,
  type WakeUpDossierBatch,
} from "./galaxy-dossier";
import {
  matchQcCandidate,
  parseFastqcData,
  parseMultiqcStats,
  type QcParseResult,
} from "./galaxy-qc-parsers";

export const DOSSIER_BATCH_TIMEOUT_MS = 8_000;
export const DOSSIER_MAX_CONCURRENCY = 4;
export const DOSSIER_MAX_FAILED_JOBS_BATCH = 6;
export const DOSSIER_MAX_OUTPUTS_BATCH = 20;
export const DOSSIER_MAX_QC_FETCHES_BATCH = 4;

const MAX_FAILED_JOB_INPUT_LOOKUPS = 8;

export interface AssembleBatchResult {
  batch: WakeUpDossierBatch;
  authError?: { status: number; message: string };
}

interface RawOmission {
  scope: CoalescedOmission["scope"];
  reason: string;
  id?: string;
  count?: number;
}

interface OutputRef {
  runIdx: number;
  src: "hda" | "hdca";
  id: string;
  slotName?: string;
  stepSlotName?: string;
  toolId?: string;
}

const HTML_OR_ARCHIVE_SLOT_RE = /(?:^|[_\W])(?:html|webpage)(?:$|[_\W])|\.html?$|\.zip$/i;
const TERMINAL_HDCA_ERROR_STATES: ReadonlySet<string> = new Set([
  "error",
  "failed_metadata",
  "discarded",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractInvocationJobStates(
  invRaw: Record<string, unknown>,
): Record<string, unknown> | null {
  if (isPlainObject(invRaw.job_states)) return invRaw.job_states;
  if (isPlainObject(invRaw.jobs_summary) && isPlainObject(invRaw.jobs_summary.states)) {
    return invRaw.jobs_summary.states;
  }
  return null;
}

function preClassifyOutputQcPriority(entry: {
  src: "hda" | "hdca";
  id: string;
  slotName?: string;
  stepSlotName?: string;
  toolId?: string;
}): number {
  if (entry.src !== "hda") return 99;
  const candidateNames = [entry.stepSlotName, entry.slotName].filter(
    (n): n is string => typeof n === "string" && n.length > 0,
  );
  // If either the workflow label or underlying step output slot indicates HTML/webpage/zip,
  // never promote it into prioritized QC metadata slots.
  if (candidateNames.some((n) => HTML_OR_ARCHIVE_SLOT_RE.test(n))) return 99;

  const tool = entry.toolId ?? "";
  let best = 99;
  const namesToCheck = candidateNames.length > 0 ? candidateNames : [""];
  for (const name of namesToCheck) {
    const match = matchQcCandidate({
      datasetId: entry.id,
      name,
      toolId: entry.toolId,
    });
    if (match) {
      if ("unparseableReason" in match) return 99;
      if (match.priority < best) best = match.priority;
      continue;
    }
    if (/\bmultiqc\b/i.test(tool) || /multiqc/i.test(name)) {
      const p = /json/i.test(name) ? 2 : 1;
      if (p < best) best = p;
    } else if (/\bfastqc\b/i.test(tool) || /fastqc/i.test(name)) {
      if (3 < best) best = 3;
    }
  }
  return best;
}

function walkCollectionElements(
  elements: unknown[],
  depth = 0,
): { errorCount: number; emptyCount: number } {
  let errorCount = 0;
  let emptyCount = 0;
  if (depth > 4) return { errorCount, emptyCount };
  for (const el of elements) {
    if (!isPlainObject(el)) continue;
    const obj = el.object;
    if (!isPlainObject(obj)) continue;
    if (Array.isArray(obj.elements)) {
      const nested = walkCollectionElements(obj.elements, depth + 1);
      errorCount += nested.errorCount;
      emptyCount += nested.emptyCount;
      continue;
    }
    const elState = str(obj.state);
    const elSize = typeof obj.file_size === "number" ? obj.file_size : null;
    if (
      (elState !== undefined && TERMINAL_HDCA_ERROR_STATES.has(elState)) ||
      obj.deleted ||
      obj.purged
    ) {
      errorCount++;
    } else if (elState === "ok" && elSize === 0) {
      emptyCount++;
    }
  }
  return { errorCount, emptyCount };
}

function isSafeId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\s]/.test(value)
  );
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractAuthError(err: unknown): { status: number; message: string } | null {
  if (err instanceof GalaxyApiError && (err.status === 401 || err.status === 403)) {
    return { status: err.status, message: err.message };
  }
  if (
    err &&
    typeof err === "object" &&
    (err as { name?: unknown }).name === "GalaxyApiError" &&
    typeof (err as { status?: unknown }).status === "number"
  ) {
    const status = (err as { status: number }).status;
    if (status === 401 || status === 403) {
      const message =
        err instanceof Error
          ? err.message
          : String((err as { message?: unknown }).message ?? status);
      return { status, message };
    }
  }
  return null;
}

function extractRefsFromMap(
  raw: unknown,
  defaultSrc: "hda" | "hdca",
): Array<{ name: string; id: string; src: "hda" | "hdca" }> {
  if (!raw || typeof raw !== "object") return [];
  const entries: Array<[string, unknown]> = Array.isArray(raw)
    ? raw.map((item, idx) => [str((item as Record<string, unknown>)?.name) ?? String(idx), item])
    : Object.entries(raw as Record<string, unknown>);
  const out: Array<{ name: string; id: string; src: "hda" | "hdca" }> = [];
  for (const [name, value] of entries) {
    if (!value || typeof value !== "object") continue;
    const obj = value as Record<string, unknown>;
    if (!isSafeId(obj.id)) continue;
    const rawSrc = str(obj.src)?.toLowerCase();
    const src: "hda" | "hdca" = rawSrc === "hdca" ? "hdca" : defaultSrc;
    out.push({ name, id: obj.id, src });
  }
  return out;
}

function extractInvocationMessages(inv: InvocationDetail): string[] {
  const rawMessages = (inv as unknown as { messages?: unknown }).messages;
  if (!Array.isArray(rawMessages)) return [];
  const out: string[] = [];
  for (const m of rawMessages) {
    if (typeof m === "string" && m.trim()) {
      out.push(m.trim());
    } else if (m && typeof m === "object") {
      const rec = m as Record<string, unknown>;
      const parts = [str(rec.reason), str(rec.details), str(rec.message)].filter((p): p is string =>
        Boolean(p),
      );
      if (parts.length > 0) out.push(parts.join(": "));
    }
  }
  return out;
}

function jobStderr(job: GalaxyJobDetailsResponse): string | null {
  return job.tool_stderr || job.job_stderr || job.stderr || null;
}

function jobStdout(job: GalaxyJobDetailsResponse): string | null {
  return job.tool_stdout || job.job_stdout || job.stdout || null;
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  shouldStop: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runners: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    runners.push(
      (async () => {
        while (index < items.length && !shouldStop()) {
          const item = items[index++];
          await worker(item);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

/**
 * Assemble a bounded Wake-Up Dossier across all runs in a single poller follow-up batch.
 */
export async function assembleWakeUpDossierBatch(
  followUps: readonly GalaxyFollowUp[],
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<AssembleBatchResult> {
  if (followUps.length === 0) {
    return { batch: buildWakeUpDossierBatch([]) };
  }

  if (!getGalaxyConfig()) {
    const emptyRuns: RunDossier[] = followUps.map((f) => ({
      kind: f.kind,
      id: f.id,
      label: f.label,
      outcome: f.outcome,
      sampledFailedJobs: 0,
      failureGroups: [],
      outputs: [],
      emptyOutputIds: [],
      nonOkOutputIds: [],
      qcResults: [],
      omissions: [{ scope: "invocation", reason: "no_galaxy_config", count: 1, sampleIds: [f.id] }],
    }));
    return { batch: buildWakeUpDossierBatch(emptyRuns) };
  }

  const timeoutMs = opts?.timeoutMs ?? DOSSIER_BATCH_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("dossier_batch_timeout"));
  }, timeoutMs);
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }

  const callerSignal = opts?.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  let authError: { status: number; message: string } | undefined;
  const recordAuthError = (err: { status: number; message: string }) => {
    // Prefer 401 over 403 if both surface concurrently.
    if (!authError || (authError.status === 403 && err.status === 401)) {
      authError = err;
    }
    // Only HTTP 401 is unconditionally credential-level; HTTP 403 can be per-resource,
    // so leave the batch controller alive for sibling fetches while still surfacing authError.
    if (err.status === 401) {
      controller.abort(new Error(`auth_error_${err.status}`));
    }
  };

  let resolveAbort!: () => void;
  const abortPromise = new Promise<void>((resolve) => {
    resolveAbort = resolve;
  });
  if (controller.signal.aborted) resolveAbort();
  else controller.signal.addEventListener("abort", () => resolveAbort(), { once: true });

  const shouldStop = () => controller.signal.aborted || authError?.status === 401;

  const runDossiers: RunDossier[] = followUps.map((f) => ({
    kind: f.kind,
    id: f.id,
    label: f.label,
    outcome: f.outcome,
    sampledFailedJobs: 0,
    failureGroups: [],
    outputs: [],
    emptyOutputIds: [],
    nonOkOutputIds: [],
    qcResults: [],
    omissions: [],
  }));
  const runOmissions: RawOmission[][] = followUps.map(() => []);
  const batchOmissions: RawOmission[] = [];

  const prefetchedFailedTargets: Array<{
    runIdx: number;
    jobId: string;
    prefetched: GalaxyJobDetailsResponse;
  }> = [];
  const invocationFailedTargets: Array<{
    runIdx: number;
    jobId: string;
  }> = [];
  const outputRefs: OutputRef[] = [];
  const runFailedEvidence: FailureJobEvidence[][] = followUps.map(() => []);
  let failedJobsReserved = 0;

  const handleError = (
    err: unknown,
    targetOmissions: RawOmission[],
    scope: CoalescedOmission["scope"],
    id: string,
  ) => {
    const auth = extractAuthError(err);
    if (auth) {
      recordAuthError(auth);
      if (auth.status === 403 && !controller.signal.aborted) {
        targetOmissions.push({ scope, reason: "http_403", id });
      }
      return;
    }
    if (controller.signal.aborted) return;
    targetOmissions.push({ scope, reason: "fetch_failed", id });
  };

  try {
    const collect = async () => {
      // Individual failed job IDs already represented as their own follow-up entries in this batch.
      // Exclude them from cohort early_fail totals/targets so batch failure counts never double-count.
      const individualFailedJobIds = new Set<string>(
        followUps
          .filter(
            (f) =>
              f.kind === "job" &&
              (f.outcome === "failed" || f.outcome === "failing") &&
              isSafeId(f.id),
          )
          .map((f) => f.id),
      );

      // Phase 1: Inspect each run (job or invocation)
      await runBounded(
        followUps.map((f, idx) => ({ f, idx })),
        DOSSIER_MAX_CONCURRENCY,
        shouldStop,
        async ({ f, idx }) => {
          if (!isSafeId(f.id)) {
            runOmissions[idx].push({
              scope: f.kind === "job" ? "job" : "invocation",
              reason: "invalid_id",
              id: f.id,
            });
            return;
          }
          if (f.kind === "job") {
            if (f.outcome === "early_fail") {
              // Cohort early_fail uses attemptId as f.id; inspect non-overlapping sampleFailedIds.
              const alert = f.earlyFail;
              if (alert) {
                const safeSampleIds = alert.sampleFailedIds.filter(isSafeId);
                const overlapCount = safeSampleIds.filter((id) =>
                  individualFailedJobIds.has(id),
                ).length;
                const nonOverlappingSampleIds = safeSampleIds.filter(
                  (id) => !individualFailedJobIds.has(id),
                );
                const remainingFailedCount = Math.max(0, alert.failedCount - overlapCount);
                runDossiers[idx].totalFailedJobs = remainingFailedCount;
                for (const jobId of nonOverlappingSampleIds) {
                  invocationFailedTargets.push({ runIdx: idx, jobId });
                }
                const unlistedFailed = Math.max(
                  0,
                  remainingFailedCount - nonOverlappingSampleIds.length,
                );
                if (unlistedFailed > 0) {
                  runOmissions[idx].push({
                    scope: "job",
                    reason: "failed_job_sample_cap",
                    count: unlistedFailed,
                  });
                }
              }
              return;
            }
            const expectedFailed = f.outcome === "failed" || f.outcome === "failing";
            let reservedSlot = false;
            if (expectedFailed) {
              runDossiers[idx].totalFailedJobs = 1;
              if (failedJobsReserved >= DOSSIER_MAX_FAILED_JOBS_BATCH) {
                runOmissions[idx].push({
                  scope: "job",
                  reason: "failed_job_sample_cap",
                  id: f.id,
                });
                return;
              }
              failedJobsReserved++;
              reservedSlot = true;
            }
            try {
              const job = await galaxyGetJobDetails(f.id, controller.signal, { full: true });
              if (shouldStop()) return;
              const isFailed = expectedFailed || job.state === "error" || job.state === "failed";
              if (isFailed) {
                runDossiers[idx].totalFailedJobs = 1;
                if (expectedFailed) {
                  prefetchedFailedTargets.push({ runIdx: idx, jobId: f.id, prefetched: job });
                } else if (failedJobsReserved < DOSSIER_MAX_FAILED_JOBS_BATCH) {
                  failedJobsReserved++;
                  prefetchedFailedTargets.push({ runIdx: idx, jobId: f.id, prefetched: job });
                } else {
                  runOmissions[idx].push({
                    scope: "job",
                    reason: "failed_job_sample_cap",
                    id: f.id,
                  });
                }
              }
              for (const ref of extractRefsFromMap(job.outputs, "hda")) {
                outputRefs.push({
                  runIdx: idx,
                  src: ref.src,
                  id: ref.id,
                  slotName: ref.name,
                  toolId: job.tool_id,
                });
              }
              for (const ref of extractRefsFromMap(job.output_collections, "hdca")) {
                outputRefs.push({
                  runIdx: idx,
                  src: "hdca",
                  id: ref.id,
                  slotName: ref.name,
                  toolId: job.tool_id,
                });
              }
            } catch (err) {
              if (reservedSlot) failedJobsReserved = Math.max(0, failedJobsReserved - 1);
              handleError(err, runOmissions[idx], "job", f.id);
            }
            return;
          }

          // Invocation
          try {
            const inv = await galaxyGetInvocation(f.id, controller.signal);
            if (shouldStop()) return;
            const msgs = extractInvocationMessages(inv);
            if (msgs.length > 0) runDossiers[idx].invocationMessages = msgs;

            const failedIds: string[] = [];
            const seenFailedIds = new Set<string>();
            const seenRunOutputs = new Map<string, OutputRef>();

            const addOut = (
              src: "hda" | "hdca",
              id: string,
              slotName?: string,
              toolId?: string,
              fromStep = false,
            ) => {
              const key = `${src}:${id}`;
              const existing = seenRunOutputs.get(key);
              if (existing) {
                if (!existing.toolId && toolId) existing.toolId = toolId;
                if (fromStep && slotName && !existing.stepSlotName) {
                  existing.stepSlotName = slotName;
                } else if (!fromStep && slotName && !existing.slotName) {
                  existing.slotName = slotName;
                }
                return;
              }
              const created: OutputRef = {
                runIdx: idx,
                src,
                id,
                ...(fromStep ? { stepSlotName: slotName } : { slotName }),
                toolId,
              };
              seenRunOutputs.set(key, created);
              outputRefs.push(created);
            };

            const invRaw = inv as unknown as Record<string, unknown>;
            for (const ref of extractRefsFromMap(invRaw.outputs, "hda")) {
              addOut(ref.src, ref.id, ref.name);
            }
            for (const ref of extractRefsFromMap(invRaw.output_collections, "hdca")) {
              addOut("hdca", ref.id, ref.name);
            }

            for (const step of inv.steps ?? []) {
              const s = step as unknown as Record<string, unknown>;
              const jobs = Array.isArray(s.jobs) ? s.jobs : [];
              let stepToolId: string | undefined;
              for (const rawJob of jobs) {
                if (!rawJob || typeof rawJob !== "object") continue;
                const j = rawJob as Record<string, unknown>;
                if (!stepToolId) stepToolId = str(j.tool_id);
                const state = str(j.state);
                if (state === "error" && isSafeId(j.id) && !seenFailedIds.has(j.id)) {
                  seenFailedIds.add(j.id);
                  failedIds.push(j.id);
                }
              }
              for (const ref of extractRefsFromMap(s.outputs, "hda")) {
                addOut(ref.src, ref.id, ref.name, stepToolId, true);
              }
              for (const ref of extractRefsFromMap(s.output_collections, "hdca")) {
                addOut("hdca", ref.id, ref.name, stepToolId, true);
              }
            }

            // Support both galaxy-ops' `job_states` and raw Galaxy `jobs_summary.states`.
            // If neither is present (galaxy-ops swallows jobs_summary failures, including
            // 401/403), query jobs_summary directly so auth failures and counts surface.
            let summaryStates = extractInvocationJobStates(invRaw);
            if (!summaryStates && !shouldStop()) {
              try {
                const rawSummary = await galaxyGet<{ states?: unknown }>(
                  `/invocations/${encodeURIComponent(f.id)}/jobs_summary`,
                  controller.signal,
                );
                if (shouldStop()) return;
                if (isPlainObject(rawSummary?.states)) {
                  summaryStates = rawSummary.states;
                }
              } catch (err) {
                const auth = extractAuthError(err);
                if (auth) {
                  recordAuthError(auth);
                  if (auth.status === 403 && !controller.signal.aborted) {
                    runOmissions[idx].push({
                      scope: "invocation",
                      reason: "http_403",
                      id: f.id,
                    });
                  }
                } else if (!controller.signal.aborted) {
                  runOmissions[idx].push({
                    scope: "invocation",
                    reason: "jobs_summary_unavailable",
                    id: f.id,
                  });
                }
              }
            }

            if (shouldStop()) return;

            const summaryErrorCount =
              typeof summaryStates?.error === "number" && Number.isFinite(summaryStates.error)
                ? summaryStates.error
                : 0;
            const totalFailed = Math.max(failedIds.length, summaryErrorCount);
            if (totalFailed > 0) runDossiers[idx].totalFailedJobs = totalFailed;

            for (const jobId of failedIds) {
              invocationFailedTargets.push({ runIdx: idx, jobId });
            }
            // If Galaxy summary reported more errors than steps listed, account for the gap.
            const unlistedFailed = totalFailed - failedIds.length;
            if (unlistedFailed > 0) {
              runOmissions[idx].push({
                scope: "job",
                reason: "failed_job_sample_cap",
                count: unlistedFailed,
              });
            }
          } catch (err) {
            handleError(err, runOmissions[idx], "invocation", f.id);
          }
        },
      );

      // Phase 2: Bounded failed job inspection (max 6 unique jobs across the entire batch)
      const seenFailedJobIds = new Set(prefetchedFailedTargets.map((t) => t.jobId));
      const dedupedDeferredTargets: typeof invocationFailedTargets = [];
      for (const target of invocationFailedTargets) {
        if (seenFailedJobIds.has(target.jobId)) continue;
        seenFailedJobIds.add(target.jobId);
        dedupedDeferredTargets.push(target);
      }
      const remainingFailedBudget = Math.max(0, DOSSIER_MAX_FAILED_JOBS_BATCH - failedJobsReserved);
      const sampledInvocationTargets = dedupedDeferredTargets.slice(0, remainingFailedBudget);
      const unsampledInvocationTargets = dedupedDeferredTargets.slice(remainingFailedBudget);
      for (const skipped of unsampledInvocationTargets) {
        runOmissions[skipped.runIdx].push({
          scope: "job",
          reason: "failed_job_sample_cap",
          id: skipped.jobId,
        });
      }

      const sampledTargets: Array<{
        runIdx: number;
        jobId: string;
        prefetched?: GalaxyJobDetailsResponse;
      }> = [...prefetchedFailedTargets, ...sampledInvocationTargets];

      const failedJobInputRefs: Array<{
        evidence: FailureJobEvidence;
        name: string;
        id: string;
      }> = [];

      await runBounded(sampledTargets, DOSSIER_MAX_CONCURRENCY, shouldStop, async (target) => {
        try {
          const full =
            target.prefetched ??
            (await galaxyGetJobDetails(target.jobId, controller.signal, { full: true }));
          if (shouldStop()) return;
          const inputEntries = extractRefsFromMap(full.inputs, "hda")
            .filter((r) => r.src === "hda")
            .slice(0, 4);
          const evidence: FailureJobEvidence = {
            jobId: full.id || target.jobId,
            toolId: full.tool_id,
            state: full.state,
            exitCode: full.exit_code ?? null,
            jobMessages: full.job_messages,
            commandLine: full.command_line,
            stderr: jobStderr(full),
            stdout: jobStdout(full),
            inputs: inputEntries.map((inp) => ({ name: inp.name, id: inp.id })),
          };
          for (const inp of inputEntries) {
            failedJobInputRefs.push({ evidence, name: inp.name, id: inp.id });
          }
          runFailedEvidence[target.runIdx].push(evidence);
          runDossiers[target.runIdx].sampledFailedJobs++;
        } catch (err) {
          handleError(err, runOmissions[target.runIdx], "job", target.jobId);
        }
      });

      // Phase 3: Bounded output inventory (max 20 unique outputs across the entire batch).
      // Pre-classify QC candidates across ALL output refs BEFORE truncating to 20 so
      // MultiQC (and top FastQC) outputs appearing past index 20 are never discarded.
      const uniqueOutputMap = new Map<
        string,
        {
          src: "hda" | "hdca";
          id: string;
          runIndices: number[];
          slotName?: string;
          stepSlotName?: string;
          toolId?: string;
          prePriority: number;
          order: number;
        }
      >();
      let discoveryOrder = 0;
      for (const ref of outputRefs) {
        const key = `${ref.src}:${ref.id}`;
        const existing = uniqueOutputMap.get(key);
        if (existing) {
          if (!existing.runIndices.includes(ref.runIdx)) existing.runIndices.push(ref.runIdx);
          if (!existing.toolId && ref.toolId) existing.toolId = ref.toolId;
          if (!existing.slotName && ref.slotName) existing.slotName = ref.slotName;
          if (!existing.stepSlotName && ref.stepSlotName) existing.stepSlotName = ref.stepSlotName;
          existing.prePriority = preClassifyOutputQcPriority(existing);
        } else {
          const entry = {
            src: ref.src,
            id: ref.id,
            runIndices: [ref.runIdx],
            slotName: ref.slotName,
            stepSlotName: ref.stepSlotName,
            toolId: ref.toolId,
            prePriority: preClassifyOutputQcPriority(ref),
            order: discoveryOrder++,
          };
          uniqueOutputMap.set(key, entry);
        }
      }

      const allUniqueOutputs = [...uniqueOutputMap.values()];
      const selectedOutputs: typeof allUniqueOutputs = [];
      const selectedKeys = new Set<string>();
      const trySelect = (entry: (typeof allUniqueOutputs)[number]) => {
        if (selectedOutputs.length >= DOSSIER_MAX_OUTPUTS_BATCH) return;
        const key = `${entry.src}:${entry.id}`;
        if (selectedKeys.has(key)) return;
        selectedKeys.add(key);
        selectedOutputs.push(entry);
      };

      // 1. Prioritize MultiQC candidates (priority 1, then 2) across the full output list.
      const multiqcRefs = allUniqueOutputs
        .filter((e) => e.prePriority === 1 || e.prePriority === 2)
        .sort((a, b) => a.prePriority - b.prePriority || a.order - b.order);
      for (const entry of multiqcRefs) trySelect(entry);

      // 2. Reserve up to remaining QC fetch slots for FastQC candidates if any sit past index 20.
      const fastqcReserve = Math.max(0, DOSSIER_MAX_QC_FETCHES_BATCH - multiqcRefs.length);
      if (fastqcReserve > 0) {
        const fastqcRefs = allUniqueOutputs
          .filter((e) => e.prePriority === 3)
          .slice(0, fastqcReserve);
        for (const entry of fastqcRefs) trySelect(entry);
      }

      // 3. Fill remaining output inventory slots in original discovery order.
      for (const entry of allUniqueOutputs) trySelect(entry);

      const cappedOutputs = allUniqueOutputs.filter((e) => !selectedKeys.has(`${e.src}:${e.id}`));
      for (const skipped of cappedOutputs) {
        runOmissions[skipped.runIndices[0]].push({
          scope: "output",
          reason: "output_inventory_cap",
          id: skipped.id,
        });
      }

      const datasetMetaCache = new Map<string, Record<string, unknown>>();
      const inventoriedHdas: Array<{
        item: OutputInventoryItem;
        runIndices: number[];
        toolId?: string;
      }> = [];

      await runBounded(selectedOutputs, DOSSIER_MAX_CONCURRENCY, shouldStop, async (entry) => {
        if (entry.src === "hda") {
          try {
            const ds = await galaxyGetDataset(entry.id, controller.signal);
            if (shouldStop()) return;
            datasetMetaCache.set(entry.id, ds);
            const state = str(ds.state);
            const fileSize = typeof ds.file_size === "number" ? ds.file_size : null;
            const deleted = Boolean(ds.deleted || ds.purged);
            const hidden = ds.visible === false;
            const empty = state === "ok" && fileSize === 0;
            const item: OutputInventoryItem = {
              id: entry.id,
              src: "hda",
              name: str(ds.name),
              ext: str(ds.extension) ?? str(ds.file_ext),
              state,
              fileSize,
              empty,
              ...(hidden ? { hidden: true } : {}),
              ...(deleted ? { deleted: true } : {}),
            };
            inventoriedHdas.push({ item, runIndices: entry.runIndices, toolId: entry.toolId });
            for (const runIdx of entry.runIndices) {
              runDossiers[runIdx].outputs.push(item);
              if (empty && !runDossiers[runIdx].emptyOutputIds.includes(entry.id)) {
                runDossiers[runIdx].emptyOutputIds.push(entry.id);
              }
              if (
                ((state && state !== "ok") || deleted) &&
                !runDossiers[runIdx].nonOkOutputIds.includes(entry.id)
              ) {
                runDossiers[runIdx].nonOkOutputIds.push(entry.id);
              }
            }
          } catch (err) {
            handleError(err, runOmissions[entry.runIndices[0]], "output", entry.id);
          }
        } else {
          try {
            const hdca = await galaxyGet<Record<string, unknown>>(
              `/dataset_collections/${encodeURIComponent(entry.id)}`,
              controller.signal,
            );
            if (shouldStop()) return;
            const elements = Array.isArray(hdca.elements) ? hdca.elements : [];
            const elementCount =
              typeof hdca.element_count === "number" ? hdca.element_count : elements.length;
            const walked = walkCollectionElements(elements);
            let summaryErrorCount = 0;
            if (isPlainObject(hdca.elements_states)) {
              for (const [elState, rawCount] of Object.entries(hdca.elements_states)) {
                if (
                  TERMINAL_HDCA_ERROR_STATES.has(elState) &&
                  typeof rawCount === "number" &&
                  Number.isFinite(rawCount) &&
                  rawCount > 0
                ) {
                  summaryErrorCount += rawCount;
                }
              }
            }
            const elementsDeleted =
              typeof hdca.elements_deleted === "number" &&
              Number.isFinite(hdca.elements_deleted) &&
              hdca.elements_deleted > 0
                ? hdca.elements_deleted
                : 0;
            // Deleted errored elements can appear in both elements_states and elements_deleted,
            // so take the max rather than summing to avoid double-counting.
            const elementErrorCount = Math.max(
              walked.errorCount,
              summaryErrorCount,
              elementsDeleted,
            );
            const elementEmptyCount = walked.emptyCount;
            const deleted = Boolean(hdca.deleted);
            const hidden = hdca.visible === false;
            const empty = elementCount === 0 || elementEmptyCount > 0;
            const item: OutputInventoryItem = {
              id: entry.id,
              src: "hdca",
              name: str(hdca.name),
              collectionType: str(hdca.collection_type),
              elementCount,
              ...(elementErrorCount > 0 ? { elementErrorCount } : {}),
              ...(elementEmptyCount > 0 ? { elementEmptyCount } : {}),
              empty,
              ...(hidden ? { hidden: true } : {}),
              ...(deleted ? { deleted: true } : {}),
            };
            for (const runIdx of entry.runIndices) {
              runDossiers[runIdx].outputs.push(item);
              if (empty && !runDossiers[runIdx].emptyOutputIds.includes(entry.id)) {
                runDossiers[runIdx].emptyOutputIds.push(entry.id);
              }
              if (
                (elementErrorCount > 0 || deleted) &&
                !runDossiers[runIdx].nonOkOutputIds.includes(entry.id)
              ) {
                runDossiers[runIdx].nonOkOutputIds.push(entry.id);
              }
            }
          } catch (err) {
            handleError(err, runOmissions[entry.runIndices[0]], "output", entry.id);
          }
        }
      });

      // Enrich sampled failed job inputs from cache (plus up to a small bounded fetch cap)
      const uniqueInputIds = [...new Set(failedJobInputRefs.map((r) => r.id))]
        .filter((id) => !datasetMetaCache.has(id))
        .slice(0, MAX_FAILED_JOB_INPUT_LOOKUPS);
      await runBounded(uniqueInputIds, DOSSIER_MAX_CONCURRENCY, shouldStop, async (id) => {
        try {
          const ds = await galaxyGetDataset(id, controller.signal);
          if (shouldStop()) return;
          datasetMetaCache.set(id, ds);
        } catch (err) {
          const auth = extractAuthError(err);
          if (auth) recordAuthError(auth);
        }
      });
      for (const ref of failedJobInputRefs) {
        const ds = datasetMetaCache.get(ref.id);
        if (!ds || !ref.evidence.inputs) continue;
        const inp = ref.evidence.inputs.find((i) => i.id === ref.id && i.name === ref.name);
        if (inp) {
          inp.ext = str(ds.extension) ?? str(ds.file_ext);
          inp.dbkey = str(ds.genome_build) ?? str(ds.metadata_dbkey) ?? null;
          inp.fileSize = typeof ds.file_size === "number" ? ds.file_size : null;
          inp.state = str(ds.state);
        }
      }

      // Phase 4: Prioritized QC head fetch & parse (MultiQC > FastQC, max 4 fetches per batch)
      const parseableQcCandidates: Array<{
        datasetId: string;
        runIndices: number[];
        parserId: "fastqc-v1" | "multiqc-v1";
        format: "fastqc_data" | "multiqc_general_stats_tsv" | "multiqc_data_json";
        maxBytes: number;
        priority: number;
        order: number;
      }> = [];

      for (let i = 0; i < inventoriedHdas.length; i++) {
        const { item, runIndices, toolId } = inventoriedHdas[i];
        const match = matchQcCandidate({
          datasetId: item.id,
          name: item.name,
          ext: item.ext,
          toolId,
          fileSize: item.fileSize,
          state: item.state,
        });
        if (!match) continue;
        if ("unparseableReason" in match) {
          runOmissions[runIndices[0]].push({
            scope: "qc",
            reason: match.unparseableReason,
            id: item.id,
          });
        } else {
          parseableQcCandidates.push({
            datasetId: item.id,
            runIndices,
            parserId: match.parserId,
            format: match.format,
            maxBytes: match.maxBytes,
            priority: match.priority,
            order: i,
          });
        }
      }

      parseableQcCandidates.sort((a, b) => a.priority - b.priority || a.order - b.order);
      const selectedQc = parseableQcCandidates.slice(0, DOSSIER_MAX_QC_FETCHES_BATCH);
      const cappedQc = parseableQcCandidates.slice(DOSSIER_MAX_QC_FETCHES_BATCH);
      for (const skipped of cappedQc) {
        runOmissions[skipped.runIndices[0]].push({
          scope: "qc",
          reason: "qc_fetch_cap_exceeded",
          id: skipped.datasetId,
        });
      }

      await runBounded(selectedQc, DOSSIER_MAX_CONCURRENCY, shouldStop, async (cand) => {
        try {
          const head = await galaxyGetDatasetHead(cand.datasetId, cand.maxBytes, controller.signal);
          if (shouldStop()) return;
          const parsed: QcParseResult =
            cand.format === "fastqc_data"
              ? parseFastqcData(cand.datasetId, head.text, { truncated: head.truncated })
              : parseMultiqcStats(cand.datasetId, head.text, cand.format, {
                  truncated: head.truncated,
                });
          if (parsed.status === "parsed") {
            for (const runIdx of cand.runIndices) {
              runDossiers[runIdx].qcResults.push(parsed);
            }
            if (parsed.truncated) {
              runOmissions[cand.runIndices[0]].push({
                scope: "qc",
                reason: "qc_parse_truncated",
                id: cand.datasetId,
              });
            }
            if (parsed.rowCapReached) {
              runOmissions[cand.runIndices[0]].push({
                scope: "qc",
                reason: "qc_row_cap_reached",
                id: cand.datasetId,
              });
            }
          } else {
            runOmissions[cand.runIndices[0]].push({
              scope: "qc",
              reason: parsed.reason,
              id: cand.datasetId,
            });
          }
        } catch (err) {
          handleError(err, runOmissions[cand.runIndices[0]], "qc", cand.datasetId);
        }
      });
    };

    // Race against controller abort so a transport that ignores AbortSignal
    // still obeys the batch timeout and never stalls the poller.
    const work = collect().catch(() => {});
    await Promise.race([work, abortPromise]);
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
  }

  if (timedOut && !authError) {
    batchOmissions.push({ scope: "budget", reason: "batch_timeout", count: 1 });
  }

  for (let i = 0; i < runDossiers.length; i++) {
    runDossiers[i].failureGroups = groupFailedJobs(runFailedEvidence[i]);
    runDossiers[i].omissions = coalesceOmissions(runOmissions[i]);
  }

  const batch = buildWakeUpDossierBatch(runDossiers);
  if (batchOmissions.length > 0) {
    batch.omissions = coalesceOmissions([...batch.omissions, ...batchOmissions]);
  }

  return {
    batch,
    ...(authError ? { authError } : {}),
  };
}
