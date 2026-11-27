import { describe, expect, it } from "vitest";
import {
  appendProposalBlock,
  findInvocationBlocks,
  findProposalBlocks,
  proposalSightings,
  renderProposalBlock,
  setProposalSpecRevision,
} from "../extensions/orbit/notebook-writer";
import {
  MAX_PROPOSAL_FIELD,
  MAX_PROPOSAL_OVERRIDES_FIELD,
} from "../extensions/orbit/registry-proposal";
import { queryTabularProposal, toolProposal } from "./registry-proposal-fixtures";

const NOTEBOOK = "# Analysis\n\n## Plan A: QC [remote]\n\n- [ ] 1. Trim {#plan-a-step-1}\n";

describe("loom-proposal block", () => {
  it("round-trips through render and parse", () => {
    const p = toolProposal({ templateDigest: "a".repeat(64), createdAt: "2026-10-07T12:00:00Z" });
    const content = appendProposalBlock(NOTEBOOK, p);
    const blocks = findProposalBlocks(content);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].errors).toEqual([]);
    expect(blocks[0].proposal).toEqual(p);
    expect(content.startsWith(NOTEBOOK.trimEnd())).toBe(true);
  });

  it("keeps a label with a colon or a newline on one line", () => {
    const p = toolProposal({ label: "Trim: reads\nspec_revision: forged" });
    const rendered = renderProposalBlock(p);
    expect(rendered.split("\n").filter((l) => l.startsWith("spec_revision"))).toEqual([]);
    expect(findProposalBlocks(rendered)[0].proposal?.label).toBe(p.label);
  });

  it("refuses a step anchor that would break the line", () => {
    expect(() => renderProposalBlock(toolProposal({ stepAnchor: "a\nb" }))).toThrow(/step_anchor/);
  });

  it("ignores keys it doesn't know, so a newer Loom's block still reads", () => {
    const rendered = renderProposalBlock(toolProposal()).replace(
      "history_id:",
      "budget_hint: 3\nhistory_id:",
    );
    expect(findProposalBlocks(rendered)[0].proposal).toEqual(toolProposal());
  });

  it("does not hand back a spec_revision, forged or real (the registry is the truth)", () => {
    const rendered = renderProposalBlock(toolProposal(), { specRevision: "f".repeat(64) });
    expect(rendered).toContain(`spec_revision: ${"f".repeat(64)}`);
    const block = findProposalBlocks(rendered)[0];
    expect(block.proposal).toEqual(toolProposal());
    expect(JSON.stringify(block)).not.toContain("ffffffff");
  });

  it("an approval written into the block is just an unknown key", () => {
    const rendered = renderProposalBlock(toolProposal()).replace(
      "```\n",
      'approval: {"status":"live","by":"user"}\n```\n',
    );
    const block = findProposalBlocks(rendered.replace(/```\n$/, "```"))[0];
    expect(block.proposal).toEqual(toolProposal());
  });

  it("reports a block it can't read, but still knows the id it claims", () => {
    const broken = renderProposalBlock(toolProposal()).replace(/^inputs: .*$/m, "inputs: [oops");
    const [block] = findProposalBlocks(broken);
    expect(block.proposal).toBeNull();
    expect(block.proposalId).toBe("prop-abc123");
    expect(block.errors).toEqual(["inputs is not valid JSON"]);
    expect(proposalSightings(broken)).toEqual([{ proposalId: "prop-abc123", proposal: null }]);
  });

  it("refuses to append a second block under an id the notebook has", () => {
    const once = appendProposalBlock(NOTEBOOK, toolProposal());
    expect(() => appendProposalBlock(once, toolProposal())).toThrow(/already in the notebook/);
  });

  it("does not swallow a following block or the user's prose", () => {
    const content =
      appendProposalBlock(NOTEBOOK, toolProposal()) +
      "\nSome notes.\n\n```loom-invocation\ninvocation_id: i1\nnotebook_anchor: a\nlabel: x\nsubmitted_at: t\nstatus: in_progress\n```\n";
    expect(findProposalBlocks(content)).toHaveLength(1);
    expect(findInvocationBlocks(content)).toHaveLength(1);
  });

  it("goes in ahead of an unclosed fence rather than after it", () => {
    const orphan = NOTEBOOK + "\n```loom-job\njob_id: j1\n\nprose the user wrote\n";
    const content = appendProposalBlock(orphan, toolProposal());
    const at = content.indexOf("```orbit-proposal");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(content.indexOf("```loom-job"));
    expect(content).toContain("prose the user wrote");
  });

  it("reads a block an older release wrote under the loom- prefix", () => {
    const written = renderProposalBlock(toolProposal());
    const legacy = written.replace("```orbit-", "```loom-");
    expect(legacy).not.toBe(written);
    expect(findProposalBlocks(legacy)).toHaveLength(1);
  });
});

describe("loom-proposal field sizes (#677)", () => {
  it("round-trips Query Tabular's 17 overrides, ~5 KB serialised with a ~3 KB SQL query", () => {
    const p = queryTabularProposal();
    const serialised = JSON.stringify(p.overrides).length;
    expect(p.overrides).toHaveLength(17);
    expect(serialised).toBeGreaterThan(MAX_PROPOSAL_FIELD);
    expect(serialised).toBeGreaterThan(4500);
    expect(serialised).toBeLessThan(5500);
    const [block] = findProposalBlocks(appendProposalBlock(NOTEBOOK, p));
    expect(block.errors).toEqual([]);
    expect(block.proposal).toEqual(p);
  });

  it("refuses to write overrides its own reader couldn't read, naming the field and limit", () => {
    const p = queryTabularProposal({
      overrides: [
        { param: "sqlquery", value: "x".repeat(MAX_PROPOSAL_OVERRIDES_FIELD), rationale: "big" },
      ],
    });
    expect(() => appendProposalBlock(NOTEBOOK, p)).toThrow(
      new RegExp(
        `overrides is too long \\(\\d+ characters; the limit is ${MAX_PROPOSAL_OVERRIDES_FIELD}\\)`,
      ),
    );
  });

  it("round-trips a value or label with a line or paragraph separator in it", () => {
    // JSON.stringify leaves U+2028/U+2029 raw, and the line reader's `.` won't cross them.
    const sql = "SELECT 1;\u2028SELECT 2;\u2029";
    const p = queryTabularProposal({
      label: "counts\u2028per sample",
      overrides: [{ param: "sqlquery", value: sql, rationale: "pasted\u2028from a doc" }],
    });
    const content = appendProposalBlock(NOTEBOOK, p);
    expect(content).not.toMatch(/[\u2028\u2029]/);
    const [block] = findProposalBlocks(content);
    expect(block.errors).toEqual([]);
    expect(block.proposal).toEqual(p);
  });

  it("refuses a label over the tight cap at write time; the reader just drops it", () => {
    const p = toolProposal({ label: "x".repeat(MAX_PROPOSAL_FIELD + 1) });
    expect(() => appendProposalBlock(NOTEBOOK, p)).toThrow(
      `label is too long (${MAX_PROPOSAL_FIELD + 1} characters; the limit is ${MAX_PROPOSAL_FIELD})`,
    );
    const [block] = findProposalBlocks(renderProposalBlock(p));
    expect(block.proposal?.label).toBeUndefined();
    expect(block.errors).toEqual([
      `label is too long (${MAX_PROPOSAL_FIELD + 1} characters; the limit is ${MAX_PROPOSAL_FIELD})`,
    ]);
  });
});

describe("setProposalSpecRevision", () => {
  const rev = "c".repeat(64);

  it("adds the echo to the one block, touching nothing else", () => {
    const content = appendProposalBlock(NOTEBOOK, toolProposal());
    const next = setProposalSpecRevision(content, "prop-abc123", rev);
    expect(next).toBe(content.replace(/\n```\n$/, `\nspec_revision: ${rev}\n\`\`\`\n`));
    // Replacing, not stacking, on a second approval.
    const again = setProposalSpecRevision(next, "prop-abc123", "d".repeat(64));
    expect(again.match(/spec_revision:/g)).toHaveLength(1);
  });

  it("leaves the notebook alone when the id is missing or duplicated", () => {
    const content = appendProposalBlock(NOTEBOOK, toolProposal());
    expect(setProposalSpecRevision(content, "prop-zzzzzz", rev)).toBe(content);
    const dup = content + "\n" + renderProposalBlock(toolProposal());
    expect(setProposalSpecRevision(dup, "prop-abc123", rev)).toBe(dup);
  });
});

describe("setProposalSpecRevision(null)", () => {
  it("takes the echo back out after a revoke", () => {
    const content = appendProposalBlock(NOTEBOOK, toolProposal());
    const echoed = setProposalSpecRevision(content, "prop-abc123", "c".repeat(64));
    expect(setProposalSpecRevision(echoed, "prop-abc123", null)).toBe(content);
  });
});
