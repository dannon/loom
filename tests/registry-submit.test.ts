import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RegistryStore,
  canonicalJson,
  sha256Hex,
  type Attempt,
  type Spec,
} from "../extensions/orbit/registry";
import {
  approveProposal,
  revokeProposal,
  type Proposal,
} from "../extensions/orbit/registry-proposal";
import {
  MAX_RELEASED_RETRIES,
  attributeUnknownAttempt,
  buildWireRequest,
  finalizeSubmission,
  formatRunReceipt,
  promoteStrandedReservations,
  recordUngatedAttempt,
  reserveApprovedAttempt,
} from "../extensions/orbit/registry-submit";

const SERVER = "https://usegalaxy.org";
const HISTORY = "0123456789abcdef";
const HDA_1 = "aaaaaaaaaaaaaaaa";
const HDCA_1 = "bbbbbbbbbbbbbbbb";
const NOW = "2026-12-05T22:00:00.000Z";

const TOOL_TEMPLATE = {
  id: "toolshed.g2.bx.psu.edu/repos/iuc/fastp/fastp/0.23.4+galaxy0",
  version: "0.23.4+galaxy0",
  inputs: [
    { name: "reads", type: "data", format: ["fastqsanger"], optional: false },
    {
      name: "filter_options",
      type: "section",
      inputs: [{ name: "qualified_quality_phred", type: "integer", value: 15 }],
    },
    {
      name: "mode",
      type: "conditional",
      test_param: { name: "choice", type: "select", value: "single" },
      cases: [
        {
          value: "single",
          inputs: [{ name: "trim", type: "integer", value: 0 }],
        },
      ],
    },
  ],
};

const WORKFLOW_TEMPLATE = {
  workflow: { id: "wf1234567890abcd", version: 3, name: "RNA-seq" },
  slots: [
    { step_index: 0, label: "Reads", input_type: "data_collection", optional: false },
    { step_index: 1, label: "MinQual", input_type: "parameter", optional: false },
  ],
};

const UDT_TEMPLATE = {
  id: "udt-1",
  uuid: "11111111-2222-3333-4444-555555555555",
  tool_id: "my_custom_tool",
  representation: {
    class: "GalaxyUserTool",
    version: "1.0.0",
    inputs: [{ name: "infile", type: "data", format: ["tabular"], optional: false }],
  },
};

const dirs: string[] = [];

function makeStore(serverUrl = SERVER): RegistryStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-reg-submit-"));
  dirs.push(dir);
  const store = new RegistryStore({
    analysisDir: dir,
    serverUrl,
    sessionId: "sess-1",
    fs,
    clock: () => Date.parse(NOW),
  });
  store.open();
  return store;
}

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    proposalId: "prop-abc123",
    stepAnchor: "plan-a-step-1",
    label: "QC trim",
    target: {
      kind: "tool",
      tool_id: TOOL_TEMPLATE.id,
      version: TOOL_TEMPLATE.version,
    },
    serverUrl: SERVER,
    historyId: HISTORY,
    inputs: [{ slot: "reads", src: "hda", id: HDA_1 }],
    overrides: [
      {
        param: "filter_options|qualified_quality_phred",
        value: 20,
        rationale: "Trim low-quality bases",
      },
    ],
    predicate: { kind: "exists_with_ext", ext: "fastqsanger" },
    assertions: [],
    ...overrides,
  };
}

function approveInStore(
  store: RegistryStore,
  proposal: Proposal = makeProposal(),
  snapshot: { body: unknown; version: string } = {
    body: TOOL_TEMPLATE,
    version: TOOL_TEMPLATE.version,
  },
) {
  const res = approveProposal(store, {
    proposal,
    snapshot,
    assertionDefinitions: new Map(),
    now: NOW,
  });
  if (!res.ok) throw new Error(`approve failed: ${res.problems.join(", ")}`);
  return res;
}

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("buildWireRequest", () => {
  it("builds a golden tool POST /api/tools payload with legacy format and mapped hdca batching", () => {
    const store = makeStore();
    const proposal = makeProposal({
      inputs: [{ slot: "reads", src: "hdca", id: HDCA_1 }],
      overrides: [
        { param: "filter_options|qualified_quality_phred", value: 25, rationale: "strict QC" },
        { param: "mode|choice", value: "single", rationale: "single-end" },
        { param: "mode|trim", value: 5, rationale: "trim 5bp" },
      ],
    });
    const approved = approveInStore(store, proposal);
    const wire = buildWireRequest(approved.spec, TOOL_TEMPLATE);

    expect(wire.kind).toBe("tool");
    expect(wire.endpoint).toBe("/api/tools");
    expect(wire.body).toEqual({
      history_id: HISTORY,
      tool_id: TOOL_TEMPLATE.id,
      tool_version: TOOL_TEMPLATE.version,
      input_format: "legacy",
      inputs: {
        reads: { batch: true, values: [{ src: "hdca", id: HDCA_1 }] },
        "filter_options|qualified_quality_phred": 25,
        "mode|choice": "single",
        "mode|trim": 5,
      },
    });
    expect(wire.requestDigest).toBe(
      sha256Hex(canonicalJson({ endpoint: wire.endpoint, body: wire.body })),
    );
  });

  it("builds a golden workflow invocation payload keyed by step_index", () => {
    const store = makeStore();
    const proposal = makeProposal({
      target: { kind: "workflow", workflow_id: "wf1234567890abcd", version: "3" },
      inputs: [{ slot: "0", src: "hdca", id: HDCA_1 }],
      overrides: [{ param: "1", value: 30, rationale: "min quality 30" }],
    });
    const approved = approveInStore(store, proposal, { body: WORKFLOW_TEMPLATE, version: "3" });
    const wire = buildWireRequest(approved.spec, WORKFLOW_TEMPLATE);

    expect(wire.kind).toBe("workflow");
    expect(wire.endpoint).toBe("/api/workflows/wf1234567890abcd/invocations");
    expect(wire.body).toEqual({
      history: `hist_id=${HISTORY}`,
      inputs_by: "step_index",
      version: 3,
      inputs: {
        "0": { src: "hdca", id: HDCA_1 },
        "1": 30,
      },
      parameters: {},
      parameters_normalized: false,
    });
    expect(wire.requestDigest).toBe(
      sha256Hex(canonicalJson({ endpoint: wire.endpoint, body: wire.body })),
    );
  });

  it("refuses unmapped workflow override parameters instead of guessing", () => {
    const spec: Spec = {
      target: { kind: "workflow", workflow_id: "wf1234567890abcd", version: "3" },
      server_url: SERVER,
      history_id: HISTORY,
      inputs: [{ slot: "0", src: "hdca", id: HDCA_1, required: true }],
      overrides: [{ param: "unknown_step_param", value: 1, rationale: "bad" }],
      template_ref: { digest: "a".repeat(64), fetched_at: NOW, version: "3" },
      predicate: { kind: "manual" },
      assertions: [],
    };
    expect(() => buildWireRequest(spec, WORKFLOW_TEMPLATE)).toThrow(/unknown_step_param/i);
  });

  it("builds a golden UDT POST /api/tools payload carrying tool_uuid and expectedDefinitionDigest", () => {
    const store = makeStore();
    const proposal = makeProposal({
      target: { kind: "udt", tool_uuid: UDT_TEMPLATE.uuid, version: "1.0.0" },
      inputs: [{ slot: "infile", src: "hda", id: HDA_1 }],
      overrides: [],
    });
    const approved = approveInStore(store, proposal, { body: UDT_TEMPLATE, version: "1.0.0" });
    const wire = buildWireRequest(approved.spec, UDT_TEMPLATE);

    expect(wire.kind).toBe("udt");
    expect(wire.endpoint).toBe("/api/tools");
    expect(wire.body).toEqual({
      history_id: HISTORY,
      tool_uuid: UDT_TEMPLATE.uuid,
      tool_version: "1.0.0",
      input_format: "legacy",
      inputs: {
        infile: { src: "hda", id: HDA_1 },
      },
    });
    expect(wire.expectedDefinitionDigest).toBe(approved.spec.target.definition_digest);
  });
});

describe("reserveApprovedAttempt & finalizeSubmission", () => {
  const reqDigest = "d".repeat(64);

  it("refuses unknown, revoked, restored, and revision-mismatched proposals", () => {
    const store = makeStore();
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-missing",
        specRevision: "a".repeat(64),
        dispatchId: "disp-1",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "no_such_proposal" });

    const approved = approveInStore(store);
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-abc123",
        specRevision: "b".repeat(64),
        dispatchId: "disp-1",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "revision_mismatch" });

    revokeProposal(store, "prop-abc123");
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-abc123",
        specRevision: approved.specRevision,
        dispatchId: "disp-1",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "not_live" });
  });

  it("atomically reserves, blocks concurrent double-submit, and fences finalization by dispatchId", () => {
    const store = makeStore();
    const approved = approveInStore(store);

    const r1 = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-1",
      requestDigest: reqDigest,
      now: NOW,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.attempt.reservation).toEqual({
      dispatch_id: "disp-1",
      reserved_at: NOW,
      state: "reserved",
      request_digest: reqDigest,
    });

    // Review Focus #2: second reservation must be refused while reserved.
    const r2 = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-2",
      requestDigest: reqDigest,
      now: NOW,
    });
    expect(r2).toMatchObject({ ok: false, reason: "already_reserved" });

    // Stale/wrong dispatchId cannot finalize.
    expect(() =>
      finalizeSubmission(store, {
        attemptId: r1.attempt.attempt_id,
        dispatchId: "disp-wrong",
        outcome: {
          kind: "accepted",
          job_ids: ["job1"],
          output_ids: ["out1"],
          ran_version: TOOL_TEMPLATE.version,
          request_digest: reqDigest,
        },
        recheck: { template_digest_ok: true, definition_digest_ok: true },
        mode: "deny",
        now: NOW,
      }),
    ).toThrow(/dispatch/i);

    const finalized = finalizeSubmission(store, {
      attemptId: r1.attempt.attempt_id,
      dispatchId: "disp-1",
      outcome: {
        kind: "accepted",
        job_ids: ["job1"],
        output_ids: ["out1"],
        ran_version: TOOL_TEMPLATE.version,
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    expect(finalized.reservation?.state).toBe("submitted");
    expect(finalized.submission?.submitted_by).toBe("harness");
    expect(finalized.submission?.server_verified).toBe(true);
    expect(finalized.submission?.check.outcome).toBe("conformant_by_construction");

    // Once submitted, another reserve is refused.
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-abc123",
        specRevision: approved.specRevision,
        dispatchId: "disp-3",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "already_submitted" });
  });

  it("Review Focus #1: marks silent version downgrade as mismatch and null ran_version as unverified", () => {
    const store = makeStore();
    const a1 = approveInStore(store, makeProposal({ proposalId: "prop-ver111" }));
    const r1 = reserveApprovedAttempt(store, {
      proposalId: "prop-ver111",
      specRevision: a1.specRevision,
      dispatchId: "disp-v1",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r1.ok) throw new Error("expected ok");
    const downgraded = finalizeSubmission(store, {
      attemptId: r1.attempt.attempt_id,
      dispatchId: "disp-v1",
      outcome: {
        kind: "accepted",
        job_ids: ["job-v1"],
        output_ids: ["out-v1"],
        ran_version: "0.24.0+galaxy0",
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    expect(downgraded.submission?.check.outcome).toBe("mismatch");
    expect(downgraded.submission?.check.diff).toEqual([
      {
        path: "target.version",
        approved: TOOL_TEMPLATE.version,
        observed: "0.24.0+galaxy0",
      },
    ]);
    expect(downgraded.handoff_eligible).toBe(false);

    const a2 = approveInStore(store, makeProposal({ proposalId: "prop-ver222" }));
    const r2 = reserveApprovedAttempt(store, {
      proposalId: "prop-ver222",
      specRevision: a2.specRevision,
      dispatchId: "disp-v2",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r2.ok) throw new Error("expected ok");
    const unverified = finalizeSubmission(store, {
      attemptId: r2.attempt.attempt_id,
      dispatchId: "disp-v2",
      outcome: {
        kind: "accepted",
        job_ids: ["job-v2"],
        output_ids: ["out-v2"],
        ran_version: null,
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    expect(unverified.submission?.check.outcome).toBe("unverified");
    expect(unverified.handoff_eligible).toBe(false);
  });

  it("Review Focus #3: allows bounded retry on released ONLY, caps at MAX_RELEASED_RETRIES, and never auto-retries failed", () => {
    const store = makeStore();
    const approved = approveInStore(store);

    const r1 = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-1",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r1.ok) throw new Error("expected ok");
    finalizeSubmission(store, {
      attemptId: r1.attempt.attempt_id,
      dispatchId: "disp-1",
      outcome: { kind: "refused", reason: "400 bad request" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    // Retry #1 after released succeeds on a fresh sibling attempt.
    expect(MAX_RELEASED_RETRIES).toBe(1);
    const r2 = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-2",
      requestDigest: reqDigest,
      now: NOW,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.rerunOf).toBe(r1.attempt.attempt_id);
    expect(r2.attempt.attempt_id).not.toBe(r1.attempt.attempt_id);
    expect(r2.attempt.rerun_of).toEqual([r1.attempt.attempt_id]);
    expect(r2.attempt.approval?.by).toBe("user");
    expect(r2.attempt.approval?.at).toBe(NOW);

    // Second refusal hits MAX_RELEASED_RETRIES cap.
    finalizeSubmission(store, {
      attemptId: r2.attempt.attempt_id,
      dispatchId: "disp-2",
      outcome: { kind: "refused", reason: "400 again" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-abc123",
        specRevision: approved.specRevision,
        dispatchId: "disp-3",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "retry_limit_reached" });

    // Revoking invalidates every sibling in the lineage.
    const revoked = revokeProposal(store, "prop-abc123");
    expect(revoked).toContain(r1.attempt.attempt_id);
    expect(revoked).toContain(r2.attempt.attempt_id);

    // Failed submitted run is NEVER auto-retried.
    const store2 = makeStore();
    const ap2 = approveInStore(store2, makeProposal({ proposalId: "prop-fail11" }));
    const f1 = reserveApprovedAttempt(store2, {
      proposalId: "prop-fail11",
      specRevision: ap2.specRevision,
      dispatchId: "disp-f1",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!f1.ok) throw new Error("expected ok");
    finalizeSubmission(store2, {
      attemptId: f1.attempt.attempt_id,
      dispatchId: "disp-f1",
      outcome: {
        kind: "accepted",
        job_ids: ["job-fail"],
        output_ids: [],
        ran_version: TOOL_TEMPLATE.version,
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    store2.update((draft) => {
      draft.attempts[f1.attempt.attempt_id].evaluation = {
        execution: "failed",
        conformity: "conformant",
        predicate_result: "fail",
        assertions: {},
        integrity: "ok",
        authority: "established",
        evaluated_at: NOW,
      };
    });
    expect(
      reserveApprovedAttempt(store2, {
        proposalId: "prop-fail11",
        specRevision: ap2.specRevision,
        dispatchId: "disp-f2",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "already_submitted" });
  });

  it("Review Focus #2: promotes stranded reserved to submission_unknown and handles /attribute run and none exits", () => {
    const store = makeStore();
    const approved = approveInStore(store);
    const r = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-crash",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r.ok) throw new Error("expected ok");

    // Simulate startup recovery of a stranded `reserved` attempt.
    const promoted = promoteStrandedReservations(store);
    expect(promoted).toEqual([r.attempt.attempt_id]);
    expect(store.snapshot().attempts[r.attempt.attempt_id].reservation?.state).toBe(
      "submission_unknown",
    );

    // Retry is blocked while submission_unknown.
    expect(
      reserveApprovedAttempt(store, {
        proposalId: "prop-abc123",
        specRevision: approved.specRevision,
        dispatchId: "disp-retry",
        requestDigest: reqDigest,
        now: NOW,
      }),
    ).toMatchObject({ ok: false, reason: "submission_unknown" });

    // Confirming "nothing ran" releases the reservation with a user exception.
    const noneRes = attributeUnknownAttempt(store, {
      attemptId: r.attempt.attempt_id,
      resolution: { kind: "none" },
      reason: "checked history, no job created",
      now: NOW,
    });
    expect(noneRes.attempt.reservation?.state).toBe("released");
    expect(noneRes.exception.scope).toBe("submission_check");
    expect(noneRes.exception.by).toBe("user");

    // Now test attributing to a real job id (and rejecting duplicate ownership).
    const r2 = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-unk2",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r2.ok) throw new Error("expected ok");
    finalizeSubmission(store, {
      attemptId: r2.attempt.attempt_id,
      dispatchId: "disp-unk2",
      outcome: { kind: "unknown", detail: "504 gateway timeout" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    const attr = attributeUnknownAttempt(store, {
      attemptId: r2.attempt.attempt_id,
      resolution: { kind: "job", runId: "job-found-123" },
      reason: "found job in history",
      now: NOW,
    });
    expect(attr.attempt.submission?.job_id).toBe("job-found-123");
    expect(attr.attempt.submission?.request_digest).toBe(reqDigest);
    expect(attr.attempt.submission?.server_verified).toBe(false);
    expect(attr.attempt.submission?.check.outcome).toBe("unverified");

    // Another unknown attempt cannot attribute the same job id on this server.
    const apOther = approveInStore(store, makeProposal({ proposalId: "prop-other1" }));
    const r3 = reserveApprovedAttempt(store, {
      proposalId: "prop-other1",
      specRevision: apOther.specRevision,
      dispatchId: "disp-unk3",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r3.ok) throw new Error("expected ok");
    finalizeSubmission(store, {
      attemptId: r3.attempt.attempt_id,
      dispatchId: "disp-unk3",
      outcome: { kind: "unknown", detail: "timeout" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });
    expect(() =>
      attributeUnknownAttempt(store, {
        attemptId: r3.attempt.attempt_id,
        resolution: { kind: "job", runId: "job-found-123" },
        reason: "duplicate",
        now: NOW,
      }),
    ).toThrow(/already owned/i);
  });
});

describe("recordUngatedAttempt & formatRunReceipt", () => {
  const reqDigest = "e".repeat(64);

  it("Review Focus #4: deduplicates ungated capture by server-scoped run id, never overwriting loom_submit", () => {
    const store = makeStore();
    const approved = approveInStore(store);
    const r = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-1",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r.ok) throw new Error("expected ok");
    finalizeSubmission(store, {
      attemptId: r.attempt.attempt_id,
      dispatchId: "disp-1",
      outcome: {
        kind: "accepted",
        job_ids: ["job-owned-1"],
        output_ids: ["out-1"],
        ran_version: TOOL_TEMPLATE.version,
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    // Capture mints a different ULID for the same job_id -> must dedupe, not overwrite.
    const dup = recordUngatedAttempt(store, {
      attemptId: store.newAttemptId(),
      kind: "tool",
      stepAnchor: "plan-a-step-1",
      historyId: HISTORY,
      run: { job_id: "job-owned-1" },
      requestDigest: "f".repeat(64),
      now: NOW,
    });
    expect(dup.created).toBe(false);
    expect(dup.attempt.attempt_id).toBe(r.attempt.attempt_id);
    expect(dup.attempt.submission?.check.outcome).toBe("conformant_by_construction");

    // A brand-new raw job_id creates an unchecked agent attempt.
    const rawId = store.newAttemptId();
    const raw = recordUngatedAttempt(store, {
      attemptId: rawId,
      kind: "tool",
      stepAnchor: "plan-a-step-2",
      historyId: HISTORY,
      run: { job_id: "job-raw-99" },
      requestDigest: "f".repeat(64),
      now: NOW,
    });
    expect(raw.created).toBe(true);
    expect(raw.attempt.submission?.submitted_by).toBe("agent");
    expect(raw.attempt.submission?.check.outcome).toBe("unchecked");
    expect(raw.attempt.handoff_eligible).toBe(false);
  });

  it("formats a deterministic factual run receipt including plural jobIds and outputIds", () => {
    const store = makeStore();
    const approved = approveInStore(store);
    const r = reserveApprovedAttempt(store, {
      proposalId: "prop-abc123",
      specRevision: approved.specRevision,
      dispatchId: "disp-1",
      requestDigest: reqDigest,
      now: NOW,
    });
    if (!r.ok) throw new Error("expected ok");
    const done: Attempt = finalizeSubmission(store, {
      attemptId: r.attempt.attempt_id,
      dispatchId: "disp-1",
      outcome: {
        kind: "accepted",
        job_ids: ["job-1", "job-2"],
        output_ids: ["out-1", "out-2"],
        ran_version: TOOL_TEMPLATE.version,
        request_digest: reqDigest,
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    const receipt = formatRunReceipt(done, {
      plain: true,
      jobIds: ["job-1", "job-2"],
      outputIds: ["out-1", "out-2"],
    });
    expect(receipt).toContain(done.attempt_id);
    expect(receipt).toContain("prop-abc123");
    expect(receipt).toContain(TOOL_TEMPLATE.version);
    expect(receipt).toContain("job-1, job-2");
    expect(receipt).toContain("out-1, out-2");
    expect(receipt).toContain("conformant_by_construction");
    expect(receipt).toContain(approved.specRevision.slice(0, 12));
    expect(receipt).toContain(reqDigest.slice(0, 12));
  });
});

describe("self-review regression guards", () => {
  it("persists plural job_ids and partial_errors atomically in submission and dedupes secondary job_ids", () => {
    const store = makeStore();
    const approved = approveInStore(store, makeProposal({ proposalId: "prop-partial" }));
    const reqDigest = "d".repeat(64);
    const res = reserveApprovedAttempt(store, {
      proposalId: "prop-partial",
      specRevision: approved.specRevision,
      dispatchId: "d-p1",
      requestDigest: reqDigest,
      now: NOW,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const fin = finalizeSubmission(store, {
      attemptId: res.attempt.attempt_id,
      dispatchId: "d-p1",
      outcome: {
        kind: "accepted",
        job_ids: ["job-p1", "job-p2"],
        output_ids: ["out-p1"],
        ran_version: TOOL_TEMPLATE.version,
        request_digest: reqDigest,
        partial_errors: ["element 3 failed validation"],
      },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    expect(fin.submission?.job_ids).toEqual(["job-p1", "job-p2"]);
    expect(fin.submission?.partial_errors).toEqual(["element 3 failed validation"]);
    expect(fin.submission?.check.outcome).toBe("mismatch");
    expect(fin.handoff_eligible).toBe(false);

    const dup = recordUngatedAttempt(store, {
      attemptId: store.newAttemptId(),
      kind: "tool",
      stepAnchor: "step-1",
      historyId: HISTORY,
      run: { job_id: "job-p2", job_ids: ["job-p2"] },
      requestDigest: "e".repeat(64),
      now: NOW,
    });
    expect(dup.created).toBe(false);
    expect(dup.attempt.attempt_id).toBe(fin.attempt_id);
  });

  it("blocks new reservations while a revoked prior attempt is still submission_unknown", () => {
    const store = makeStore();
    const approved = approveInStore(store, makeProposal({ proposalId: "prop-rev-unk" }));
    const r1 = reserveApprovedAttempt(store, {
      proposalId: "prop-rev-unk",
      specRevision: approved.specRevision,
      dispatchId: "d-unk",
      requestDigest: "c".repeat(64),
      now: NOW,
    });
    expect(r1.ok).toBe(true);
    finalizeSubmission(store, {
      attemptId: approved.attemptId,
      dispatchId: "d-unk",
      outcome: { kind: "unknown", detail: "timeout" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    store.update((draft) => {
      draft.attempts[approved.attemptId].approval!.status = "revoked";
      const freshId = store.newAttemptId();
      draft.attempts[freshId] = {
        ...structuredClone(draft.attempts[approved.attemptId]),
        attempt_id: freshId,
        approval: {
          ...structuredClone(draft.attempts[approved.attemptId].approval!),
          status: "live",
        },
        reservation: undefined,
      };
    });

    const blocked = reserveApprovedAttempt(store, {
      proposalId: "prop-rev-unk",
      specRevision: approved.specRevision,
      dispatchId: "d-dup",
      requestDigest: "c".repeat(64),
      now: NOW,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("submission_unknown");
  });

  it("rejects invalid runId tokens and kind mismatches in attributeUnknownAttempt, and refuses restored approvals", () => {
    const store = makeStore();
    const approved = approveInStore(store, makeProposal({ proposalId: "prop-attr-sec" }));
    reserveApprovedAttempt(store, {
      proposalId: "prop-attr-sec",
      specRevision: approved.specRevision,
      dispatchId: "d-sec",
      requestDigest: "c".repeat(64),
      now: NOW,
    });
    finalizeSubmission(store, {
      attemptId: approved.attemptId,
      dispatchId: "d-sec",
      outcome: { kind: "unknown", detail: "timeout" },
      recheck: { template_digest_ok: true, definition_digest_ok: true },
      mode: "deny",
      now: NOW,
    });

    expect(() =>
      attributeUnknownAttempt(store, {
        attemptId: approved.attemptId,
        resolution: { kind: "job", runId: "bad\nid" },
        reason: "newline injection",
        now: NOW,
      }),
    ).toThrow(/invalid/i);

    expect(() =>
      attributeUnknownAttempt(store, {
        attemptId: approved.attemptId,
        resolution: { kind: "invocation", runId: "inv-wrong-kind" },
        reason: "wrong kind for tool attempt",
        now: NOW,
      }),
    ).toThrow(/kind/i);

    const restored = approveInStore(store, makeProposal({ proposalId: "prop-restored" }));
    store.update((draft) => {
      draft.attempts[restored.attemptId].approval!.status = "restored";
      draft.attempts[restored.attemptId].approval!.by = "restored";
    });
    const resRestored = reserveApprovedAttempt(store, {
      proposalId: "prop-restored",
      specRevision: restored.specRevision,
      dispatchId: "d-r",
      requestDigest: "a".repeat(64),
      now: NOW,
    });
    expect(resRestored.ok).toBe(false);
    if (!resRestored.ok) expect(resRestored.reason).toBe("not_live");
  });
});
