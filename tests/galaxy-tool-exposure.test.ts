import { afterEach, describe, expect, it, vi } from "vitest";
import { allOperations } from "@galaxyproject/galaxy-ops";
import {
  COMPACT_CONTEXT_WINDOW_MAX,
  DEFERRED_GALAXY_OPS,
  DEFERRED_ORBIT_TOOLS,
  GUARD_REQUIRED_GALAXY_OPS,
  galaxyOpExposure,
  isCompactContextWindow,
  orbitToolExposure,
  reconcileDeferredActiveTools,
} from "../extensions/orbit/galaxy-tool-exposure";
import { createGalaxyOpsToolSource } from "../extensions/orbit/galaxy-ops-tools";
import { buildDeferredToolsBlock, setupContextInjection } from "../extensions/orbit/context";
import { orbitMcpServers } from "../extensions/orbit/mcp-servers";
import {
  armLessonProposal,
  disarmLessonProposal,
  resetLessonProposalArming,
  setLessonProposalActivationHooks,
} from "../extensions/orbit/lessons/propose";
import {
  profileFromEnv,
  setCapabilityProfile,
  type CapabilityProfile,
} from "../shared/capability-profile.js";

afterEach(() => {
  setCapabilityProfile(null);
  setLessonProposalActivationHooks(null);
  resetLessonProposalArming();
});

describe("galaxy-tool-exposure", () => {
  it("keeps every guard-referenced Galaxy op direct even when deferredTools is enabled", () => {
    for (const opName of GUARD_REQUIRED_GALAXY_OPS) {
      expect(
        galaxyOpExposure(opName, { notebookMode: "file", deferredTools: true }),
        opName,
      ).toBe("direct");
      expect(
        galaxyOpExposure(opName, { notebookMode: "page", deferredTools: true }),
        opName,
      ).toBe("direct");
    }
  });

  it("keeps upload_file hidden regardless of deferredTools or notebookMode", () => {
    expect(galaxyOpExposure("upload_file", { notebookMode: "file", deferredTools: true })).toBe(
      "hidden",
    );
    expect(galaxyOpExposure("upload_file", { notebookMode: "page", deferredTools: false })).toBe(
      "hidden",
    );
  });

  it("falls back every non-hidden Galaxy op to direct when deferredTools is false", () => {
    for (const op of allOperations) {
      const expected = op.name === "upload_file" ? "hidden" : "direct";
      expect(
        galaxyOpExposure(op.name, { notebookMode: "file", deferredTools: false }),
        op.name,
      ).toBe(expected);
    }
  });

  it("defers page ops on file notebooks but keeps get_page and update_page direct on page notebooks", () => {
    expect(galaxyOpExposure("get_page", { notebookMode: "file", deferredTools: true })).toBe(
      "deferred",
    );
    expect(galaxyOpExposure("update_page", { notebookMode: "file", deferredTools: true })).toBe(
      "deferred",
    );
    expect(galaxyOpExposure("get_page", { notebookMode: "page", deferredTools: true })).toBe(
      "direct",
    );
    expect(galaxyOpExposure("update_page", { notebookMode: "page", deferredTools: true })).toBe(
      "direct",
    );
    // Page revision/list tools remain deferred even on page notebooks.
    expect(
      galaxyOpExposure("list_page_revisions", { notebookMode: "page", deferredTools: true }),
    ).toBe("deferred");
  });

  it("defers every declared long-tail Galaxy op and never overlaps GUARD_REQUIRED_GALAXY_OPS", () => {
    for (const name of DEFERRED_GALAXY_OPS) {
      expect(GUARD_REQUIRED_GALAXY_OPS.has(name), name).toBe(false);
      expect(galaxyOpExposure(name, { notebookMode: "file", deferredTools: true }), name).toBe(
        "deferred",
      );
    }
  });

  it("defers low-frequency Orbit tools only when deferredTools is true", () => {
    for (const name of DEFERRED_ORBIT_TOOLS) {
      expect(orbitToolExposure(name, true), name).toBe("deferred");
      expect(orbitToolExposure(name, false), name).toBe("direct");
    }
    expect(orbitToolExposure("loom_propose", true)).toBe("direct");
    expect(orbitToolExposure("skills_fetch", true)).toBe("direct");
  });

  it("wires galaxyOpExposure through createGalaxyOpsToolSource", () => {
    const source = createGalaxyOpsToolSource({
      notebookMode: "file",
      deferredTools: true,
    });
    const tools = source.tools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("upload_file")?.exposure).toBe("hidden");
    expect(byName.get("recommend_iwc_workflows")?.exposure).toBe("direct");
    expect(byName.get("run_tool")?.exposure).toBe("direct");
    expect(byName.get("get_tool_citations")?.exposure).toBe("deferred");
    expect(byName.get("update_page")?.exposure).toBe("deferred");
  });

  it("activates tool_search when present without clobbering active tools, and falls back to activating deferred tools when tool_search is absent", () => {
    const withSearch = reconcileDeferredActiveTools({
      activeTools: ["read", "run_tool", "custom_activated"],
      allTools: [
        { name: "read", exposure: "direct" },
        { name: "run_tool", exposure: "direct" },
        { name: "tool_search", exposure: "model-only" },
        { name: "get_tool_citations", exposure: "deferred" },
        { name: "upload_file", exposure: "hidden" },
      ],
    });
    expect(withSearch).toEqual(["read", "run_tool", "custom_activated", "tool_search"]);

    const withoutSearch = reconcileDeferredActiveTools({
      activeTools: ["read", "run_tool"],
      allTools: [
        { name: "read", exposure: "direct" },
        { name: "run_tool", exposure: "direct" },
        { name: "get_tool_citations", exposure: "deferred" },
        { name: "list_pages", exposure: "deferred" },
        { name: "upload_file", exposure: "hidden" },
      ],
    });
    expect(withoutSearch).toEqual(["read", "run_tool", "get_tool_citations", "list_pages"]);
  });

  it("classifies compact context windows accurately", () => {
    expect(COMPACT_CONTEXT_WINDOW_MAX).toBe(48_000);
    expect(isCompactContextWindow(32_000)).toBe(true);
    expect(isCompactContextWindow(48_000)).toBe(true);
    expect(isCompactContextWindow(64_000)).toBe(false);
    expect(isCompactContextWindow(128_000)).toBe(false);
    expect(isCompactContextWindow(undefined)).toBe(false);
  });

  it("sets deferredTools: true on Node profileFromEnv and defers brc-analytics MCP when deferredTools is true", () => {
    expect(profileFromEnv({}).deferredTools).toBe(true);
    expect(orbitMcpServers({ deferredTools: true })["brc-analytics"].exposure).toBe("deferred");
    expect(orbitMcpServers({ deferredTools: false })["brc-analytics"].exposure).toBe("direct");

    const workerProfile: CapabilityProfile = {
      shell: false,
      files: false,
      notebook: "page",
      network: false,
      mcpServers: false,
      ui: "worker",
      deferredTools: false,
    };
    setCapabilityProfile(workerProfile);
    expect(orbitMcpServers()["brc-analytics"].exposure).toBe("direct");
  });

  it("notifies activation hooks when lesson_propose is armed and disarmed", () => {
    const onArm = vi.fn();
    const onDisarm = vi.fn();
    setLessonProposalActivationHooks({ onArm, onDisarm });

    const arming = armLessonProposal("explicit");
    expect(onArm).toHaveBeenCalledTimes(1);
    expect(onDisarm).not.toHaveBeenCalled();

    disarmLessonProposal(arming);
    expect(onDisarm).toHaveBeenCalledTimes(1);

    armLessonProposal("user_correction");
    resetLessonProposalArming();
    expect(onArm).toHaveBeenCalledTimes(2);
    expect(onDisarm).toHaveBeenCalledTimes(2);
  });

  it("emits the tool_search pointer only when deferredTools is enabled", () => {
    expect(buildDeferredToolsBlock()).toContain("tool_search");
    setCapabilityProfile({
      shell: false,
      files: false,
      notebook: "page",
      network: false,
      mcpServers: false,
      ui: "worker",
      deferredTools: false,
    });
    expect(buildDeferredToolsBlock()).toBe("");
  });

  it("switches to compact system prompt on <=48K context windows while preserving core Orbit invariants", async () => {
    vi.stubEnv("GALAXY_URL", "https://galaxy.example.org");
    vi.stubEnv("GALAXY_API_KEY", "fixture-key");
    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      setupContextInjection({
        on: (event: string, h: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          handlers.set(event, h),
      } as never);
      const beforeAgentStart = handlers.get("before_agent_start")!;

      const standard = (await beforeAgentStart(
        {},
        {
          cwd: process.cwd(),
          model: { id: "claude-test", provider: "anthropic", contextWindow: 128_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };

      const compact = (await beforeAgentStart(
        {},
        {
          cwd: process.cwd(),
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_768 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };

      expect(compact.systemPrompt.length).toBeLessThan(standard.systemPrompt.length * 0.45);
      for (const required of [
        "## Operating discipline",
        "## Verification before completion",
        "Evidence comes before assertion",
        "## Project model and plan sections",
        "## Parameter review",
        "## Notebook writes",
        "## Deferred tools (`tool_search`)",
        "recommend_iwc_workflows",
        "get_tool_input_template",
        "udt-authoring",
        "upload_file_from_url",
        "fasterq_dump",
      ]) {
        expect(compact.systemPrompt, required).toContain(required);
      }
      expect(compact.systemPrompt).not.toContain("### Verification examples");
      expect(compact.systemPrompt).not.toContain("### Plan section template");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
