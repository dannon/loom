/**
 * Submission state machine, wire request builder, crash recovery, and factual
 * run receipt for Registry Slice 3 (`loom_submit`).
 *
 * Pure and pi-free: imports only Node builtins and the registry's own modules,
 * enforced by `tests/registry-no-pi-imports.test.ts`.
 */

import {
  RegistryStore,
  canonicalJson,
  normalizeServerUrl,
  sha256Hex,
  type Attempt,
  type AttemptId,
  type AttemptKind,
  type Diff,
  type Exception,
  type Registry,
  type Spec,
} from "./registry";
import {
  attemptsForProposal,
  formatKeyValueTable,
  mappedOverSlots,
  templateShape,
  type Proposal,
} from "./registry-proposal";
import type { SubmitOutcome } from "./registry-submitter";

/** Maximum automatic retries after explicit Galaxy refusal (`released`) per approval lineage. */
export const MAX_RELEASED_RETRIES = 1;

/** Max length and character safety for Galaxy run IDs stored in registry/notebook blocks. */
const MAX_ID_TOKEN_LEN = 512;
const BAD_ID_CHAR = /[\s\u0000-\u001f\u007f-\u009f]/;

export function isValidRunIdToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_TOKEN_LEN &&
    !BAD_ID_CHAR.test(value)
  );
}

export type SubmitRefusalReason =
  | "no_such_proposal"
  | "not_live"
  | "revision_mismatch"
  | "already_reserved"
  | "already_submitted"
  | "submission_unknown"
  | "retry_limit_reached"
  | "server_mismatch"
  | "template_missing";

export interface BuiltWireRequest {
  kind: "tool" | "workflow" | "udt";
  endpoint: string;
  body: Record<string, unknown>;
  /** sha256(canonicalJson({ endpoint, body })) -- hashes the exact wire request. */
  requestDigest: string;
  expectedDefinitionDigest?: string;
}

export type ReserveResult =
  | { ok: true; attempt: Attempt; dispatchId: string; rerunOf?: AttemptId }
  | { ok: false; reason: SubmitRefusalReason; message: string };

/** Placeholder digest when an unattributed path has no recorded wire request. */
const ZERO_DIGEST = "0".repeat(64);

function proposalViewFromSpec(spec: Spec): Proposal {
  return {
    proposalId: "prop-000000",
    stepAnchor: "step",
    target: {
      kind: spec.target.kind,
      ...(spec.target.workflow_id ? { workflow_id: spec.target.workflow_id } : {}),
      ...(spec.target.tool_id ? { tool_id: spec.target.tool_id } : {}),
      ...(spec.target.tool_uuid ? { tool_uuid: spec.target.tool_uuid } : {}),
      version: spec.target.version,
    },
    serverUrl: spec.server_url,
    historyId: spec.history_id,
    inputs: spec.inputs.map((i) => ({ slot: i.slot, src: i.src, id: i.id })),
    overrides: spec.overrides.map((o) => ({
      param: o.param,
      value: o.value,
      rationale: o.rationale,
    })),
    predicate: spec.predicate,
    assertions: spec.assertions.map((a) => a.id),
  };
}

/**
 * Build the exact Galaxy HTTP endpoint and JSON body from a frozen Spec and its
 * frozen template. Reads nothing from the model; throws on unsupported shapes
 * rather than guessing.
 */
export function buildWireRequest(spec: Spec, template: unknown): BuiltWireRequest {
  const shape = templateShape(spec.target.kind, { body: template, version: spec.target.version });

  if (spec.target.kind === "workflow") {
    const workflowId = spec.target.workflow_id;
    if (!workflowId) throw new Error("workflow Spec is missing target.workflow_id");
    const inputs: Record<string, unknown> = {};
    for (const inp of spec.inputs) {
      inputs[inp.slot] = { src: inp.src, id: inp.id };
    }
    for (const ov of spec.overrides) {
      if (!shape.params.has(ov.param)) {
        throw new Error(
          `workflow override "${ov.param}" does not match a declared parameter input slot in the frozen template`,
        );
      }
      inputs[ov.param] = ov.value;
    }
    if (!/^\d+$/.test(spec.target.version)) {
      throw new Error(
        `workflow Spec has non-numeric target.version "${spec.target.version}"; Galaxy expects an integer workflow version`,
      );
    }
    const endpoint = `/api/workflows/${encodeURIComponent(workflowId)}/invocations`;
    const body: Record<string, unknown> = {
      history: `hist_id=${spec.history_id}`,
      inputs_by: "step_index",
      version: Number(spec.target.version),
      inputs,
      parameters: {},
      parameters_normalized: false,
    };
    return {
      kind: "workflow",
      endpoint,
      body,
      requestDigest: sha256Hex(canonicalJson({ endpoint, body })),
    };
  }

  const mapped = new Set(mappedOverSlots(proposalViewFromSpec(spec), shape));
  const grouped = new Map<string, Array<{ src: "hda" | "hdca" | "ldda"; id: string }>>();
  for (const inp of spec.inputs) {
    const list = grouped.get(inp.slot) ?? [];
    list.push({ src: inp.src, id: inp.id });
    grouped.set(inp.slot, list);
  }

  const inputs: Record<string, unknown> = {};
  for (const [slot, refs] of grouped) {
    if (mapped.has(slot)) {
      inputs[slot] = { batch: true, values: refs };
    } else if (refs.length > 1) {
      inputs[slot] = { values: refs };
    } else {
      inputs[slot] = refs[0];
    }
  }
  for (const ov of spec.overrides) {
    inputs[ov.param] = ov.value;
  }

  const endpoint = "/api/tools";
  if (spec.target.kind === "udt") {
    const toolUuid = spec.target.tool_uuid;
    if (!toolUuid) throw new Error("udt Spec is missing target.tool_uuid");
    const body: Record<string, unknown> = {
      history_id: spec.history_id,
      tool_uuid: toolUuid,
      tool_version: spec.target.version,
      input_format: "legacy",
      inputs,
    };
    return {
      kind: "udt",
      endpoint,
      body,
      requestDigest: sha256Hex(canonicalJson({ endpoint, body })),
      ...(spec.target.definition_digest
        ? { expectedDefinitionDigest: spec.target.definition_digest }
        : {}),
    };
  }

  const toolId = spec.target.tool_id;
  if (!toolId) throw new Error("tool Spec is missing target.tool_id");
  const body: Record<string, unknown> = {
    history_id: spec.history_id,
    tool_id: toolId,
    tool_version: spec.target.version,
    input_format: "legacy",
    inputs,
  };
  return {
    kind: "tool",
    endpoint,
    body,
    requestDigest: sha256Hex(canonicalJson({ endpoint, body })),
  };
}

export type LineageResolution =
  | { ok: true; tip: Attempt; createSibling: boolean }
  | { ok: false; reason: SubmitRefusalReason; message: string };

/**
 * Resolve a proposal's approval lineage and enforce lineage-wide exclusivity.
 * Scans ALL attempts for `proposalId` (including revoked and restored ones)
 * for unresolved `reserved` or `submission_unknown` reservations BEFORE
 * selecting the authorizing live approval, so `/revoke` -> `/approve` cannot
 * double-submit while an earlier dispatch is unresolved.
 */
export function resolveLineage(
  registry: Registry,
  serverUrl: string,
  proposalId: string,
  specRevision: string,
): LineageResolution {
  const all = attemptsForProposal(registry, proposalId);
  if (all.length === 0) {
    return {
      ok: false,
      reason: "no_such_proposal",
      message: `No approved attempt exists for ${proposalId}. Ask the user to run /approve ${proposalId}.`,
    };
  }

  for (const a of all) {
    const state = a.reservation?.state;
    if (state === "reserved") {
      return {
        ok: false,
        reason: "already_reserved",
        message: `${proposalId} (${a.attempt_id}) is already reserved for dispatch.`,
      };
    }
    if (state === "submission_unknown") {
      return {
        ok: false,
        reason: "submission_unknown",
        message: `${proposalId} (${a.attempt_id}) has an unknown submission outcome. Inspect Galaxy and run /attribute ${a.attempt_id} <job|invocation|none> <reason>.`,
      };
    }
  }

  const live = all.filter((a) => a.approval?.status === "live" && a.approval.by === "user");
  if (live.length === 0) {
    return {
      ok: false,
      reason: "not_live",
      message: `${proposalId} has no live user approval in this session. Ask the user to run /approve ${proposalId}.`,
    };
  }

  const matching = live.filter((a) => a.approval?.spec_revision === specRevision);
  if (matching.length === 0) {
    const currentRev = live[live.length - 1].approval?.spec_revision.slice(0, 12) ?? "?";
    return {
      ok: false,
      reason: "revision_mismatch",
      message: `${proposalId} spec_revision mismatch (current live approval is ${currentRev}).`,
    };
  }

  // Lineage-wide exclusivity: block if ANY attempt in this approval lineage is
  // already submitted (including a failed run, which requires a fresh user
  // go-ahead rather than silent auto-retry).
  for (const a of matching) {
    if (normalizeServerUrl(a.server_url) !== serverUrl) {
      return {
        ok: false,
        reason: "server_mismatch",
        message: `${proposalId} was approved for ${a.server_url}, not ${serverUrl}.`,
      };
    }
    if (a.reservation?.state === "submitted" || a.submission !== undefined) {
      return {
        ok: false,
        reason: "already_submitted",
        message: `${proposalId} (${a.attempt_id}) was already submitted. Re-propose or ask the user to approve a fresh run.`,
      };
    }
  }

  const tip = latestLineageAttempt(matching) ?? matching[matching.length - 1];
  if (!tip.reservation) {
    return { ok: true, tip, createSibling: false };
  }

  // Only `released` attempts remain in `matching`. Cap retries strictly.
  const releasedCount = matching.filter((a) => a.reservation?.state === "released").length;
  if (releasedCount > MAX_RELEASED_RETRIES) {
    return {
      ok: false,
      reason: "retry_limit_reached",
      message: `${proposalId} already hit the ${MAX_RELEASED_RETRIES} automatic retry limit after Galaxy refusal. Ask the user before trying again.`,
    };
  }
  return { ok: true, tip, createSibling: true };
}

/** Remaining automatic retries after `released` refusals for one live approval lineage. */
export function remainingReleasedRetries(
  registry: Registry,
  proposalId: string,
  specRevision: string,
): number {
  const releasedCount = attemptsForProposal(registry, proposalId).filter(
    (a) =>
      a.approval?.status === "live" &&
      a.approval.by === "user" &&
      a.approval.spec_revision === specRevision &&
      a.reservation?.state === "released",
  ).length;
  return Math.max(0, MAX_RELEASED_RETRIES + 1 - releasedCount);
}

/**
 * Pick the latest attempt across a set, respecting `rerun_of` parent->child
 * topology even when two attempts are minted within the same millisecond
 * (where ULID random bits are not monotonic).
 */
export function latestLineageAttempt(attempts: readonly Attempt[]): Attempt | undefined {
  if (attempts.length === 0) return undefined;
  const supersededByChild = new Set<string>();
  for (const a of attempts) {
    for (const parent of a.rerun_of ?? []) supersededByChild.add(parent);
  }
  const leaves = attempts.filter((a) => !supersededByChild.has(a.attempt_id));
  const pool = leaves.length > 0 ? leaves : [...attempts];
  const rank = (a: Attempt): number => {
    if (a.submission || a.reservation?.state === "submitted") return 3;
    if (a.reservation?.state === "submission_unknown" || a.reservation?.state === "reserved")
      return 2;
    if (a.reservation?.state === "released") return 1;
    return 0;
  };
  return [...pool].sort((a, b) => {
    const tsA = a.attempt_id.slice(0, 10);
    const tsB = b.attempt_id.slice(0, 10);
    if (tsA !== tsB) return tsA < tsB ? -1 : 1;
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    return a.attempt_id < b.attempt_id ? -1 : a.attempt_id > b.attempt_id ? 1 : 0;
  })[pool.length - 1];
}

/**
 * Atomically check approval lineage and reserve an attempt (or a bounded
 * sibling attempt after a Galaxy refusal) inside a single `store.update`
 * transaction so concurrent calls by the same writer cannot double-submit.
 */
export function reserveApprovedAttempt(
  store: RegistryStore,
  opts: {
    proposalId: string;
    specRevision: string;
    dispatchId: string;
    requestDigest: string;
    now: string;
  },
): ReserveResult {
  const pre = resolveLineage(store.snapshot(), store.serverUrl, opts.proposalId, opts.specRevision);
  if (!pre.ok) return pre;

  let outcome: ReserveResult | null = null;

  store.update((draft) => {
    const check = resolveLineage(draft, store.serverUrl, opts.proposalId, opts.specRevision);
    if (!check.ok) {
      outcome = check;
      return;
    }
    const { tip, createSibling } = check;
    const reservation: NonNullable<Attempt["reservation"]> = {
      dispatch_id: opts.dispatchId,
      reserved_at: opts.now,
      state: "reserved",
      request_digest: opts.requestDigest,
    };

    if (!createSibling) {
      draft.attempts[tip.attempt_id].reservation = reservation;
      outcome = {
        ok: true,
        attempt: structuredClone(draft.attempts[tip.attempt_id]),
        dispatchId: opts.dispatchId,
      };
      return;
    }

    const siblingId = store.newAttemptId();
    const sibling: Attempt = {
      attempt_id: siblingId,
      kind: tip.kind,
      binding: { ...tip.binding },
      server_url: tip.server_url,
      history_id: tip.history_id,
      approval: structuredClone(tip.approval),
      reservation,
      handoff_eligible: false,
      rerun_of: [tip.attempt_id],
    };
    draft.attempts[siblingId] = sibling;
    outcome = {
      ok: true,
      attempt: structuredClone(sibling),
      dispatchId: opts.dispatchId,
      rerunOf: tip.attempt_id,
    };
  });

  const resolved = outcome as ReserveResult | null;
  if (!resolved) {
    return { ok: false, reason: "not_live", message: "Reservation did not complete." };
  }
  if (resolved.ok) {
    const fresh = store.snapshot().attempts[resolved.attempt.attempt_id];
    if (fresh) return { ...resolved, attempt: fresh };
  }
  return resolved;
}

/**
 * Record the dispatch outcome on a reserved attempt, fenced by `dispatchId`
 * and `reservation.state === "reserved"`.
 */
export function finalizeSubmission(
  store: RegistryStore,
  opts: {
    attemptId: AttemptId;
    dispatchId: string;
    outcome: SubmitOutcome;
    recheck: { template_digest_ok: boolean; definition_digest_ok: boolean };
    mode: "off" | "warn" | "deny";
    now: string;
  },
): Attempt {
  store.update((draft) => {
    const attempt = draft.attempts[opts.attemptId];
    if (!attempt) throw new Error(`Unknown attempt ${opts.attemptId}`);
    if (
      !attempt.reservation ||
      attempt.reservation.state !== "reserved" ||
      attempt.reservation.dispatch_id !== opts.dispatchId
    ) {
      throw new Error(
        `Stale or invalid dispatch fence for ${opts.attemptId} (expected reserved dispatch ${opts.dispatchId})`,
      );
    }

    if (opts.outcome.kind === "refused") {
      attempt.reservation.state = "released";
      return;
    }

    if (opts.outcome.kind === "unknown") {
      attempt.reservation.state = "submission_unknown";
      return;
    }

    attempt.reservation.state = "submitted";
    const approvedVersion = attempt.approval?.spec_snapshot.target.version;
    const ranVersion = opts.outcome.ran_version;
    const partialErrors = opts.outcome.partial_errors?.filter((e) => e.trim().length > 0) ?? [];
    let checkOutcome: NonNullable<Attempt["submission"]>["check"]["outcome"];
    const diffs: Diff[] = [];

    if (ranVersion === null || approvedVersion === undefined) {
      checkOutcome = "unverified";
    } else if (ranVersion !== approvedVersion) {
      checkOutcome = "mismatch";
      diffs.push({ path: "target.version", approved: approvedVersion, observed: ranVersion });
    } else {
      checkOutcome = "conformant_by_construction";
    }

    if (partialErrors.length > 0) {
      checkOutcome = "mismatch";
      diffs.push({ path: "submission.errors", approved: [], observed: partialErrors });
    }

    attempt.submission = {
      ...(opts.outcome.invocation_id ? { invocation_id: opts.outcome.invocation_id } : {}),
      ...(opts.outcome.job_ids[0] ? { job_id: opts.outcome.job_ids[0] } : {}),
      ...(opts.outcome.job_ids.length > 0 ? { job_ids: [...opts.outcome.job_ids] } : {}),
      ...(opts.outcome.output_ids[0] ? { dataset_id: opts.outcome.output_ids[0] } : {}),
      ...(partialErrors.length > 0 ? { partial_errors: partialErrors } : {}),
      submitted_at: opts.now,
      submitted_by: "harness",
      server_verified: true,
      check: {
        outcome: checkOutcome,
        ...(diffs.length > 0 ? { diff: diffs } : {}),
        mode: opts.mode,
      },
      request_digest: opts.outcome.request_digest,
      dispatch_recheck: {
        template_digest_ok: opts.recheck.template_digest_ok,
        definition_digest_ok: opts.recheck.definition_digest_ok,
        at: opts.now,
      },
    };
  });

  return store.snapshot().attempts[opts.attemptId];
}

/**
 * Startup crash recovery: any attempt still in `reserved` from before a crash
 * or lost lock may have reached Galaxy, so promote it to `submission_unknown`.
 */
export function promoteStrandedReservations(store: RegistryStore): AttemptId[] {
  const stranded = Object.values(store.snapshot().attempts)
    .filter((a) => a.reservation?.state === "reserved")
    .map((a) => a.attempt_id)
    .sort();
  if (stranded.length === 0) return [];
  store.update((draft) => {
    for (const id of stranded) {
      const res = draft.attempts[id]?.reservation;
      if (res?.state === "reserved") res.state = "submission_unknown";
    }
  });
  return stranded;
}

function ownedJobIds(sub: NonNullable<Attempt["submission"]>): Set<string> {
  const ids = new Set<string>();
  if (sub.job_id) ids.add(sub.job_id);
  for (const jid of sub.job_ids ?? []) ids.add(jid);
  return ids;
}

function findRunOwner(
  registry: Registry,
  serverUrl: string,
  run: {
    invocation_id?: string;
    job_id?: string;
    job_ids?: readonly string[];
    dataset_id?: string;
  },
): Attempt | undefined {
  const norm = normalizeServerUrl(serverUrl);
  const queryJobs = new Set<string>();
  if (run.job_id) queryJobs.add(run.job_id);
  for (const jid of run.job_ids ?? []) queryJobs.add(jid);

  return Object.values(registry.attempts).find((a) => {
    if (normalizeServerUrl(a.server_url) !== norm || !a.submission) return false;
    if (run.invocation_id && a.submission.invocation_id === run.invocation_id) return true;
    if (queryJobs.size > 0) {
      const owned = ownedJobIds(a.submission);
      for (const q of queryJobs) if (owned.has(q)) return true;
    }
    if (
      run.dataset_id &&
      !run.invocation_id &&
      queryJobs.size === 0 &&
      a.submission.dataset_id === run.dataset_id
    ) {
      return true;
    }
    return false;
  });
}

/**
 * User-originated resolution of a `submission_unknown` attempt:
 * - `{ kind: "job" | "invocation", runId }` binds the discovered Galaxy run
 *   (refusing any runId already owned by another attempt on this server) and
 *   records a user `submission_check` exception.
 * - `{ kind: "none" }` records the user's confirmation that nothing ran on
 *   Galaxy and releases the reservation.
 */
export function attributeUnknownAttempt(
  store: RegistryStore,
  opts: {
    attemptId: AttemptId;
    resolution: { kind: "job" | "invocation"; runId: string } | { kind: "none" };
    reason: string;
    now: string;
  },
): { attempt: Attempt; exception: Exception } {
  const reason = opts.reason.trim();
  if (!reason) throw new Error("A non-empty reason is required for /attribute.");

  let createdException: Exception | null = null;

  store.update((draft) => {
    const attempt = draft.attempts[opts.attemptId];
    if (!attempt) throw new Error(`Unknown attempt ${opts.attemptId}`);
    if (attempt.reservation?.state !== "submission_unknown") {
      throw new Error(
        `Attempt ${opts.attemptId} is not in submission_unknown state (current: ${attempt.reservation?.state ?? "none"}).`,
      );
    }

    const exception: Exception = {
      id: store.newAttemptId(),
      attempt_id: attempt.attempt_id,
      spec_revision: attempt.approval?.spec_revision ?? ZERO_DIGEST,
      scope: "submission_check",
      by: "user",
      at: opts.now,
      reason,
    };

    if (opts.resolution.kind === "none") {
      attempt.reservation.state = "released";
      draft.exceptions.push(exception);
      createdException = exception;
      return;
    }

    if (!isValidRunIdToken(opts.resolution.runId)) {
      throw new Error(`Invalid run id "${opts.resolution.runId}" for /attribute.`);
    }
    const expectsInvocation = attempt.kind === "workflow";
    if (expectsInvocation && opts.resolution.kind !== "invocation") {
      throw new Error(
        `Attempt ${attempt.attempt_id} has kind "workflow" and must be attributed to an invocation, not a job.`,
      );
    }
    if (!expectsInvocation && opts.resolution.kind !== "job") {
      throw new Error(
        `Attempt ${attempt.attempt_id} has kind "${attempt.kind}" and must be attributed to a job, not an invocation.`,
      );
    }

    const runRef =
      opts.resolution.kind === "invocation"
        ? { invocation_id: opts.resolution.runId }
        : { job_id: opts.resolution.runId, job_ids: [opts.resolution.runId] };
    const existing = findRunOwner(draft, store.serverUrl, runRef);
    if (existing && existing.attempt_id !== attempt.attempt_id) {
      throw new Error(
        `Run ${opts.resolution.runId} is already owned by attempt ${existing.attempt_id} on ${store.serverUrl}.`,
      );
    }

    attempt.reservation.state = "submitted";
    attempt.submission = {
      ...runRef,
      submitted_at: attempt.reservation.reserved_at,
      submitted_by: "harness",
      server_verified: false,
      check: { outcome: "unverified", mode: "deny" },
      request_digest: attempt.reservation.request_digest ?? ZERO_DIGEST,
      dispatch_recheck: {
        template_digest_ok: true,
        definition_digest_ok: true,
        at: attempt.reservation.reserved_at,
      },
    };
    draft.exceptions.push(exception);
    createdException = exception;
  });

  const snap = store.snapshot();
  return { attempt: snap.attempts[opts.attemptId], exception: createdException! };
}

/**
 * Record an ungated raw submission (`run_tool`, `invoke_workflow`, `run_user_tool`),
 * deduplicated across all attempts by `(server_url, invocation_id | job_id)` as
 * well as `attemptId`. Never overwrites an existing attempt.
 */
export function recordUngatedAttempt(
  store: RegistryStore,
  opts: {
    attemptId: AttemptId;
    kind: AttemptKind;
    stepAnchor: string;
    historyId: string;
    run: {
      invocation_id?: string;
      job_id?: string;
      job_ids?: readonly string[];
      dataset_id?: string;
    };
    requestDigest: string;
    now: string;
  },
): { attempt: Attempt; created: boolean } {
  const existingSnap = store.snapshot();
  const byId = existingSnap.attempts[opts.attemptId];
  if (byId) return { attempt: byId, created: false };
  const byRun = findRunOwner(existingSnap, store.serverUrl, opts.run);
  if (byRun) return { attempt: byRun, created: false };

  let created = false;
  let winnerId = opts.attemptId;
  const jobIds =
    opts.run.job_ids && opts.run.job_ids.length > 0
      ? [...opts.run.job_ids]
      : opts.run.job_id
        ? [opts.run.job_id]
        : undefined;

  store.update((draft) => {
    if (draft.attempts[opts.attemptId]) {
      winnerId = opts.attemptId;
      return;
    }
    const owner = findRunOwner(draft, store.serverUrl, opts.run);
    if (owner) {
      winnerId = owner.attempt_id;
      return;
    }
    draft.attempts[opts.attemptId] = {
      attempt_id: opts.attemptId,
      kind: opts.kind,
      binding: { step_anchor: opts.stepAnchor, bound_at: opts.now },
      server_url: store.serverUrl,
      history_id: opts.historyId,
      submission: {
        ...(opts.run.invocation_id ? { invocation_id: opts.run.invocation_id } : {}),
        ...(opts.run.job_id
          ? { job_id: opts.run.job_id }
          : jobIds?.[0]
            ? { job_id: jobIds[0] }
            : {}),
        ...(jobIds ? { job_ids: jobIds } : {}),
        ...(opts.run.dataset_id ? { dataset_id: opts.run.dataset_id } : {}),
        submitted_at: opts.now,
        submitted_by: "agent",
        server_verified: true,
        check: { outcome: "unchecked", mode: "deny" },
        request_digest: opts.requestDigest,
        dispatch_recheck: {
          template_digest_ok: false,
          definition_digest_ok: false,
          at: opts.now,
        },
      },
      handoff_eligible: false,
    };
    created = true;
  });

  return { attempt: store.snapshot().attempts[winnerId], created };
}

/** Deterministic factual run receipt -- no LLM prose, missing fields print `unknown`. */
export function formatRunReceipt(
  attempt: Attempt,
  opts: { plain?: boolean; jobIds?: readonly string[]; outputIds?: readonly string[] } = {},
): string {
  const spec = attempt.approval?.spec_snapshot;
  const unverifiedSuffix =
    attempt.submission?.check.outcome === "unverified" ? " (version unverified)" : "";
  const targetStr = spec
    ? `${spec.target.tool_id ?? spec.target.workflow_id ?? spec.target.tool_uuid ?? "unknown"} @ ${spec.target.version}${unverifiedSuffix}`
    : `${attempt.kind} (unapproved)`;
  const jobList =
    opts.jobIds && opts.jobIds.length > 0
      ? opts.jobIds
      : attempt.submission?.job_ids && attempt.submission.job_ids.length > 0
        ? attempt.submission.job_ids
        : attempt.submission?.job_id
          ? [attempt.submission.job_id]
          : [];
  const jobs = jobList.length > 0 ? jobList.join(", ") : undefined;
  const outputs =
    opts.outputIds && opts.outputIds.length > 0
      ? opts.outputIds.join(", ")
      : (attempt.submission?.dataset_id ?? undefined);
  const runSummary =
    attempt.submission?.invocation_id ??
    jobs ??
    (attempt.reservation?.state === "submission_unknown"
      ? "unknown (submission_unknown)"
      : "unknown");

  const rows: Array<[string, string]> = [
    ["Attempt", attempt.attempt_id],
    ["Proposal", attempt.approval?.proposal_id ?? "none (ungated)"],
    ["Step", attempt.binding.step_anchor],
    ["Target", targetStr],
    ["History", attempt.history_id],
    ["Server", attempt.server_url],
    ["Run", runSummary],
  ];
  if (attempt.submission?.invocation_id && jobs) rows.push(["Jobs", jobs]);
  rows.push(["Outputs", outputs ?? "unknown"]);

  if (spec) {
    for (const inp of spec.inputs) {
      rows.push([`input ${inp.slot}`, `${inp.src} ${inp.id}`]);
    }
    for (const ov of spec.overrides) {
      rows.push([`param ${ov.param}`, `${canonicalJson(ov.value)} -- ${ov.rationale}`]);
    }
  }

  rows.push([
    "Check",
    attempt.submission?.check.outcome ?? attempt.reservation?.state ?? "unknown",
  ]);
  if (attempt.submission?.check.diff && attempt.submission.check.diff.length > 0) {
    rows.push([
      "Diff",
      attempt.submission.check.diff
        .map(
          (d) =>
            `${d.path}: approved=${canonicalJson(d.approved)} observed=${canonicalJson(d.observed)}`,
        )
        .join("; "),
    ]);
  }
  rows.push([
    "spec_revision",
    attempt.approval?.spec_revision ? attempt.approval.spec_revision.slice(0, 12) : "none",
  ]);
  const reqDigest = attempt.submission?.request_digest ?? attempt.reservation?.request_digest;
  rows.push(["request_digest", reqDigest ? reqDigest.slice(0, 12) : "unknown"]);

  return formatKeyValueTable(rows, opts.plain === true);
}
