import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROPOSAL_CARD_KIND,
  PROPOSAL_ID_RE,
  isProposalCardDetails,
  isProposalStatusUpdate,
  isValidProposalId,
  type ProposalCardDetails,
  type ProposalStatusUpdate,
} from "../shared/proposal-card-contract.js";
import { OrbitWidgetKey, decodeJsonWidget } from "../shared/orbit-shell-contract.js";
import {
  registerProposalCommands,
  type ProposalDeps,
} from "../extensions/orbit/proposal-commands";
import {
  reemitNotebookIfChanged,
  resetState,
  setNotebookPath,
} from "../extensions/orbit/state";
import { loadSessionHistory } from "../app/src/main/session-replay";
import {
  closeSessionRegistry,
  openSessionRegistry,
  type SessionRegistry,
} from "../extensions/orbit/registry-runtime";
import { SERVER, tmpAnalysisDir } from "./registry-fixtures";
import { TOOL_ID, TOOL_SNAPSHOT } from "./registry-proposal-fixtures";

const NOTEBOOK =
  "# Analysis\n\n## Plan A: QC [remote]\n\n- [ ] 1. **Trim** {#plan-a-step-1} -- fastp\n";

function sampleCard(overrides: Partial<ProposalCardDetails> = {}): ProposalCardDetails {
  return {
    kind: PROPOSAL_CARD_KIND,
    proposalId: "prop-a1b2c3",
    contentDigest: "a".repeat(64),
    stepAnchor: "plan-a-step-1",
    label: "Trim reads",
    target: {
      kind: "tool",
      id: TOOL_ID,
      version: "unpinned",
      resolvedVersion: TOOL_SNAPSHOT.version,
    },
    historyId: "df8fe5ddadbf3ab1",
    inputs: [{ slot: "reads", src: "hda", id: "4b6e2f1a9c3d5e70", mappedOver: false }],
    overrides: [{ param: "threads", value: "4", rationale: "four cores" }],
    predicate: "at least 1 fastqsanger output(s)",
    status: "pending",
    ...overrides,
  };
}

describe("shared/proposal-card-contract", () => {
  it("has zero imports from extensions/ (stays shell-portable and dependency-free)", () => {
    const jsPath = path.resolve(__dirname, "../shared/proposal-card-contract.js");
    const src = fs.readFileSync(jsPath, "utf-8");
    expect(src).not.toMatch(/extensions\//);
    expect(src).not.toMatch(/^\s*import\s+/m);
  });

  it("validates ProposalCardDetails, ProposalStatusUpdate, and proposal IDs strictly", () => {
    expect(PROPOSAL_CARD_KIND).toBe("orbit_proposal");
    expect(OrbitWidgetKey.ProposalStatus).toBe("orbit-proposal-status");
    expect(PROPOSAL_ID_RE.test("prop-a1b2c3")).toBe(true);
    expect(isValidProposalId("prop-a1b2c3")).toBe(true);
    expect(isValidProposalId("prop-a1b2c3 --yes")).toBe(false);
    expect(isValidProposalId("prop-INVALID")).toBe(false);

    expect(isProposalCardDetails(sampleCard())).toBe(true);
    expect(isProposalCardDetails(null)).toBe(false);
    expect(isProposalCardDetails({ ...sampleCard(), kind: "wrong" })).toBe(false);
    expect(isProposalCardDetails({ ...sampleCard(), proposalId: "bad-id" })).toBe(false);
    expect(isProposalCardDetails({ ...sampleCard(), contentDigest: "not-hex" })).toBe(false);
    expect(isProposalCardDetails({ ...sampleCard(), status: "bogus" as never })).toBe(false);
    expect(isProposalCardDetails({ ...sampleCard(), inputs: "nope" as never })).toBe(false);

    const statusUpdate: ProposalStatusUpdate = {
      proposalId: "prop-a1b2c3",
      status: "approved",
      specRevision: "b".repeat(64),
      attemptId: "01J00000000000000000000001",
    };
    expect(isProposalStatusUpdate(statusUpdate)).toBe(true);
    expect(isProposalStatusUpdate({ proposalId: "bad", status: "approved" })).toBe(false);
    expect(isProposalStatusUpdate({ proposalId: "prop-a1b2c3", status: "unknown" })).toBe(false);
  });
});

describe("proposal-commands contract emissions", () => {
  let dir: string;
  let nb: string;
  let session: SessionRegistry;
  let rnd = 1;

  beforeEach(() => {
    dir = tmpAnalysisDir();
    nb = path.join(dir, "notebook.md");
    fs.writeFileSync(nb, NOTEBOOK);
    rnd = 1;
    session = openSessionRegistry({
      analysisDir: dir,
      sessionId: "s-card",
      serverUrl: SERVER,
      heartbeatMs: null,
    }).session;
  });

  afterEach(() => {
    closeSessionRegistry();
    resetState();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("emits ProposalCardDetails from loom_propose and pushes ProposalStatus widget updates from /approve and /revoke", async () => {
    let proposeTool: { execute: (...a: any[]) => Promise<{ details: unknown }> } | undefined;
    const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
    const widgets: Array<{ key: string; lines: string[] | undefined }> = [];

    const pi = {
      registerTool: (t: any) => {
        if (t.name === "loom_propose") proposeTool = t;
      },
      registerCommand: (name: string, c: any) => commands.set(name, c.handler),
      on: () => {},
      sendUserMessage: () => {},
    } as never;

    const deps: ProposalDeps = {
      registry: () => session,
      notebookPath: () => nb,
      galaxyUrl: () => SERVER,
      historyId: () => "df8fe5ddadbf3ab1",
      fetcher: () => async () => TOOL_SNAPSHOT,
      now: () => "2026-12-06T12:00:00.000Z",
      random: (n) => new Uint8Array(n).fill(rnd++),
    };

    registerProposalCommands(pi, deps);
    expect(proposeTool).toBeDefined();

    const propRes = await proposeTool!.execute("call-1", {
      step_anchor: "plan-a-step-1",
      label: "Trim reads",
      target: { kind: "tool", id: TOOL_ID },
      inputs: [{ slot: "reads", src: "hdca", id: "4b6e2f1a9c3d5e70" }],
      overrides: [{ param: "threads", value: 4, rationale: "four cores" }],
      predicate: { kind: "exists_with_ext", ext: "fastqsanger" },
    });

    expect(isProposalCardDetails(propRes.details)).toBe(true);
    const card = propRes.details as ProposalCardDetails;
    expect(card.kind).toBe(PROPOSAL_CARD_KIND);
    expect(card.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(card.target.resolvedVersion).toBe(TOOL_SNAPSHOT.version);
    expect(card.inputs[0].mappedOver).toBe(true);
    expect(card.status).toBe("pending");

    const ctx = {
      mode: "rpc",
      hasUI: false,
      ui: {
        notify: () => {},
        setWidget: (key: string, lines: string[] | undefined) => widgets.push({ key, lines }),
      },
    };

    await commands.get("approve")!(`${card.proposalId} --yes`, ctx);
    expect(widgets).toHaveLength(1);
    expect(widgets[0].key).toBe(OrbitWidgetKey.ProposalStatus);
    const approvedUpdate = decodeJsonWidget<ProposalStatusUpdate>(widgets[0].lines);
    expect(isProposalStatusUpdate(approvedUpdate)).toBe(true);
    expect(approvedUpdate.proposalId).toBe(card.proposalId);
    expect(approvedUpdate.status).toBe("approved");
    expect(approvedUpdate.specRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(approvedUpdate.attemptId).toBeTruthy();

    await commands.get("revoke")!(card.proposalId, ctx);
    expect(widgets).toHaveLength(2);
    expect(widgets[1].key).toBe(OrbitWidgetKey.ProposalStatus);
    const revokedUpdate = decodeJsonWidget<ProposalStatusUpdate>(widgets[1].lines);
    expect(isProposalStatusUpdate(revokedUpdate)).toBe(true);
    expect(revokedUpdate.proposalId).toBe(card.proposalId);
    expect(revokedUpdate.status).toBe("revoked");
  });

  it("emits revoked ProposalStatus on automatic notebook drift and refreshed details on re-approval", async () => {
    let proposeTool: { execute: (...a: any[]) => Promise<{ details: unknown }> } | undefined;
    const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
    const widgets: Array<{ key: string; lines: string[] | undefined }> = [];

    const pi = {
      registerTool: (t: any) => {
        if (t.name === "loom_propose") proposeTool = t;
      },
      registerCommand: (name: string, c: any) => commands.set(name, c.handler),
      on: () => {},
      sendUserMessage: () => {},
    } as never;

    const deps: ProposalDeps = {
      registry: () => session,
      notebookPath: () => nb,
      galaxyUrl: () => SERVER,
      historyId: () => "df8fe5ddadbf3ab1",
      fetcher: () => async () => TOOL_SNAPSHOT,
      now: () => "2026-12-06T12:00:00.000Z",
      random: (n) => new Uint8Array(n).fill(rnd++),
    };

    registerProposalCommands(pi, deps);

    const propRes = await proposeTool!.execute("call-1", {
      step_anchor: "plan-a-step-1",
      label: "Trim reads",
      target: { kind: "tool", id: TOOL_ID },
      inputs: [{ slot: "reads", src: "hda", id: "4b6e2f1a9c3d5e70" }],
      overrides: [{ param: "threads", value: 4, rationale: "four cores" }],
      predicate: { kind: "manual" },
    });
    const card = propRes.details as ProposalCardDetails;

    const ctx = {
      mode: "rpc",
      hasUI: false,
      ui: {
        notify: () => {},
        setWidget: (key: string, lines: string[] | undefined) => widgets.push({ key, lines }),
      },
    };

    setNotebookPath(nb);
    await reemitNotebookIfChanged();

    await commands.get("approve")!(`${card.proposalId} --yes`, ctx);
    expect(widgets).toHaveLength(1);
    const firstApprove = decodeJsonWidget<ProposalStatusUpdate>(widgets[0].lines);
    expect(firstApprove.status).toBe("approved");
    expect(firstApprove.contentDigest).toBe(card.contentDigest);
    expect(firstApprove.details?.historyId).toBe("df8fe5ddadbf3ab1");

    // Edit the proposal in the notebook -> drift automatically revokes and pushes widget update
    const edited = fs.readFileSync(nb, "utf8").replace("df8fe5ddadbf3ab1", "1122334455667788");
    fs.writeFileSync(nb, edited);
    await reemitNotebookIfChanged();

    expect(widgets).toHaveLength(2);
    const driftRevoke = decodeJsonWidget<ProposalStatusUpdate>(widgets[1].lines);
    expect(driftRevoke.proposalId).toBe(card.proposalId);
    expect(driftRevoke.status).toBe("revoked");

    // Clicking /revoke after drift is idempotent and still emits revoked status
    await commands.get("revoke")!(card.proposalId, ctx);
    expect(widgets).toHaveLength(3);
    expect(decodeJsonWidget<ProposalStatusUpdate>(widgets[2].lines).status).toBe("revoked");

    // Re-approving emits the updated contentDigest and refreshed details
    await commands.get("approve")!(`${card.proposalId} --yes`, ctx);
    expect(widgets).toHaveLength(4);
    const reApprove = decodeJsonWidget<ProposalStatusUpdate>(widgets[3].lines);
    expect(reApprove.status).toBe("approved");
    expect(reApprove.contentDigest).not.toBe(card.contentDigest);
    expect(reApprove.details?.historyId).toBe("1122334455667788");
  });

  it("loadSessionHistory preserves ProposalCardDetails from Pi top-level role=toolResult entries", () => {
    const details = sampleCard();
    const sessionFile = path.join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "message",
        message: { role: "user", content: [{ type: "text", text: "Trim reads" }] },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-prop-1", name: "loom_propose" }],
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-prop-1",
          toolName: "loom_propose",
          content: [{ type: "text", text: "Proposed prop-a1b2c3" }],
          details,
          isError: false,
        },
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join("\n") + "\n");

    const segments = loadSessionHistory(sessionFile);
    const assistant = segments.find((s) => s.role === "assistant");
    expect(assistant?.tools).toHaveLength(1);
    expect(assistant?.tools?.[0].resultText).toBe("Proposed prop-a1b2c3");
    expect(isProposalCardDetails(assistant?.tools?.[0].details)).toBe(true);
    expect((assistant?.tools?.[0].details as ProposalCardDetails).proposalId).toBe("prop-a1b2c3");
  });
});
