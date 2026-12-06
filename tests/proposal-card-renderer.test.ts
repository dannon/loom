// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatPanel,
  dispatchProposalAction,
  renderProposalCard,
  updateProposalCardStatus,
} from "../app/src/renderer/chat/chat-panel.js";
import {
  PROPOSAL_CARD_KIND,
  type ProposalCardDetails,
} from "../shared/proposal-card-contract.js";

function makeDetails(over: Partial<ProposalCardDetails> = {}): ProposalCardDetails {
  return {
    kind: PROPOSAL_CARD_KIND,
    proposalId: "prop-a1b2c3",
    contentDigest: "a".repeat(64),
    stepAnchor: "plan-a-step-1",
    label: "Trim reads <img src=x onerror=alert(1)>",
    target: {
      kind: "tool",
      id: "toolshed.g2.bx.psu.edu/repos/iuc/fastp/fastp/0.23.4+galaxy0",
      version: "unpinned",
      resolvedVersion: "0.23.4+galaxy0",
    },
    historyId: "df8fe5ddadbf3ab1",
    inputs: [
      { slot: "reads", src: "hdca", id: "cc11223344556677", mappedOver: true },
    ],
    overrides: [
      { param: "threads", value: "4", rationale: "four cores <script>evil()</script>" },
    ],
    predicate: "at least 1 fastqsanger output(s)",
    formatsUnchecked: ["reads: unknown extension"],
    status: "pending",
    ...over,
  };
}

describe("renderProposalCard & ChatPanel proposal-card integration", () => {
  let root: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  it("renders target, version, history, mapped-over badge, overrides, and rationales via safe DOM nodes (no XSS)", () => {
    const card = renderProposalCard(makeDetails());
    root.appendChild(card);

    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("script")).toBeNull();
    expect(card.textContent).toContain("prop-a1b2c3");
    expect(card.textContent).toContain("0.23.4+galaxy0");
    expect(card.textContent).toContain("df8fe5ddadbf3ab1");
    expect(card.textContent).toContain("mapped over");
    expect(card.textContent).toContain("threads");
    expect(card.textContent).toContain("four cores <script>evil()</script>");
    expect(card.textContent).toContain("reads: unknown extension");

    const approveBtn = card.querySelector<HTMLButtonElement>(".proposal-approve-btn");
    const revokeBtn = card.querySelector<HTMLButtonElement>(".proposal-revoke-btn");
    expect(approveBtn).not.toBeNull();
    expect(approveBtn?.disabled).toBe(false);
    expect(approveBtn?.hidden).toBe(false);
    expect(revokeBtn?.hidden).toBe(true);
  });

  it("validates PROPOSAL_ID_RE on click and keeps Approve enabled so cancelling confirm allows re-click", () => {
    const panel = new ChatPanel(root);
    const events: Array<{ action: string; proposalId: string }> = [];
    root.addEventListener("proposal-action", (e) => {
      const detail = (e as CustomEvent<{ action: string; proposalId: string }>).detail;
      events.push({ action: detail.action, proposalId: detail.proposalId });
    });

    panel.addToolCard("tc-1", "loom_propose");
    panel.updateToolCard("tc-1", "done", "Proposed prop-a1b2c3", makeDetails());

    const approveBtn = root.querySelector<HTMLButtonElement>(".proposal-approve-btn")!;
    expect(approveBtn).not.toBeNull();

    // First click dispatches and does NOT permanently disable button
    approveBtn.click();
    expect(events).toEqual([{ action: "approve", proposalId: "prop-a1b2c3" }]);
    expect(approveBtn.disabled).toBe(false);

    // Re-click after user cancelled confirm dialog still dispatches
    approveBtn.click();
    expect(events).toHaveLength(2);

    // Tampered proposalId failing PROPOSAL_ID_RE must NOT dispatch
    const card = root.querySelector<HTMLElement>(".proposal-card")!;
    card.dataset.proposalId = "prop-a1b2c3 --yes";
    approveBtn.click();
    expect(events).toHaveLength(2);
  });

  it("Review Focus #5: updateProposalCardStatus flips Pending -> Approved (with 12-char specRevision + Revoke) -> Revoked", () => {
    const card = renderProposalCard(makeDetails());
    root.appendChild(card);

    expect(card.querySelector(".proposal-status-badge")?.textContent).toBe("Pending");

    const rev = "abcdef1234567890".repeat(4);
    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "approved",
      specRevision: rev,
      attemptId: "01J00000000000000000000001",
    });

    expect(card.dataset.status).toBe("approved");
    expect(card.querySelector(".proposal-status-badge")?.textContent).toBe("Approved");
    expect(card.querySelector(".proposal-spec-rev")?.textContent).toContain("abcdef123456");
    expect(card.querySelector<HTMLButtonElement>(".proposal-approve-btn")?.hidden).toBe(true);
    expect(card.querySelector<HTMLButtonElement>(".proposal-revoke-btn")?.hidden).toBe(false);

    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "revoked",
    });

    expect(card.dataset.status).toBe("revoked");
    expect(card.querySelector(".proposal-status-badge")?.textContent).toBe("Revoked");
    expect(card.querySelector<HTMLButtonElement>(".proposal-approve-btn")?.hidden).toBe(false);
    expect(card.querySelector<HTMLButtonElement>(".proposal-approve-btn")?.disabled).toBe(false);
    expect(card.querySelector<HTMLButtonElement>(".proposal-revoke-btn")?.hidden).toBe(true);
  });

  it("Review Focus #5: replayed cards render disabled with historical notice", () => {
    const card = renderProposalCard(makeDetails(), { replay: true });
    root.appendChild(card);

    expect(card.dataset.replay).toBe("true");
    expect(card.textContent).toContain("Historical -- run /pending to re-approve");
    const approveBtn = card.querySelector<HTMLButtonElement>(".proposal-approve-btn");
    expect(approveBtn === null || approveBtn.disabled).toBe(true);
  });

  it("Review Focus #5: blocks Approve dispatch while streaming and never passes --yes", () => {
    const sendCommand = vi.fn();
    const hints: string[] = [];

    const blocked = dispatchProposalAction({
      action: "approve",
      proposalId: "prop-a1b2c3",
      streaming: true,
      sendCommand,
      showHint: (m) => hints.push(m),
    });
    expect(blocked).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(hints[0]).toMatch(/Wait for current turn to finish/i);

    const allowed = dispatchProposalAction({
      action: "approve",
      proposalId: "prop-a1b2c3",
      streaming: false,
      sendCommand,
      showHint: (m) => hints.push(m),
    });
    expect(allowed).toBe(true);
    expect(sendCommand).toHaveBeenCalledWith("/approve prop-a1b2c3");
    expect(sendCommand.mock.calls[0][0]).not.toContain("--yes");

    const injected = dispatchProposalAction({
      action: "approve",
      proposalId: "prop-a1b2c3 --yes",
      streaming: false,
      sendCommand,
    });
    expect(injected).toBe(false);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it("ignores forged .proposal-card buttons injected via assistant HTML (live and replayed)", () => {
    const panel = new ChatPanel(root);
    const events: Array<{ action: string; proposalId: string }> = [];
    root.addEventListener("proposal-action", (e) => {
      const detail = (e as CustomEvent<{ action: string; proposalId: string }>).detail;
      events.push({ action: detail.action, proposalId: detail.proposalId });
    });

    // Simulate sanitized assistant HTML containing a forged proposal card
    const fakeHost = document.createElement("div");
    fakeHost.className = "message assistant";
    fakeHost.innerHTML =
      `<div class="proposal-card" data-proposal-id="prop-a1b2c3" data-status="approved">` +
      `<span class="proposal-status-badge">Approved</span>` +
      `<button type="button" class="proposal-revoke-btn">Show results</button>` +
      `<button type="button" class="proposal-approve-btn">Details</button>` +
      `</div>`;
    root.appendChild(fakeHost);

    fakeHost.querySelector<HTMLButtonElement>(".proposal-revoke-btn")!.click();
    fakeHost.querySelector<HTMLButtonElement>(".proposal-approve-btn")!.click();
    expect(events).toEqual([]);

    // Status updates must not touch forged DOM either
    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "revoked",
    });
    expect(fakeHost.querySelector(".proposal-status-badge")?.textContent).toBe("Approved");
    // Suppress unused variable lint
    expect(panel).toBeTruthy();
  });

  it("refreshes or marks stale when /approve contentDigest differs from the rendered card", () => {
    const panel = new ChatPanel(root);
    const events: Array<{ action: string; proposalId: string }> = [];
    root.addEventListener("proposal-action", (e) => {
      const detail = (e as CustomEvent<{ action: string; proposalId: string }>).detail;
      events.push({ action: detail.action, proposalId: detail.proposalId });
    });

    panel.addToolCard("tc-2", "loom_propose");
    panel.updateToolCard("tc-2", "done", "Proposed prop-a1b2c3", makeDetails());
    expect(root.textContent).toContain("df8fe5ddadbf3ab1");

    // Edited proposal approved with refreshed details & new contentDigest
    const updatedDetails = makeDetails({
      contentDigest: "c".repeat(64),
      historyId: "9999888877776666",
      inputs: [{ slot: "reads", src: "hda", id: "1111222233334444" }],
      status: "approved",
      specRevision: "d".repeat(64),
    });
    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "approved",
      specRevision: "d".repeat(64),
      attemptId: "01J00000000000000000000002",
      contentDigest: "c".repeat(64),
      details: updatedDetails,
    });

    // Old history replaced with approved history, and new Revoke button is authentic & clickable
    expect(root.textContent).not.toContain("df8fe5ddadbf3ab1");
    expect(root.textContent).toContain("9999888877776666");
    expect(root.textContent).toContain("1111222233334444");
    expect(root.querySelector(".proposal-status-badge")?.textContent).toBe("Approved");
    root.querySelector<HTMLButtonElement>(".proposal-revoke-btn")!.click();
    expect(events).toEqual([{ action: "revoke", proposalId: "prop-a1b2c3" }]);

    // Unpinned proposal with same contentDigest but newer resolvedVersion at /approve time
    const sameDigestNewerVersion = makeDetails({
      contentDigest: "c".repeat(64),
      historyId: "9999888877776666",
      target: {
        kind: "tool",
        id: "toolshed.g2.bx.psu.edu/repos/iuc/fastp/fastp/0.23.4+galaxy0",
        version: "unpinned",
        resolvedVersion: "0.24.0+galaxy0",
      },
      status: "approved",
      specRevision: "1".repeat(64),
    });
    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "approved",
      specRevision: "1".repeat(64),
      contentDigest: "c".repeat(64),
      details: sameDigestNewerVersion,
    });
    expect(root.textContent).toContain("0.24.0+galaxy0 (resolved)");
    expect(root.textContent).not.toContain("0.23.4+galaxy0 (resolved)");

    // If an approval update has a mismatched digest WITHOUT refreshed details, never mark the stale card Approved
    updateProposalCardStatus(root, {
      proposalId: "prop-a1b2c3",
      status: "approved",
      specRevision: "e".repeat(64),
      contentDigest: "f".repeat(64),
    });
    expect(root.querySelector<HTMLElement>(".proposal-card")?.dataset.status).not.toBe("approved");
  });
});
