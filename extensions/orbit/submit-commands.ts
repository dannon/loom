/**
 * Governed Galaxy run submission (`loom_submit`), crash/unknown attribution
 * (`/attribute`), and deterministic run receipts (`/receipt`) for Registry
 * Slice 3.
 *
 * `loom_submit` is the model-callable tool that dispatches an already-approved
 * proposal strictly from the frozen Spec and frozen template in the signed
 * registry. `/attribute` and `/receipt` are user-only slash commands so the
 * model can never self-attribute an ambiguous submission.
 */

import * as path from "path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { resolveMode } from "./evidence-gate";
import { checkHistoryAccess } from "./galaxy-history-guard";
import { upsertJobBlock, type JobYaml } from "./galaxy-job-block";
import { ensureAttemptRecord, readAttemptRecord } from "./galaxy-provenance";
import { createGalaxySubmitter } from "./galaxy-submitter";
import {
  findProposalBlocks,
  upsertInvocationBlock,
  withNotebookCas,
  withNotebookLock,
  type InvocationYaml,
} from "./notebook-writer";
import {
  checkProposalDriftNow,
  defaultDeps,
  formatToolText,
  notifyCommandReply,
  recordProposalActivity,
  registryWriteBlocker,
  type CommandReply,
  type ProposalDeps,
} from "./proposal-commands";
import { canonicalJson, normalizeServerUrl, sha256Hex, type Attempt, type Spec } from "./registry";
import { attemptsForProposal, udtDefinition } from "./registry-proposal";
import { sessionView } from "./registry-runtime";
import {
  attributeUnknownAttempt,
  buildWireRequest,
  finalizeSubmission,
  formatRunReceipt,
  isValidRunIdToken,
  latestLineageAttempt,
  remainingReleasedRetries,
  reserveApprovedAttempt,
  resolveLineage,
} from "./registry-submit";
import type { SubmitOutcome, Submitter } from "./registry-submitter";
import { ulid } from "./ulid";

export interface SubmitDeps extends ProposalDeps {
  submitter: (sessionDir: string, signal?: AbortSignal) => Submitter;
  newDispatchId: () => string;
  /** Optional history-guard check before reservation; defaults to galaxy-history-guard. */
  checkHistory?: (spec: Spec, signal?: AbortSignal) => Promise<string | null>;
}

function specInputsForHistoryGuard(spec: Spec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < spec.inputs.length; i++) {
    const inp = spec.inputs[i];
    out[`${inp.slot}_${i}`] = { src: inp.src, id: inp.id };
  }
  return out;
}

export const defaultSubmitDeps: SubmitDeps = {
  ...defaultDeps,
  submitter: (sessionDir: string, signal?: AbortSignal) =>
    createGalaxySubmitter({
      fetchTemplate: defaultDeps.fetcher(sessionDir),
      signal,
    }),
  newDispatchId: () => ulid(),
  checkHistory: (spec: Spec, signal?: AbortSignal) =>
    checkHistoryAccess({
      historyId: spec.history_id,
      inputs: specInputsForHistoryGuard(spec),
      signal,
    }),
};

function targetLabel(spec: Spec | undefined, fallbackKind: string): string {
  if (!spec) return fallbackKind;
  return spec.target.tool_id ?? spec.target.workflow_id ?? spec.target.tool_uuid ?? fallbackKind;
}

async function writeDerivativeNotebookBlocks(
  nbPath: string,
  attempt: Attempt,
  run: {
    invocationId?: string;
    jobIds: readonly string[];
    ranVersion: string | null;
    serverVerified: boolean;
  },
): Promise<void> {
  const spec = attempt.approval?.spec_snapshot;
  const fallbackLabel = targetLabel(spec, attempt.kind);
  const toolId = spec?.target.tool_id ?? spec?.target.tool_uuid;
  const submittedAt =
    attempt.submission?.submitted_at ??
    attempt.reservation?.reserved_at ??
    new Date().toISOString();

  await withNotebookLock(nbPath, () =>
    withNotebookCas(nbPath, (content) => {
      const proposalLabel = attempt.approval
        ? findProposalBlocks(content).find((b) => b.proposalId === attempt.approval?.proposal_id)
            ?.proposal?.label
        : undefined;
      const label = proposalLabel ?? fallbackLabel;
      const harness = {
        attemptId: attempt.attempt_id,
        historyId: attempt.history_id,
        submittedBy: "harness" as const,
        enrichment: "pending" as const,
        enrichmentAttempts: 0,
      };

      let next = content;
      if (run.invocationId) {
        const inv: InvocationYaml = {
          invocationId: run.invocationId,
          galaxyServerUrl: attempt.server_url,
          notebookAnchor: attempt.binding.step_anchor,
          label,
          submittedAt,
          status: "in_progress",
          serverVerified: run.serverVerified,
        };
        next = upsertInvocationBlock(next, inv, harness);
      }

      for (const jobId of run.jobIds) {
        const job: JobYaml = {
          jobId,
          galaxyServerUrl: attempt.server_url,
          notebookAnchor: attempt.binding.step_anchor,
          label,
          ...(toolId ? { toolId } : {}),
          submittedAt,
          status: "in_progress",
          serverVerified: run.serverVerified,
        };
        next = upsertJobBlock(next, job, {
          ...harness,
          jobs: [
            {
              jobId,
              ...(toolId ? { toolId } : {}),
              ...(run.ranVersion ? { toolVersion: run.ranVersion } : {}),
            },
          ],
        });
      }

      return { content: next, result: undefined };
    }),
  );
}

async function writeDerivativeProvenance(
  analysisDir: string,
  attempt: Attempt,
  run: {
    invocationId?: string;
    jobIds: readonly string[];
    ranVersion: string | null;
  },
): Promise<void> {
  const kind = run.invocationId ? "invocation" : run.jobIds.length > 0 ? "jobs" : null;
  if (!kind) return;
  const spec = attempt.approval?.spec_snapshot;
  const toolId = spec?.target.tool_id ?? spec?.target.tool_uuid;
  const seeds = Object.fromEntries(
    run.jobIds.map((jobId) => [
      jobId,
      {
        ...(toolId ? { tool_id: toolId } : {}),
        ...(run.ranVersion ? { tool_version: run.ranVersion } : {}),
      },
    ]),
  );

  await ensureAttemptRecord(analysisDir, {
    attemptId: attempt.attempt_id,
    kind,
    galaxyServerUrl: attempt.server_url,
    historyId: attempt.history_id,
    submittedBy: "harness",
    ids: run.invocationId ? { invocation_id: run.invocationId } : { job_ids: [...run.jobIds] },
    origin: "submission",
    ...(run.jobIds.length > 0 ? { seeds } : {}),
    createdAt: attempt.submission?.submitted_at ?? attempt.reservation?.reserved_at,
  });
}

export async function executeLoomSubmit(
  deps: SubmitDeps,
  args: { proposal_id: string; spec_revision: string },
  signal?: AbortSignal,
): Promise<{ ok: boolean; text: string; details: Record<string, unknown> }> {
  const session = deps.registry();
  const blocked = registryWriteBlocker(session);
  if (blocked || !session) {
    return {
      ok: false,
      text: `Cannot submit: ${blocked}.`,
      details: { error: true, reason: "registry_unavailable" },
    };
  }
  const nb = deps.notebookPath();
  if (!nb) {
    return {
      ok: false,
      text: "Cannot submit: no notebook is open in this session.",
      details: { error: true, reason: "no_notebook" },
    };
  }
  const galaxyUrl = deps.galaxyUrl();
  if (!galaxyUrl || normalizeServerUrl(galaxyUrl) !== session.store.serverUrl) {
    return {
      ok: false,
      text: `Cannot submit: Galaxy server (${galaxyUrl ?? "unconfigured"}) does not match registry server (${session.store.serverUrl}).`,
      details: { error: true, reason: "server_mismatch" },
    };
  }
  if (signal?.aborted) {
    return {
      ok: false,
      text: `Submission cancelled for ${args.proposal_id} before dispatch.`,
      details: { error: true, reason: "aborted" },
    };
  }

  await checkProposalDriftNow(deps);
  const pre = resolveLineage(
    sessionView(session),
    session.store.serverUrl,
    args.proposal_id,
    args.spec_revision,
  );
  if (!pre.ok) {
    return {
      ok: false,
      text: pre.message,
      details: { error: true, reason: pre.reason },
    };
  }

  const spec = pre.tip.approval!.spec_snapshot;
  const frozenTemplate = session.store.getTemplate(spec.template_ref.digest);
  if (frozenTemplate === undefined) {
    return {
      ok: false,
      text: `Cannot submit ${args.proposal_id}: frozen template ${spec.template_ref.digest.slice(0, 12)} is missing from .loom/state/templates/. Re-approve the proposal.`,
      details: { error: true, reason: "template_missing" },
    };
  }

  let wire;
  try {
    wire = buildWireRequest(spec, frozenTemplate);
  } catch (err) {
    return {
      ok: false,
      text: `Cannot submit ${args.proposal_id}: ${(err as Error).message}`,
      details: { error: true, reason: "invalid_wire_request" },
    };
  }

  if (deps.checkHistory) {
    const historyProblem = await deps.checkHistory(spec, signal);
    if (historyProblem) {
      return {
        ok: false,
        text: historyProblem,
        details: { error: true, reason: "history_guard" },
      };
    }
  }

  const analysisDir = path.dirname(nb);
  const submitter = deps.submitter(analysisDir, signal);

  let liveSnap;
  try {
    liveSnap = await submitter.fetchTemplate(spec.target, spec.history_id);
  } catch (err) {
    if (signal?.aborted) {
      return {
        ok: false,
        text: `Submission cancelled for ${args.proposal_id} during pre-dispatch check.`,
        details: { error: true, reason: "aborted" },
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    recordProposalActivity(deps, "submission.recheck_failed", "loom_submit", {
      proposal_id: args.proposal_id,
      spec_revision: args.spec_revision,
      error: msg,
    });
    return {
      ok: false,
      text: `Cannot submit ${args.proposal_id}: pre-dispatch template check failed (${msg}). Nothing was dispatched.`,
      details: { error: true, reason: "template_recheck_failed" },
    };
  }

  const liveTemplateDigest = sha256Hex(canonicalJson(liveSnap.body));
  const templateDigestOk = liveTemplateDigest === spec.template_ref.digest;
  const versionOk = liveSnap.version === spec.target.version;
  let definitionDigestOk = true;
  if (spec.target.kind === "udt" && spec.target.definition_digest) {
    const liveDef = udtDefinition(liveSnap.body);
    const liveDefDigest = liveDef ? sha256Hex(canonicalJson(liveDef)) : undefined;
    definitionDigestOk = liveDefDigest === spec.target.definition_digest;
  }

  if (!templateDigestOk || !versionOk || !definitionDigestOk) {
    const reasons: string[] = [];
    if (!versionOk) {
      reasons.push(`version changed (approved ${spec.target.version}, live ${liveSnap.version})`);
    }
    if (!templateDigestOk) reasons.push("template schema changed on Galaxy since approval");
    if (!definitionDigestOk) {
      reasons.push("user-defined tool definition digest changed since approval");
    }
    recordProposalActivity(deps, "submission.recheck_failed", "loom_submit", {
      proposal_id: args.proposal_id,
      spec_revision: args.spec_revision,
      template_digest_ok: templateDigestOk,
      version_ok: versionOk,
      definition_digest_ok: definitionDigestOk,
    });
    return {
      ok: false,
      text: `Refused to submit ${args.proposal_id}: ${reasons.join("; ")}. Re-propose and ask the user to /approve again.`,
      details: {
        error: true,
        reason: "template_drifted",
        template_digest_ok: templateDigestOk,
        version_ok: versionOk,
        definition_digest_ok: definitionDigestOk,
      },
    };
  }

  // Re-check cancellation, notebook drift, and live approval AFTER async checks
  // so an abort, edit, or /revoke during fetchTemplate blocks dispatch.
  if (signal?.aborted) {
    return {
      ok: false,
      text: `Submission cancelled for ${args.proposal_id} before dispatch.`,
      details: { error: true, reason: "aborted" },
    };
  }
  await checkProposalDriftNow(deps);
  const postRecheck = resolveLineage(
    sessionView(session),
    session.store.serverUrl,
    args.proposal_id,
    args.spec_revision,
  );
  if (!postRecheck.ok) {
    return {
      ok: false,
      text: postRecheck.message,
      details: { error: true, reason: postRecheck.reason },
    };
  }

  const dispatchId = deps.newDispatchId();
  let reserved;
  try {
    reserved = reserveApprovedAttempt(session.store, {
      proposalId: args.proposal_id,
      specRevision: args.spec_revision,
      dispatchId,
      requestDigest: wire.requestDigest,
      now: deps.now(),
    });
  } catch (err) {
    return {
      ok: false,
      text: `Cannot submit ${args.proposal_id}: ${(err as Error).message}`,
      details: { error: true, reason: "registry_write_failed" },
    };
  }
  if (!reserved.ok) {
    return {
      ok: false,
      text: reserved.message,
      details: { error: true, reason: reserved.reason },
    };
  }

  recordProposalActivity(deps, "submission.reserved", "loom_submit", {
    attempt_id: reserved.attempt.attempt_id,
    proposal_id: args.proposal_id,
    spec_revision: args.spec_revision,
    step_anchor: reserved.attempt.binding.step_anchor,
    dispatch_id: dispatchId,
    request_digest: wire.requestDigest,
    ...(reserved.rerunOf ? { rerun_of: reserved.rerunOf } : {}),
  });

  let outcome: SubmitOutcome;
  try {
    outcome = await submitter.submit(spec, frozenTemplate);
  } catch (err) {
    outcome = {
      kind: "unknown",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  // Authoritative registry write happens FIRST before any derivative writes so
  // a crash afterwards cannot cause double-submission. If the lock was stolen
  // mid-dispatch, surface the Galaxy IDs cleanly instead of crashing raw.
  let finalized: Attempt;
  try {
    finalized = finalizeSubmission(session.store, {
      attemptId: reserved.attempt.attempt_id,
      dispatchId,
      outcome,
      recheck: {
        template_digest_ok: templateDigestOk,
        definition_digest_ok: definitionDigestOk,
      },
      mode: resolveMode(),
      now: deps.now(),
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const runIds =
      outcome.kind === "accepted"
        ? [
            ...(outcome.invocation_id ? [`invocation ${outcome.invocation_id}`] : []),
            ...(outcome.job_ids.length > 0 ? [`job(s) ${outcome.job_ids.join(", ")}`] : []),
          ].join("; ")
        : outcome.kind;
    recordProposalActivity(deps, "submission.finalize_failed", "loom_submit", {
      attempt_id: reserved.attempt.attempt_id,
      proposal_id: args.proposal_id,
      outcome_kind: outcome.kind,
      ...(outcome.kind === "accepted"
        ? { invocation_id: outcome.invocation_id, job_ids: outcome.job_ids }
        : {}),
      error: errMsg,
    });
    return {
      ok: false,
      text:
        `Galaxy dispatch completed (${runIds}) for attempt ${reserved.attempt.attempt_id}, ` +
        `but finalizing the approval registry failed (${errMsg}). Do NOT retry -- inspect Galaxy ` +
        `and use /attribute ${reserved.attempt.attempt_id} once the registry is writable.`,
      details: {
        error: true,
        reason: "finalize_failed",
        attempt_id: reserved.attempt.attempt_id,
        outcome_kind: outcome.kind,
        ...(outcome.kind === "accepted"
          ? { invocation_id: outcome.invocation_id, job_ids: outcome.job_ids }
          : {}),
      },
    };
  }

  if (outcome.kind === "refused") {
    const retriesLeft = remainingReleasedRetries(
      sessionView(session),
      args.proposal_id,
      args.spec_revision,
    );
    recordProposalActivity(deps, "submission.refused", "loom_submit", {
      attempt_id: finalized.attempt_id,
      proposal_id: args.proposal_id,
      reason: outcome.reason,
      retries_left: retriesLeft,
    });
    const retryNote =
      retriesLeft > 0
        ? `Nothing ran on Galaxy; reservation released (${retriesLeft} retry left for this approval).`
        : "Nothing ran on Galaxy; automatic retry limit reached -- ask the user before trying again.";
    return {
      ok: false,
      text: `Galaxy refused submission for ${args.proposal_id} (attempt ${finalized.attempt_id}): ${outcome.reason}\n${retryNote}`,
      details: {
        error: true,
        state: "released",
        attempt_id: finalized.attempt_id,
        reason: outcome.reason,
        retries_left: retriesLeft,
      },
    };
  }

  if (outcome.kind === "unknown") {
    recordProposalActivity(deps, "submission.unknown", "loom_submit", {
      attempt_id: finalized.attempt_id,
      proposal_id: args.proposal_id,
      detail: outcome.detail,
    });
    return {
      ok: false,
      text:
        `Submission outcome for ${args.proposal_id} (attempt ${finalized.attempt_id}) is UNKNOWN: ${outcome.detail}\n` +
        `Do NOT retry automatically -- Galaxy may have accepted the run. Ask the user to check Galaxy history ${spec.history_id} and resolve with:\n` +
        `- /attribute ${finalized.attempt_id} job <job-id> <reason>\n` +
        `- /attribute ${finalized.attempt_id} invocation <invocation-id> <reason>\n` +
        `- /attribute ${finalized.attempt_id} none <reason>`,
      details: {
        error: true,
        state: "submission_unknown",
        attempt_id: finalized.attempt_id,
        detail: outcome.detail,
      },
    };
  }

  recordProposalActivity(deps, "submission.accepted", "loom_submit", {
    attempt_id: finalized.attempt_id,
    proposal_id: args.proposal_id,
    step_anchor: finalized.binding.step_anchor,
    ...(outcome.invocation_id ? { invocation_id: outcome.invocation_id } : {}),
    ...(outcome.job_ids.length > 0 ? { job_ids: outcome.job_ids } : {}),
    ...(outcome.output_ids.length > 0 ? { output_ids: outcome.output_ids } : {}),
    ...(outcome.partial_errors?.length ? { partial_errors: outcome.partial_errors } : {}),
    ran_version: outcome.ran_version,
    check: finalized.submission?.check.outcome,
    request_digest: outcome.request_digest,
  });

  // Derivative writes: seed provenance BEFORE the pollable notebook block so an
  // overlapping enrichment pass never mints an `origin: "notebook"` record first.
  try {
    await writeDerivativeProvenance(analysisDir, finalized, {
      invocationId: outcome.invocation_id,
      jobIds: outcome.job_ids,
      ranVersion: outcome.ran_version,
    });
  } catch (err) {
    recordProposalActivity(deps, "submission.provenance_failed", "loom_submit", {
      attempt_id: finalized.attempt_id,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  let notebookWarning: string | undefined;
  try {
    await writeDerivativeNotebookBlocks(nb, finalized, {
      invocationId: outcome.invocation_id,
      jobIds: outcome.job_ids,
      ranVersion: outcome.ran_version,
      serverVerified: true,
    });
  } catch (err) {
    notebookWarning = err instanceof Error ? err.message : String(err);
    recordProposalActivity(deps, "submission.projection_failed", "loom_submit", {
      attempt_id: finalized.attempt_id,
      error: notebookWarning,
    });
  }

  const receipt = formatRunReceipt(finalized, {
    jobIds: outcome.job_ids,
    outputIds: outcome.output_ids,
  });

  const sections: string[] = [];
  if (outcome.ran_version !== null && outcome.ran_version !== spec.target.version) {
    sections.push(
      `WARNING: Version mismatch -- approved ${spec.target.version}, but Galaxy ran ${outcome.ran_version}. ` +
        `The job is currently running on Galaxy (Orbit does not auto-cancel runs). ` +
        `Ask the user whether to cancel it on Galaxy or keep it with an explicit exception.`,
    );
  }
  if (outcome.partial_errors && outcome.partial_errors.length > 0) {
    sections.push(
      `WARNING: Partial Galaxy submission error -- some jobs started (${outcome.job_ids.join(", ")}) ` +
        `but Galaxy also reported errors: ${outcome.partial_errors.join("; ")}. ` +
        `This attempt is marked mismatch (not handoff-eligible) and will not auto-retry.`,
    );
  }
  sections.push(receipt);
  if (notebookWarning) {
    sections.push(
      `Note: The run is recorded in the approval registry, but writing the notebook block failed (${notebookWarning}). ` +
        `Inspect the recorded IDs with /receipt ${finalized.attempt_id} and record the block in the notebook if needed.`,
    );
  }

  return {
    ok: true,
    text: sections.join("\n\n"),
    details: {
      attempt_id: finalized.attempt_id,
      proposal_id: args.proposal_id,
      spec_revision: args.spec_revision,
      ...(outcome.invocation_id ? { invocation_id: outcome.invocation_id } : {}),
      job_ids: outcome.job_ids,
      output_ids: outcome.output_ids,
      ...(outcome.partial_errors?.length ? { partial_errors: outcome.partial_errors } : {}),
      ran_version: outcome.ran_version,
      check: finalized.submission?.check.outcome,
      request_digest: outcome.request_digest,
      ...(notebookWarning ? { notebookWarning } : {}),
    },
  };
}

const ATTRIBUTE_USAGE =
  "Usage: /attribute <attempt-id> <job|invocation> <run-id> <reason>  OR  /attribute <attempt-id> none <reason>";

export async function attributeCommand(deps: SubmitDeps, args: string): Promise<CommandReply> {
  const trimmed = args.trim();
  if (!trimmed) return { level: "info", message: ATTRIBUTE_USAGE };

  const tokens = trimmed.split(/\s+/);
  const attemptId = tokens[0];
  const mode = tokens[1];
  if (!attemptId || !mode) return { level: "warning", message: ATTRIBUTE_USAGE };

  let resolution: { kind: "job" | "invocation"; runId: string } | { kind: "none" };
  let reason: string;

  if (mode === "none") {
    reason = trimmed.replace(/^\S+\s+none\s*/, "").trim();
    if (!reason) return { level: "warning", message: `A reason is required.\n${ATTRIBUTE_USAGE}` };
    resolution = { kind: "none" };
  } else if (mode === "job" || mode === "invocation") {
    const runId = tokens[2];
    if (!runId || !isValidRunIdToken(runId)) {
      return { level: "warning", message: `Invalid ${mode} id.\n${ATTRIBUTE_USAGE}` };
    }
    const prefix = new RegExp(`^\\S+\\s+${mode}\\s+\\S+\\s*`);
    reason = trimmed.replace(prefix, "").trim();
    if (!reason) return { level: "warning", message: `A reason is required.\n${ATTRIBUTE_USAGE}` };
    resolution = { kind: mode, runId };
  } else {
    return { level: "warning", message: ATTRIBUTE_USAGE };
  }

  const session = deps.registry();
  const blocked = registryWriteBlocker(session);
  if (blocked || !session) return { level: "warning", message: `Can't attribute: ${blocked}.` };

  let result;
  try {
    result = attributeUnknownAttempt(session.store, {
      attemptId,
      resolution,
      reason,
      now: deps.now(),
    });
  } catch (err) {
    return { level: "warning", message: `Can't attribute ${attemptId}: ${(err as Error).message}` };
  }

  recordProposalActivity(deps, "submission.attributed", "user", {
    attempt_id: attemptId,
    resolution,
    exception_id: result.exception.id,
    reason,
  });

  const nb = deps.notebookPath();
  if (nb && resolution.kind !== "none") {
    const run = {
      invocationId: resolution.kind === "invocation" ? resolution.runId : undefined,
      jobIds: resolution.kind === "job" ? [resolution.runId] : [],
      ranVersion: null,
      serverVerified: false,
    };
    try {
      await writeDerivativeProvenance(path.dirname(nb), result.attempt, run);
    } catch {
      // Best-effort provenance seed.
    }
    try {
      await writeDerivativeNotebookBlocks(nb, result.attempt, run);
    } catch {
      // Registry is authoritative; notebook write is best-effort.
    }
  }

  if (resolution.kind === "none") {
    return {
      level: "info",
      message: `Released ${attemptId} (confirmed nothing ran on Galaxy; exception ${result.exception.id}).`,
    };
  }
  return {
    level: "info",
    message:
      `Attributed ${attemptId} to ${resolution.kind} ${resolution.runId} (exception ${result.exception.id}).\n\n` +
      formatRunReceipt(result.attempt, { plain: true }),
  };
}

export async function receiptCommand(deps: SubmitDeps, args: string): Promise<CommandReply> {
  const session = deps.registry();
  if (!session)
    return { level: "warning", message: "No approval registry is open in this session." };
  const view = sessionView(session);
  const id = args.trim();

  let attempt: Attempt | undefined;
  if (id) {
    attempt = view.attempts[id] ?? latestLineageAttempt(attemptsForProposal(view, id));
    if (!attempt) {
      return { level: "warning", message: `No attempt or proposal "${id}" found in the registry.` };
    }
  } else {
    const all = Object.values(view.attempts).filter((a) => a.submission || a.reservation);
    attempt = latestLineageAttempt(all);
    if (!attempt) {
      return { level: "info", message: "No submitted or reserved attempts in this session yet." };
    }
  }

  let jobIds: string[] | undefined =
    attempt.submission?.job_ids && attempt.submission.job_ids.length > 0
      ? [...attempt.submission.job_ids]
      : undefined;
  let outputIds: string[] | undefined;
  const nb = deps.notebookPath();
  if (nb) {
    try {
      const rec = await readAttemptRecord(path.dirname(nb), attempt.attempt_id);
      if (!jobIds && rec?.ids.job_ids && rec.ids.job_ids.length > 0) jobIds = rec.ids.job_ids;
      if (rec) {
        const seen = new Set<string>();
        for (const job of Object.values(rec.jobs)) {
          if (Array.isArray(job.outputs)) {
            for (const ds of job.outputs) if (ds.id) seen.add(ds.id);
          }
        }
        if (seen.size > 0) outputIds = [...seen];
      }
    } catch {
      // Fall back to authoritative registry fields.
    }
  }

  return {
    level: "info",
    message: formatRunReceipt(attempt, { plain: true, jobIds, outputIds }),
  };
}

export function registerSubmitCommands(
  pi: ExtensionAPI,
  deps: SubmitDeps = defaultSubmitDeps,
): void {
  pi.registerTool({
    name: "loom_submit",
    label: "Submit Approved Galaxy Run",
    description:
      "Submit an approved Galaxy run proposal from the signed approval registry. " +
      "Requires the exact proposal_id and spec_revision returned when the user ran /approve. " +
      "Orbit builds the Galaxy request directly from the frozen Spec and template, re-checks the live template, " +
      "dispatches once, and returns a deterministic run receipt.",
    parameters: Type.Object({
      proposal_id: Type.String({ description: "The approved proposal id, e.g. 'prop-a1b2c3'." }),
      spec_revision: Type.String({
        description: "The exact 64-hex spec_revision recorded by /approve.",
      }),
    }),
    async execute(_id, params, signal) {
      const p = params as { proposal_id: string; spec_revision: string };
      const res = await executeLoomSubmit(deps, p, signal);
      return formatToolText(res.text, res.details);
    },
  });

  pi.registerCommand("attribute", {
    description:
      "Resolve a submission_unknown attempt: /attribute <attempt-id> <job|invocation> <run-id> <reason> or /attribute <attempt-id> none <reason>",
    handler: async (args: string | undefined, ctx: ExtensionContext) => {
      notifyCommandReply(ctx, await attributeCommand(deps, args ?? ""));
    },
  });

  pi.registerCommand("receipt", {
    description: "Show the factual run receipt for an attempt or proposal: /receipt [id]",
    handler: async (args: string | undefined, ctx: ExtensionContext) => {
      notifyCommandReply(ctx, await receiptCommand(deps, args ?? ""));
    },
  });
}
