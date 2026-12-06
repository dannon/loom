import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ORBIT_LEDGER_CONTEXT_TYPE,
  setupContextInjection,
} from "../extensions/orbit/context";
import {
  closeSessionRegistry,
  openSessionRegistry,
  type SessionRegistry,
} from "../extensions/orbit/registry-runtime";
import { approveProposal, revokeProposal } from "../extensions/orbit/registry-proposal";
import { resetState, setCurrentHistoryId, setNotebookPath } from "../extensions/orbit/state";
import { SERVER, tmpAnalysisDir } from "./registry-fixtures";
import { TOOL_SNAPSHOT, toolProposal } from "./registry-proposal-fixtures";

type ContextMsg = { role: string; customType?: string; content: string };

let dir: string;
let nb: string;
let session: SessionRegistry;
let contextHandler:
  | ((event: { messages: ContextMsg[] }, ctx: unknown) => Promise<{ messages: ContextMsg[] }>)
  | undefined;

beforeEach(() => {
  dir = tmpAnalysisDir();
  nb = path.join(dir, "notebook.md");
  fs.writeFileSync(
    nb,
    "# Analysis\n\n## Plan A: QC [remote]\n\n- [ ] 1. **Trim** {#plan-a-step-1} -- fastp\n",
  );
  resetState();
  setNotebookPath(nb);
  setCurrentHistoryId("df8fe5ddadbf3ab1");
  session = openSessionRegistry({
    analysisDir: dir,
    sessionId: "s-ledger",
    serverUrl: SERVER,
    heartbeatMs: null,
  }).session;

  contextHandler = undefined;
  const pi = {
    on: (event: string, fn: any) => {
      if (event === "context") contextHandler = fn;
    },
  } as never;
  setupContextInjection(pi);
});

afterEach(() => {
  closeSessionRegistry();
  resetState();
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeCtx(branch: unknown[]) {
  return {
    sessionManager: {
      getBranch: () => branch,
    },
  };
}

describe("compaction-ledger context hook (Review Focus #6)", () => {
  it("injects zero ledger messages on a short uncompacted session", async () => {
    const res = await contextHandler!(
      { messages: [{ role: "user", content: "What next?" }] },
      makeCtx([{ type: "message", message: { role: "user", content: "hi" } }]),
    );
    expect(res.messages.some((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE)).toBe(false);
    expect(res.messages.at(-1)?.role).toBe("user");
  });

  it("injects ledger right before notebook context on a compacted branch, reflects live revocations, and drops it on uncompacted branch", async () => {
    const prop = toolProposal({ proposalId: "prop-a1b2c3" });
    const approved = approveProposal(session.store, {
      proposal: prop,
      snapshot: TOOL_SNAPSHOT,
      assertionDefinitions: new Map(),
      now: "2026-12-06T12:00:00.000Z",
    });
    expect(approved.ok).toBe(true);

    const compactedCtx = makeCtx([
      { type: "compaction", summary: "earlier turns" },
      { type: "message", message: { role: "user", content: "continue" } },
    ]);

    const res1 = await contextHandler!(
      { messages: [{ role: "user", content: "continue" }] },
      compactedCtx,
    );
    const ledgerIdx = res1.messages.findIndex((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE);
    const nbIdx = res1.messages.findIndex((m) => m.customType === "loom-notebook-context");
    expect(ledgerIdx).toBeGreaterThanOrEqual(0);
    expect(nbIdx).toBeGreaterThan(ledgerIdx);
    expect(res1.messages.at(-1)).toEqual({ role: "user", content: "continue" });
    expect(res1.messages[ledgerIdx].content).toContain("prop-a1b2c3");

    // Revoking immediately removes the approval from the next turn's live ledger
    revokeProposal(session.store, "prop-a1b2c3");
    const res2 = await contextHandler!({ messages: res1.messages }, compactedCtx);
    const ledger2 = res2.messages.find((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE);
    expect(ledger2?.content).not.toContain("prop-a1b2c3");

    // Switching to an uncompacted branch drops the ledger message completely
    const res3 = await contextHandler!(
      { messages: res2.messages },
      makeCtx([{ type: "message", message: { role: "user", content: "fresh branch" } }]),
    );
    expect(res3.messages.some((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE)).toBe(false);
  });

  it("injects ledger when the notebook middle is elided even without a compaction entry", async () => {
    const longNotebook =
      "# Analysis\n\n## Plan A: Big Analysis [remote]\n\n- [ ] 1. **Trim** {#plan-a-step-1}\n\n" +
      "## Notes\n\n" +
      "Detailed log line about sequencing QC metrics and trimming parameters.\n".repeat(400);
    fs.writeFileSync(nb, longNotebook);

    const res = await contextHandler!(
      { messages: [{ role: "user", content: "summarize" }] },
      makeCtx([{ type: "message", message: { role: "user", content: "summarize" } }]),
    );
    const ledger = res.messages.find((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE);
    expect(ledger).toBeDefined();
    expect(ledger?.content).toContain("Big Analysis");
    expect(res.messages.at(-1)?.content).toBe("summarize");
  });

  it("does not emit a stale approval if revocation happens while reading the notebook asynchronously", async () => {
    const prop = toolProposal({ proposalId: "prop-a1b2c3" });
    const approved = approveProposal(session.store, {
      proposal: prop,
      snapshot: TOOL_SNAPSHOT,
      assertionDefinitions: new Map(),
      now: "2026-12-06T12:00:00.000Z",
    });
    expect(approved.ok).toBe(true);

    // Trigger context hook while revoking immediately on the same tick (before async read resolves)
    const compactedCtx = makeCtx([
      { type: "compaction", summary: "earlier turns" },
      { type: "message", message: { role: "user", content: "continue" } },
    ]);
    const pending = contextHandler!(
      { messages: [{ role: "user", content: "continue" }] },
      compactedCtx,
    );
    revokeProposal(session.store, "prop-a1b2c3");
    const res = await pending;
    const ledger = res.messages.find((m) => m.customType === ORBIT_LEDGER_CONTEXT_TYPE);
    expect(ledger?.content ?? "").not.toContain("prop-a1b2c3");
  });
});
