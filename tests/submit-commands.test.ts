import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveCommand,
  approvedRunPrompt,
  noteProposalBinding,
  propose,
  registerProposalCommands,
  revokeCommand,
  type ProposeParams,
} from "../extensions/orbit/proposal-commands";
import {
  handleSubmissionResult,
  resetSubmissionCapture,
} from "../extensions/orbit/galaxy-submission-capture";
import { evaluateAttempt } from "../extensions/orbit/registry-evaluation";
import { setNotebookPath } from "../extensions/orbit/state";
import {
  attributeCommand,
  executeLoomSubmit,
  receiptCommand,
  registerSubmitCommands,
  type SubmitDeps,
} from "../extensions/orbit/submit-commands";
import * as notebookWriter from "../extensions/orbit/notebook-writer";
import { findJobBlocks } from "../extensions/orbit/galaxy-job-block";
import { findInvocationBlocks } from "../extensions/orbit/notebook-writer";
import { readAttemptRecord } from "../extensions/orbit/galaxy-provenance";
import {
  gatherRunFacts,
  evaluateRegistryAttempts,
  resetRegistryEvaluator,
} from "../extensions/orbit/registry-evaluator";
import {
  closeSessionRegistry,
  openSessionRegistry,
  type SessionRegistry,
} from "../extensions/orbit/registry-runtime";
import {
  canonicalJson,
  specRevision,
  type Attempt,
  type Registry,
} from "../extensions/orbit/registry";
import { liveApproval } from "../extensions/orbit/registry-proposal";
import type {
  SubmitOutcome,
  Submitter,
  TemplateSnapshot,
} from "../extensions/orbit/registry-submitter";
import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { createGalaxySubmitter } from "../extensions/orbit/galaxy-submitter";
import { GalaxyApiError } from "../extensions/orbit/galaxy-api";
import { buildWireRequest } from "../extensions/orbit/registry-submit";
import { SERVER, makeSpec, tmpAnalysisDir } from "./registry-fixtures";
import {
  TOOL_ID,
  TOOL_SNAPSHOT,
  WORKFLOW_SNAPSHOT,
  UDT_UUID,
  UDT_SNAPSHOT,
} from "./registry-proposal-fixtures";

const WORKFLOW_ID = "f2db41e1fa331b3e";

const NOTEBOOK =
  "# Analysis\n\n## Plan A: QC [remote]\n\n- [ ] 1. **Trim** {#plan-a-step-1} -- fastp\n- [ ] 2. **Align** {#plan-a-step-2}\n";

let dir: string;
let nb: string;
let session: SessionRegistry | null;
let snapshot: TemplateSnapshot;
let rnd: number;
let dispatchSeq: number;

function activity(): Array<{ kind: string; source: string; payload: Record<string, any> }> {
  const file = path.join(dir, "activity.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function makeDeps(submitter: Submitter, over: Partial<SubmitDeps> = {}): SubmitDeps {
  return {
    registry: () => session,
    notebookPath: () => nb,
    galaxyUrl: () => SERVER,
    historyId: () => "df8fe5ddadbf3ab1",
    fetcher: () => async () => snapshot,
    now: () => "2026-12-05T22:00:00.000Z",
    random: (n) => new Uint8Array(n).fill(rnd++),
    submitter: () => submitter,
    newDispatchId: () => `dispatch-${++dispatchSeq}`,
    ...over,
  };
}

function toolParams(over: Partial<ProposeParams> = {}): ProposeParams {
  return {
    step_anchor: "plan-a-step-1",
    label: "Trim reads",
    target: { kind: "tool", id: TOOL_ID },
    inputs: [{ slot: "reads", src: "hda", id: "4b6e2f1a9c3d5e70" }],
    overrides: [{ param: "threads", value: 4, rationale: "four cores" }],
    predicate: { kind: "exists_with_ext", ext: "fastqsanger" },
    ...over,
  };
}

async function proposeAndApprove(
  deps: SubmitDeps,
  p: ProposeParams = toolParams(),
): Promise<{ proposalId: string; specRevision: string; attemptId: string }> {
  const prop = await propose(deps, p);
  if (!prop.ok) throw new Error(prop.problems.join("; "));
  const approved = await approveCommand(deps, `${prop.proposal.proposalId} --yes`);
  if (!approved.approved || !approved.specRevision) {
    throw new Error(`Expected approval with specRevision, got: ${JSON.stringify(approved)}`);
  }
  const live = liveApproval(session!.store.snapshot(), prop.proposal.proposalId)!;
  return {
    proposalId: prop.proposal.proposalId,
    specRevision: approved.specRevision,
    attemptId: live.attempt_id,
  };
}

beforeEach(() => {
  dir = tmpAnalysisDir();
  nb = path.join(dir, "notebook.md");
  fs.writeFileSync(nb, NOTEBOOK);
  snapshot = TOOL_SNAPSHOT;
  rnd = 1;
  dispatchSeq = 0;
  resetRegistryEvaluator();
  session = openSessionRegistry({
    analysisDir: dir,
    sessionId: "s-submit",
    serverUrl: SERVER,
    heartbeatMs: null,
  }).session;
});

afterEach(async () => {
  await notebookWriter.withNotebookLock(nb, async () => {});
  vi.restoreAllMocks();
  closeSessionRegistry();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

describe("loom_submit happy paths", () => {
  it("submits an approved tool once, persists registry first, writes notebook + provenance, and returns factual receipt", async () => {
    const fetchTemplate = vi.fn(async () => snapshot);
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => {
      const wire = buildWireRequest(spec, tmpl);
      return {
        kind: "accepted",
        job_ids: ["job-tool-001"],
        output_ids: ["out-ds-001"],
        ran_version: TOOL_SNAPSHOT.version,
        request_digest: wire.requestDigest,
      };
    });
    const deps = makeDeps({ fetchTemplate, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(true);
    expect(fetchTemplate).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);

    const attempt = session!.store.snapshot().attempts[attemptId];
    expect(attempt.reservation?.state).toBe("submitted");
    expect(attempt.submission?.job_id).toBe("job-tool-001");
    expect(attempt.submission?.check.outcome).toBe("conformant_by_construction");
    expect(attempt.submission?.dispatch_recheck.template_digest_ok).toBe(true);
    expect(attempt.submission?.request_digest).toMatch(/^[a-f0-9]{64}$/);

    // Derivative notebook block
    const blocks = findJobBlocks(fs.readFileSync(nb, "utf-8"));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].jobId).toBe("job-tool-001");
    expect(blocks[0].attemptId).toBe(attemptId);
    expect(blocks[0].submittedBy).toBe("harness");
    expect(blocks[0].serverVerified).toBe(true);

    // Provenance record
    const prov = await readAttemptRecord(dir, attemptId);
    expect(prov?.ids.job_ids).toEqual(["job-tool-001"]);
    expect(prov?.seeds?.["job-tool-001"]?.tool_version).toBe(TOOL_SNAPSHOT.version);

    // Activity events
    const kinds = activity().map((e) => e.kind);
    expect(kinds).toContain("submission.reserved");
    expect(kinds).toContain("submission.accepted");

    // Factual receipt
    expect(res.text).toContain(attemptId);
    expect(res.text).toContain(proposalId);
    expect(res.text).toContain("job-tool-001");
    expect(res.text).toContain("out-ds-001");
    expect(res.text).toContain("conformant_by_construction");
  });

  it("handles mapped-over plural jobs, seeds every job version, and evaluates all jobs in gatherRunFacts", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => {
      const wire = buildWireRequest(spec, tmpl);
      return {
        kind: "accepted",
        job_ids: ["job-m-1", "job-m-2", "job-m-3"],
        output_ids: ["out-m-1", "out-m-2", "out-m-3"],
        ran_version: TOOL_SNAPSHOT.version,
        request_digest: wire.requestDigest,
      };
    });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(
      deps,
      toolParams({
        inputs: [{ slot: "reads", src: "hdca", id: "cc11223344556677" }],
      }),
    );

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(true);
    expect(findJobBlocks(fs.readFileSync(nb, "utf-8")).map((b) => b.jobId)).toEqual([
      "job-m-1",
      "job-m-2",
      "job-m-3",
    ]);

    const prov = await readAttemptRecord(dir, attemptId);
    expect(prov?.ids.job_ids).toEqual(["job-m-1", "job-m-2", "job-m-3"]);
    expect(prov?.seeds?.["job-m-3"]?.tool_version).toBe(TOOL_SNAPSHOT.version);
    expect(res.text).toContain("job-m-1, job-m-2, job-m-3");

    // Job #1 and #2 succeed, job #3 errors -> gatherRunFacts & evaluator must mark execution "failed"
    const sub = session!.store.snapshot().attempts[attemptId].submission!;
    const evalDeps = {
      getJob: async (id: string) =>
        ({
          id,
          tool_id: TOOL_ID,
          state: id === "job-m-3" ? "error" : "ok",
          history_id: "df8fe5ddadbf3ab1",
          inputs: { reads: { id: "4b6e2f1a9c3d5e70", src: "hda" } },
          outputs: { out: { id: `out-${id}`, src: "hda" } },
          params: { threads: "4" },
        }) as never,
      getDataset: async () => ({ extension: "fastqsanger", state: "ok" }),
      getInvocation: async () => {
        throw new Error("not called");
      },
      records: async () => (prov ? [prov] : []),
      now: () => Date.parse("2026-12-05T22:05:00.000Z"),
      registry: () => session,
      connected: () => true,
    };

    const facts = await gatherRunFacts(evalDeps, sub, dir);
    expect(facts?.jobs.map((j) => j.job_id)).toEqual(["job-m-1", "job-m-2", "job-m-3"]);
    expect(facts?.state).toBe("failed");

    await evaluateRegistryAttempts("command", evalDeps);
    const evaluated = session!.store.snapshot().attempts[attemptId];
    expect(evaluated.evaluation?.execution).toBe("failed");
  });

  it("submits a workflow invocation and writes orbit-invocation block + provenance", async () => {
    snapshot = WORKFLOW_SNAPSHOT;
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => {
      const wire = buildWireRequest(spec, tmpl);
      return {
        kind: "accepted",
        invocation_id: "inv-wf-001",
        job_ids: [],
        output_ids: [],
        ran_version: null,
        request_digest: wire.requestDigest,
      };
    });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps, {
      step_anchor: "plan-a-step-2",
      label: "Run workflow",
      target: { kind: "workflow", id: WORKFLOW_ID },
      inputs: [
        { slot: "0", src: "hda", id: "4b6e2f1a9c3d5e70" },
        { slot: "1", src: "hdca", id: "cc11223344556677" },
      ],
      overrides: [{ param: "2", value: 20, rationale: "min length" }],
      predicate: { kind: "manual" },
    });

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(true);

    const attempt = session!.store.snapshot().attempts[attemptId];
    expect(attempt.submission?.invocation_id).toBe("inv-wf-001");
    expect(attempt.submission?.check.outcome).toBe("unverified");

    const invBlocks = findInvocationBlocks(fs.readFileSync(nb, "utf-8"));
    expect(invBlocks).toHaveLength(1);
    expect(invBlocks[0].invocationId).toBe("inv-wf-001");

    const prov = await readAttemptRecord(dir, attemptId);
    expect(prov?.ids.invocation_id).toBe("inv-wf-001");
  });
});

describe("pre-dispatch checks, revocation, crash safety, and /attribute", () => {
  it("refuses before dispatch when the live template or UDT definition drifted", async () => {
    snapshot = UDT_SNAPSHOT;
    const submit = vi.fn();
    let liveSnap = UDT_SNAPSHOT;
    const deps = makeDeps({
      fetchTemplate: async () => liveSnap,
      submit,
    });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps, {
      step_anchor: "plan-a-step-1",
      target: { kind: "udt", id: UDT_UUID },
      inputs: [{ slot: "table", src: "hda", id: "4b6e2f1a9c3d5e70" }],
      overrides: [],
      predicate: { kind: "manual" },
    });

    // Mutate UDT representation on the server after /approve
    liveSnap = {
      ...UDT_SNAPSHOT,
      body: {
        ...(UDT_SNAPSHOT.body as Record<string, unknown>),
        representation: {
          ...(UDT_SNAPSHOT.body as Record<string, any>).representation,
          command: "rm -rf /tmp/changed",
        },
      },
    };

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(session!.store.snapshot().attempts[attemptId].reservation).toBeUndefined();
  });

  it("blocks dispatch with not_live if /revoke runs while fetchTemplate is in flight", async () => {
    const submit = vi.fn();
    const deps = makeDeps({
      fetchTemplate: async () => {
        await revokeCommand(deps, proposalId);
        return snapshot;
      },
      submit,
    });
    const { proposalId, specRevision } = await proposeAndApprove(deps);

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(false);
    expect(res.details.reason).toBe("not_live");
    expect(submit).not.toHaveBeenCalled();
  });

  it("persists authoritative registry first so a notebook write failure still prevents double-submission", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => {
      const wire = buildWireRequest(spec, tmpl);
      return {
        kind: "accepted",
        job_ids: ["job-crash-1"],
        output_ids: ["out-crash-1"],
        ran_version: TOOL_SNAPSHOT.version,
        request_digest: wire.requestDigest,
      };
    });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);

    vi.spyOn(notebookWriter, "writeNotebook").mockRejectedValueOnce(new Error("ENOSPC: disk full"));

    const res1 = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res1.ok).toBe(true);
    expect(session!.store.snapshot().attempts[attemptId].reservation?.state).toBe("submitted");
    expect(session!.store.snapshot().attempts[attemptId].submission?.job_id).toBe("job-crash-1");

    const res2 = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res2.ok).toBe(false);
    expect(res2.details.reason).toBe("already_submitted");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("handles submission_unknown and resolves both /attribute job and /attribute none paths", async () => {
    const submit = vi.fn(async (): Promise<SubmitOutcome> => ({
      kind: "unknown",
      detail: "504 gateway timeout",
    }));
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });

    // Path A: /attribute job
    const first = await proposeAndApprove(deps);
    const res1 = await executeLoomSubmit(deps, {
      proposal_id: first.proposalId,
      spec_revision: first.specRevision,
    });
    expect(res1.ok).toBe(false);
    expect(res1.details.state).toBe("submission_unknown");
    expect(session!.store.snapshot().attempts[first.attemptId].reservation?.state).toBe(
      "submission_unknown",
    );

    const retryBlocked = await executeLoomSubmit(deps, {
      proposal_id: first.proposalId,
      spec_revision: first.specRevision,
    });
    expect(retryBlocked.ok).toBe(false);
    expect(retryBlocked.details.reason).toBe("submission_unknown");

    const attrJob = await attributeCommand(
      deps,
      `${first.attemptId} job job-found-99 verified in Galaxy history`,
    );
    expect(attrJob.level).toBe("info");
    const afterJob = session!.store.snapshot().attempts[first.attemptId];
    expect(afterJob.reservation?.state).toBe("submitted");
    expect(afterJob.submission?.job_id).toBe("job-found-99");
    expect(
      session!.store
        .snapshot()
        .exceptions.some((e) => e.attempt_id === first.attemptId && e.scope === "submission_check"),
    ).toBe(true);

    // Path B: /attribute none
    const second = await proposeAndApprove(deps, toolParams({ step_anchor: "plan-a-step-2" }));
    await executeLoomSubmit(deps, {
      proposal_id: second.proposalId,
      spec_revision: second.specRevision,
    });
    const attrNone = await attributeCommand(
      deps,
      `${second.attemptId} none confirmed absent in Galaxy`,
    );
    expect(attrNone.level).toBe("info");
    expect(session!.store.snapshot().attempts[second.attemptId].reservation?.state).toBe(
      "released",
    );

    const receipt = await receiptCommand(deps, first.attemptId);
    expect(receipt.level).toBe("info");
    expect(receipt.message).toContain("job-found-99");
  });

  it("promotes stranded reserved attempts to submission_unknown on writer session open with notice", () => {
    closeSessionRegistry();
    const strandedDir = tmpAnalysisDir();
    try {
      const spec = makeSpec();
      const stranded: Attempt = {
        attempt_id: "01J00000000000000000000009",
        kind: "tool",
        binding: { step_anchor: "plan-a-step-1", bound_at: "2026-12-05T21:00:00.000Z" },
        server_url: SERVER,
        history_id: "df8fe5ddadbf3ab1",
        approval: {
          proposal_id: "prop-strand",
          spec_revision: specRevision(spec),
          spec_snapshot: spec,
          by: "user",
          at: "2026-12-05T21:00:00.000Z",
          status: "live",
        },
        reservation: {
          dispatch_id: "d-crashed",
          reserved_at: "2026-12-05T21:00:05.000Z",
          state: "reserved",
        },
        handoff_eligible: false,
      };
      const reg: Registry = {
        version: 3,
        revision: 2,
        writer_token: "dead-writer",
        session_sig: "f".repeat(64),
        analysis_id: "an-strand",
        server_url: SERVER,
        attempts: { [stranded.attempt_id]: stranded },
        exceptions: [],
        supervision: { active_at_shutdown: [] },
      };
      const stateDir = path.join(strandedDir, ".loom", "state");
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, "registry.json"), canonicalJson(reg));

      const opened = openSessionRegistry({
        analysisDir: strandedDir,
        sessionId: "s-recovery",
        serverUrl: SERVER,
        heartbeatMs: null,
      });
      expect(opened.session.store.snapshot().attempts[stranded.attempt_id].reservation?.state).toBe(
        "submission_unknown",
      );
      expect(opened.notice).toContain("submission_unknown");
      expect(opened.notice).toContain("/attribute");
    } finally {
      closeSessionRegistry();
      fs.rmSync(strandedDir, { recursive: true, force: true });
    }
  });
});

describe("version mismatch, bounded released retry, and /approve handoff", () => {
  it("reports ran_version mismatch with a warning offering cancel and never auto-cancels", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => {
      const wire = buildWireRequest(spec, tmpl);
      return {
        kind: "accepted",
        job_ids: ["job-ver-1"],
        output_ids: ["out-ver-1"],
        ran_version: "9.9.9+galaxy0",
        request_digest: wire.requestDigest,
      };
    });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);

    const res = await executeLoomSubmit(deps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(res.ok).toBe(true);
    const attempt = session!.store.snapshot().attempts[attemptId];
    expect(attempt.submission?.check.outcome).toBe("mismatch");
    expect(res.text).toMatch(/mismatch/i);
    expect(res.text).toMatch(/cancel/i);
    expect(res.text).toContain("9.9.9+galaxy0");
  });

  it("allows one sibling retry after refused and stops at retry_limit_reached on a second refusal", async () => {
    // Case 1: refuse once, then succeed on sibling attempt
    const submit1 = vi
      .fn<Submitter["submit"]>()
      .mockResolvedValueOnce({ kind: "refused", reason: "422 transient" })
      .mockImplementationOnce(async (spec, tmpl) => ({
        kind: "accepted",
        job_ids: ["job-retry-ok"],
        output_ids: ["out-retry-ok"],
        ran_version: TOOL_SNAPSHOT.version,
        request_digest: buildWireRequest(spec, tmpl).requestDigest,
      }));
    const deps1 = makeDeps({ fetchTemplate: async () => snapshot, submit: submit1 });
    const first = await proposeAndApprove(deps1);

    const r1 = await executeLoomSubmit(deps1, {
      proposal_id: first.proposalId,
      spec_revision: first.specRevision,
    });
    expect(r1.ok).toBe(false);
    expect(r1.details.state).toBe("released");

    const r2 = await executeLoomSubmit(deps1, {
      proposal_id: first.proposalId,
      spec_revision: first.specRevision,
    });
    expect(r2.ok).toBe(true);
    expect(submit1).toHaveBeenCalledTimes(2);
    const sibling = Object.values(session!.store.snapshot().attempts).find((a) =>
      a.rerun_of?.includes(first.attemptId),
    );
    expect(sibling?.submission?.job_id).toBe("job-retry-ok");

    // Case 2: two refusals -> third call hits retry_limit_reached without submitting
    const submit2 = vi.fn<Submitter["submit"]>().mockResolvedValue({
      kind: "refused",
      reason: "400 bad request",
    });
    const deps2 = makeDeps({ fetchTemplate: async () => snapshot, submit: submit2 });
    const second = await proposeAndApprove(deps2, toolParams({ step_anchor: "plan-a-step-2" }));

    expect(
      (
        await executeLoomSubmit(deps2, {
          proposal_id: second.proposalId,
          spec_revision: second.specRevision,
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await executeLoomSubmit(deps2, {
          proposal_id: second.proposalId,
          spec_revision: second.specRevision,
        })
      ).ok,
    ).toBe(false);
    const third = await executeLoomSubmit(deps2, {
      proposal_id: second.proposalId,
      spec_revision: second.specRevision,
    });
    expect(third.ok).toBe(false);
    expect(third.details.reason).toBe("retry_limit_reached");
    expect(submit2).toHaveBeenCalledTimes(2);
  });

  it("passes specRevision from /approve to approvedRunPrompt naming loom_submit and registers commands", async () => {
    const sent: string[] = [];
    const registeredTools: string[] = [];
    const registeredCommands: string[] = [];
    let approveHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    const pi = {
      registerTool: (t: { name: string }) => registeredTools.push(t.name),
      registerCommand: (name: string, c: { handler: typeof approveHandler }) => {
        registeredCommands.push(name);
        if (name === "approve") approveHandler = c.handler;
      },
      on: () => {},
      sendUserMessage: (text: string) => sent.push(text),
    } as never;

    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit: vi.fn() });
    registerProposalCommands(pi, deps);
    registerSubmitCommands(pi, deps);

    expect(registeredTools).toContain("loom_submit");
    expect(registeredCommands).toContain("attribute");
    expect(registeredCommands).toContain("receipt");

    const prop = await propose(deps, toolParams());
    if (!prop.ok) throw new Error(prop.problems.join("; "));
    const ctx = { mode: "rpc", hasUI: false, ui: { notify: () => {} } };
    await approveHandler!(`${prop.proposal.proposalId} --yes`, ctx);

    const live = liveApproval(session!.store.snapshot(), prop.proposal.proposalId)!;
    expect(sent).toEqual([
      approvedRunPrompt(prop.proposal.proposalId, live.approval!.spec_revision),
    ]);
    expect(sent[0]).toContain("loom_submit");
    expect(sent[0]).toContain(prop.proposal.proposalId);
    expect(sent[0]).toContain(live.approval!.spec_revision);
  });
});

describe("ungated submission capture, dedupe, and noteProposalBinding guard", () => {
  let savedTrustedRecord: string | undefined;
  let savedOrbitTrustedRecord: string | undefined;
  let savedGalaxyUrl: string | undefined;
  let savedGalaxyKey: string | undefined;

  beforeEach(() => {
    savedTrustedRecord = process.env.LOOM_TRUSTED_RECORD;
    savedOrbitTrustedRecord = process.env.ORBIT_TRUSTED_RECORD;
    savedGalaxyUrl = process.env.GALAXY_URL;
    savedGalaxyKey = process.env.GALAXY_API_KEY;
    delete process.env.LOOM_TRUSTED_RECORD;
    delete process.env.ORBIT_TRUSTED_RECORD;
    process.env.GALAXY_URL = SERVER;
    process.env.GALAXY_API_KEY = "test-key";
    resetSubmissionCapture();
    setNotebookPath(nb);
  });

  afterEach(() => {
    resetSubmissionCapture();
    setNotebookPath(null);
    if (savedTrustedRecord === undefined) delete process.env.LOOM_TRUSTED_RECORD;
    else process.env.LOOM_TRUSTED_RECORD = savedTrustedRecord;
    if (savedOrbitTrustedRecord === undefined) delete process.env.ORBIT_TRUSTED_RECORD;
    else process.env.ORBIT_TRUSTED_RECORD = savedOrbitTrustedRecord;
    if (savedGalaxyUrl === undefined) delete process.env.GALAXY_URL;
    else process.env.GALAXY_URL = savedGalaxyUrl;
    if (savedGalaxyKey === undefined) delete process.env.GALAXY_API_KEY;
    else process.env.GALAXY_API_KEY = savedGalaxyKey;
  });

  function rawRunToolResult(jobId: string) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            success: true,
            data: {
              jobs: [
                {
                  id: jobId,
                  tool_id: TOOL_ID,
                  tool_version: TOOL_SNAPSHOT.version,
                  state: "new",
                  history_id: "df8fe5ddadbf3ab1",
                },
              ],
              outputs: [{ id: "out-ungated-1", name: "out" }],
            },
          }),
        },
      ],
    };
  }

  it("does NOT record raw Desktop run_tool into the registry when TRUSTED_RECORD is off", async () => {
    await handleSubmissionResult(
      "tc-raw-desktop",
      "run_tool",
      rawRunToolResult("job-raw-1"),
      false,
      {
        args: { tool_id: TOOL_ID, history_id: "df8fe5ddadbf3ab1" },
        stepAnchor: "plan-a-step-1",
      },
    );

    expect(Object.keys(session!.store.snapshot().attempts)).toHaveLength(0);
    expect(findJobBlocks(fs.readFileSync(nb, "utf-8")).map((b) => b.jobId)).toEqual(["job-raw-1"]);
  });

  it("records ungated raw run_tool when LOOM_TRUSTED_RECORD=1 and evaluateAttempt tolerates approval-less attempts", async () => {
    process.env.LOOM_TRUSTED_RECORD = "1";
    await handleSubmissionResult(
      "tc-raw-strict",
      "run_tool",
      rawRunToolResult("job-strict-1"),
      false,
      {
        args: { tool_id: TOOL_ID, history_id: "df8fe5ddadbf3ab1" },
        stepAnchor: "plan-a-step-1",
      },
    );

    const attempts = Object.values(session!.store.snapshot().attempts);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].approval).toBeUndefined();
    expect(attempts[0].submission?.job_id).toBe("job-strict-1");
    expect(attempts[0].submission?.submitted_by).toBe("agent");
    expect(attempts[0].submission?.check.outcome).toBe("unchecked");
    expect(attempts[0].handoff_eligible).toBe(false);

    // evaluateAttempt must tolerate an approval-less attempt without throwing
    const evalResult = evaluateAttempt(
      attempts[0],
      {
        kind: "job",
        run_id: "job-strict-1",
        verified: true,
        state: "success",
        history_id: "df8fe5ddadbf3ab1",
        jobs: [{ job_id: "job-strict-1", tool_id: TOOL_ID, state: "ok" }],
        source: "galaxy",
      },
      [],
      { now: "2026-12-05T22:10:00.000Z", factsRef: ".loom/state/templates/x.json" },
    );
    expect(evalResult.evaluation.execution).toBe("success");
    expect(evalResult.evaluation.conformity).toBe("unverified");
    expect(evalResult.evaluation.predicate_result).toBe("unevaluable");
  });

  it("never creates a duplicate or overwrites a loom_submit attempt when capturing the same job_id", async () => {
    process.env.LOOM_TRUSTED_RECORD = "1";
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => ({
      kind: "accepted",
      job_ids: ["job-dedupe-1"],
      output_ids: ["out-dedupe-1"],
      ran_version: TOOL_SNAPSHOT.version,
      request_digest: buildWireRequest(spec, tmpl).requestDigest,
    }));
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });

    await handleSubmissionResult("tc-dup", "run_tool", rawRunToolResult("job-dedupe-1"), false, {
      args: { tool_id: TOOL_ID, history_id: "df8fe5ddadbf3ab1" },
      stepAnchor: "plan-a-step-1",
    });

    const attempts = Object.values(session!.store.snapshot().attempts);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].attempt_id).toBe(attemptId);
    expect(attempts[0].submission?.submitted_by).toBe("harness");
    expect(attempts[0].submission?.check.outcome).toBe("conformant_by_construction");
  });

  it("rejects noteProposalBinding on a proposal already submitted by loom_submit", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => ({
      kind: "accepted",
      job_ids: ["job-bound-1"],
      output_ids: ["out-bound-1"],
      ran_version: TOOL_SNAPSHOT.version,
      request_digest: buildWireRequest(spec, tmpl).requestDigest,
    }));
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision } = await proposeAndApprove(deps);
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });

    const bound = await noteProposalBinding(deps, {
      proposalId,
      notebookAnchor: "plan-a-step-1",
      run: { kind: "job", id: "job-bound-1" },
    });
    expect(bound.bound).toBe(false);
    if (!bound.bound) expect(bound.reason).toContain("loom_submit");
  });
});

describe("self-review integration regressions", () => {
  it("evaluates all mapped-over job_ids from authoritative submission even when provenance is missing", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => ({
      kind: "accepted",
      job_ids: ["job-no-prov-1", "job-no-prov-2"],
      output_ids: ["out-np-1"],
      ran_version: TOOL_SNAPSHOT.version,
      request_digest: buildWireRequest(spec, tmpl).requestDigest,
    }));
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(
      deps,
      toolParams({ inputs: [{ slot: "reads", src: "hdca", id: "cc11223344556677" }] }),
    );
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });

    // Remove provenance completely to simulate write failure or race
    fs.rmSync(path.join(dir, ".loom", "provenance"), { recursive: true, force: true });

    const sub = session!.store.snapshot().attempts[attemptId].submission!;
    expect(sub.job_ids).toEqual(["job-no-prov-1", "job-no-prov-2"]);

    const evalDeps = {
      getJob: async (id: string) =>
        ({
          id,
          tool_id: TOOL_ID,
          state: id === "job-no-prov-2" ? "error" : "ok",
          history_id: "df8fe5ddadbf3ab1",
          inputs: { reads: { id: "4b6e2f1a9c3d5e70", src: "hda" } },
          outputs: { out: { id: `out-${id}`, src: "hda" } },
          params: { threads: "4" },
        }) as never,
      getDataset: async () => ({ extension: "fastqsanger", state: "ok" }),
      getInvocation: async () => {
        throw new Error("unused");
      },
      records: async () => [],
      now: () => Date.parse("2026-12-05T22:05:00.000Z"),
      registry: () => session,
      connected: () => true,
    };
    const facts = await gatherRunFacts(evalDeps, sub, dir, { attemptId, serverUrl: SERVER });
    expect(facts?.jobs.map((j) => j.job_id)).toEqual(["job-no-prov-1", "job-no-prov-2"]);
    expect(facts?.state).toBe("failed");
  });

  it("preserves ran_version mismatch diff while running and never overwrites mismatch on completion", async () => {
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => ({
      kind: "accepted",
      job_ids: ["job-mis-1"],
      output_ids: ["out-mis-1"],
      ran_version: "9.9.9+galaxy0",
      request_digest: buildWireRequest(spec, tmpl).requestDigest,
    }));
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });

    const attempt = session!.store.snapshot().attempts[attemptId];
    // Running tick must keep check.diff intact
    const runningEval = evaluateAttempt(
      attempt,
      {
        kind: "job",
        run_id: "job-mis-1",
        verified: true,
        state: "running",
        history_id: "df8fe5ddadbf3ab1",
        jobs: [{ job_id: "job-mis-1", tool_id: TOOL_ID, state: "running" }],
        source: "galaxy",
      },
      [],
      {
        now: "2026-12-05T22:01:00.000Z",
        factsRef: ".loom/state/templates/f1.json",
        templateFrozen: true,
      },
    );
    expect(runningEval.check.outcome).toBe("mismatch");
    expect(runningEval.check.diff).toHaveLength(1);

    // Terminal tick without provenance version seed (falling back to tool_id version) must NOT overwrite mismatch
    const doneEval = evaluateAttempt(
      attempt,
      {
        kind: "job",
        run_id: "job-mis-1",
        verified: true,
        state: "success",
        history_id: "df8fe5ddadbf3ab1",
        jobs: [
          {
            job_id: "job-mis-1",
            tool_id: TOOL_ID,
            tool_version: TOOL_SNAPSHOT.version,
            state: "ok",
            inputs: [{ name: "reads", id: "4b6e2f1a9c3d5e70", src: "hda" }],
            outputs: [
              { name: "out", id: "out-mis-1", src: "hda", ext: "fastqsanger", state: "ok" },
            ],
            params: { threads: "4" },
          },
        ],
        source: "galaxy",
      },
      [],
      {
        now: "2026-12-05T22:02:00.000Z",
        factsRef: ".loom/state/templates/f2.json",
        templateFrozen: true,
      },
    );
    expect(doneEval.check.outcome).toBe("mismatch");
    expect(doneEval.evaluation.conformity).toBe("nonconformant");
  });

  it("refuses /approve while submission_unknown is unresolved, and allows /approve to supersede a failed or exhausted run", async () => {
    const submit = vi
      .fn<Submitter["submit"]>()
      .mockResolvedValueOnce({ kind: "unknown", detail: "504" })
      .mockResolvedValueOnce({ kind: "refused", reason: "400" })
      .mockResolvedValueOnce({ kind: "refused", reason: "400" });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });

    // Unresolved submission_unknown -> /approve must refuse
    const first = await proposeAndApprove(deps);
    await executeLoomSubmit(deps, {
      proposal_id: first.proposalId,
      spec_revision: first.specRevision,
    });
    const reapproveBlocked = await approveCommand(deps, `${first.proposalId} --yes`);
    expect(reapproveBlocked.approved).toBeUndefined();
    expect(reapproveBlocked.message).toMatch(/submission_unknown|attribute/i);

    // Exhausted retries -> /approve must supersede into a fresh live approval (not unchanged)
    const second = await proposeAndApprove(deps, toolParams({ step_anchor: "plan-a-step-2" }));
    await executeLoomSubmit(deps, {
      proposal_id: second.proposalId,
      spec_revision: second.specRevision,
    });
    await executeLoomSubmit(deps, {
      proposal_id: second.proposalId,
      spec_revision: second.specRevision,
    });
    const reapproved = await approveCommand(deps, `${second.proposalId} --yes`);
    expect(reapproved.approved).toBe(second.proposalId);
    expect(reapproved.specRevision).toBeDefined();
  });

  it("aborts before reserving when AbortSignal fires during fetchTemplate, and respects history guard", async () => {
    const ac = new AbortController();
    const submit = vi.fn();
    const deps = makeDeps({
      fetchTemplate: async () => {
        ac.abort();
        return snapshot;
      },
      submit,
    });
    const { proposalId, specRevision, attemptId } = await proposeAndApprove(deps);
    const aborted = await executeLoomSubmit(
      deps,
      { proposal_id: proposalId, spec_revision: specRevision },
      ac.signal,
    );
    expect(aborted.ok).toBe(false);
    expect(aborted.details.reason).toBe("aborted");
    expect(submit).not.toHaveBeenCalled();
    expect(session!.store.snapshot().attempts[attemptId].reservation).toBeUndefined();

    // History guard blocks before reservation
    const guardedDeps = makeDeps(
      { fetchTemplate: async () => snapshot, submit },
      { checkHistory: async () => "Refused: history belongs to another Galaxy user" },
    );
    const blocked = await executeLoomSubmit(guardedDeps, {
      proposal_id: proposalId,
      spec_revision: specRevision,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.details.reason).toBe("history_guard");
    expect(submit).not.toHaveBeenCalled();
  });

  it("handles concurrent Promise.all double-submit so only one call dispatches, and catches finalizeSubmission failures", async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    const submit = vi.fn(async (spec, tmpl): Promise<SubmitOutcome> => ({
      kind: "accepted",
      job_ids: ["job-race-1"],
      output_ids: ["out-race-1"],
      ran_version: TOOL_SNAPSHOT.version,
      request_digest: buildWireRequest(spec, tmpl).requestDigest,
    }));
    const deps = makeDeps({
      fetchTemplate: async () => {
        await gate;
        return snapshot;
      },
      submit,
    });
    const { proposalId, specRevision } = await proposeAndApprove(deps);
    const p1 = executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });
    const p2 = executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect([r1.ok, r2.ok].sort()).toEqual([false, true]);

    // Catch finalizeSubmission failure after dispatch and surface returned run IDs
    const second = await proposeAndApprove(deps, toolParams({ step_anchor: "plan-a-step-2" }));
    let calls = 0;
    const realUpdate = session!.store.update.bind(session!.store);
    vi.spyOn(session!.store, "update").mockImplementation((fn) => {
      calls++;
      if (calls === 2) throw new Error("RegistryFencedError: lock lost");
      return realUpdate(fn);
    });
    const failFin = await executeLoomSubmit(
      makeDeps({ fetchTemplate: async () => snapshot, submit }),
      { proposal_id: second.proposalId, spec_revision: second.specRevision },
    );
    expect(failFin.ok).toBe(false);
    expect(failFin.details.reason).toBe("finalize_failed");
    expect(failFin.text).toContain("job-race-1");
  });

  it("picks the submitted retry sibling in /receipt even when minted in the same millisecond with a smaller ULID", async () => {
    const submit = vi
      .fn<Submitter["submit"]>()
      .mockResolvedValueOnce({ kind: "refused", reason: "400" })
      .mockImplementationOnce(async (spec, tmpl) => ({
        kind: "accepted",
        job_ids: ["job-sibling-win"],
        output_ids: ["out-sibling-win"],
        ran_version: TOOL_SNAPSHOT.version,
        request_digest: buildWireRequest(spec, tmpl).requestDigest,
      }));
    // Force sibling ULID to sort lexicographically BEFORE the parent ULID
    const origNewId = session!.store.newAttemptId.bind(session!.store);
    let seq = 0;
    vi.spyOn(session!.store, "newAttemptId").mockImplementation(() => {
      seq++;
      if (seq === 1) return "01J0000000ZZZZZZZZZZZZZZZZ";
      if (seq === 2) return "01J0000000AAAAAAAAAAAAAAAA";
      return origNewId();
    });
    const deps = makeDeps({ fetchTemplate: async () => snapshot, submit });
    const { proposalId, specRevision } = await proposeAndApprove(deps);
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });
    await executeLoomSubmit(deps, { proposal_id: proposalId, spec_revision: specRevision });

    const rec = await receiptCommand(deps, proposalId);
    expect(rec.level).toBe("info");
    expect(rec.message).toContain("job-sibling-win");
    expect(rec.message).toContain("01J0000000AAAAAAAAAAAAAAAA");
  });

  it("ignores foreign-server provenance on job_id collision and handles mixed/partial-404 plural states", async () => {
    const foreignProv = {
      schema: 1,
      attempt_id: "01J000000000000000000000FF",
      kind: "jobs" as const,
      galaxy_server_url: "https://other.galaxy.org",
      history_id: "h-other",
      submitted_by: "harness" as const,
      created_at: "2026-12-05T20:00:00.000Z",
      ids: { job_ids: ["job-collide-1", "job-foreign-2"] },
      origin: "submission" as const,
      seeds: { "job-collide-1": { tool_id: TOOL_ID, tool_version: "0.0.1" } },
      enrichment: {
        state: "pending" as const,
        attempts: 0,
        updated_at: "2026-12-05T20:00:00.000Z",
      },
      jobs: {},
    };
    const fetched: string[] = [];
    const evalDeps = {
      getJob: async (id: string) => {
        fetched.push(id);
        if (id === "job-404") throw new GalaxyApiError(404, "missing", "");
        return {
          id,
          tool_id: TOOL_ID,
          state: id === "job-running" ? "running" : id === "job-err" ? "error" : "ok",
          history_id: "df8fe5ddadbf3ab1",
          inputs: {},
          outputs: {},
          params: {},
        } as never;
      },
      getDataset: async () => ({ extension: "tabular", state: "ok" }),
      getInvocation: async () => {
        throw new Error("unused");
      },
      records: async () => [foreignProv],
      now: () => Date.now(),
      registry: () => session,
      connected: () => true,
    };

    // Legacy submission without job_ids must NOT absorb job-foreign-2 from another server
    const f1 = await gatherRunFacts(
      evalDeps,
      {
        job_id: "job-collide-1",
        submitted_at: "2026-12-05T22:00:00.000Z",
        submitted_by: "harness",
        server_verified: true,
        check: { outcome: "conformant_by_construction", mode: "deny" },
        request_digest: "a".repeat(64),
        dispatch_recheck: {
          template_digest_ok: true,
          definition_digest_ok: true,
          at: "2026-12-05T22:00:00.000Z",
        },
      },
      dir,
      { attemptId: "01J000000000000000000000AA", serverUrl: SERVER },
    );
    expect(fetched).toEqual(["job-collide-1"]);
    expect(f1?.jobs[0].tool_version).toBe(TOOL_SNAPSHOT.version); // fell back to tool_id, NOT foreign 0.0.1

    // Mixed [ok, running, error] stays "running"
    const fRunning = await gatherRunFacts(
      evalDeps,
      {
        job_id: "job-ok",
        job_ids: ["job-ok", "job-running", "job-err"],
        submitted_at: "2026-12-05T22:00:00.000Z",
        submitted_by: "harness",
        server_verified: true,
        check: { outcome: "conformant_by_construction", mode: "deny" },
        request_digest: "a".repeat(64),
        dispatch_recheck: {
          template_digest_ok: true,
          definition_digest_ok: true,
          at: "2026-12-05T22:00:00.000Z",
        },
      },
      dir,
      { serverUrl: SERVER },
    );
    expect(fRunning?.state).toBe("running");

    // Partial 404 [ok, 404] sets verified: false and state: "unknown"
    const f404 = await gatherRunFacts(
      evalDeps,
      {
        job_id: "job-ok",
        job_ids: ["job-ok", "job-404"],
        submitted_at: "2026-12-05T22:00:00.000Z",
        submitted_by: "harness",
        server_verified: true,
        check: { outcome: "conformant_by_construction", mode: "deny" },
        request_digest: "a".repeat(64),
        dispatch_recheck: {
          template_digest_ok: true,
          definition_digest_ok: true,
          at: "2026-12-05T22:00:00.000Z",
        },
      },
      dir,
      { serverUrl: SERVER },
    );
    expect(f404?.verified).toBe(false);
    expect(f404?.state).toBe("unknown");
  });

  it("wires executeLoomSubmit end-to-end with real createGalaxySubmitter and handles UDT + /attribute invocation", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jobs: [{ id: "job-real-ctx", tool_version: UDT_SNAPSHOT.version }],
            outputs: [{ id: "out-real-ctx" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    snapshot = UDT_SNAPSHOT;
    const realSubmitter = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
      fetchTemplate: async () => UDT_SNAPSHOT,
    });
    const deps = makeDeps(realSubmitter);
    const udt = await proposeAndApprove(deps, {
      step_anchor: "plan-a-step-1",
      target: { kind: "udt", id: UDT_UUID },
      inputs: [{ slot: "table", src: "hda", id: "4b6e2f1a9c3d5e70" }],
      overrides: [],
      predicate: { kind: "manual" },
    });
    const udtRes = await executeLoomSubmit(deps, {
      proposal_id: udt.proposalId,
      spec_revision: udt.specRevision,
    });
    expect(udtRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(udtRes.text).toContain("job-real-ctx");

    // Workflow submitter throwing rejects into submission_unknown -> resolved by /attribute invocation
    snapshot = WORKFLOW_SNAPSHOT;
    const wfDeps = makeDeps({
      fetchTemplate: async () => WORKFLOW_SNAPSHOT,
      submit: async () => {
        throw new Error("socket hang up");
      },
    });
    const wf = await proposeAndApprove(wfDeps, {
      step_anchor: "plan-a-step-2",
      target: { kind: "workflow", id: WORKFLOW_ID },
      inputs: [
        { slot: "0", src: "hda", id: "4b6e2f1a9c3d5e70" },
        { slot: "1", src: "hdca", id: "cc11223344556677" },
      ],
      overrides: [],
      predicate: { kind: "manual" },
    });
    const wfRes = await executeLoomSubmit(wfDeps, {
      proposal_id: wf.proposalId,
      spec_revision: wf.specRevision,
    });
    expect(wfRes.ok).toBe(false);
    expect(wfRes.details.state).toBe("submission_unknown");
    const attrInv = await attributeCommand(
      wfDeps,
      `${wf.attemptId} invocation inv-found-1 verified in Galaxy`,
    );
    expect(attrInv.level).toBe("info");
    expect(session!.store.snapshot().attempts[wf.attemptId].submission?.invocation_id).toBe(
      "inv-found-1",
    );
  });
});
