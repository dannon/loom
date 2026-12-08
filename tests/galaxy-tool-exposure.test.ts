import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
  proposeLesson,
  resetLessonProposalArming,
  setLessonProposalActivationHooks,
} from "../extensions/orbit/lessons/propose";
import { registerLessonProposeTool } from "../extensions/orbit/lessons/propose-tool";
import { registerSessionLifecycle } from "../extensions/orbit/session-lifecycle";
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
      expect(galaxyOpExposure(opName, { notebookMode: "file", deferredTools: true }), opName).toBe(
        "direct",
      );
      expect(galaxyOpExposure(opName, { notebookMode: "page", deferredTools: true }), opName).toBe(
        "direct",
      );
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

  it("defers every declared long-tail Galaxy op, never overlaps GUARD_REQUIRED_GALAXY_OPS, and only names real galaxy-ops operations", () => {
    const opNames = new Set(allOperations.map((op) => op.name));
    for (const name of GUARD_REQUIRED_GALAXY_OPS) {
      expect(opNames.has(name), `guard op exists: ${name}`).toBe(true);
    }
    for (const name of DEFERRED_GALAXY_OPS) {
      expect(opNames.has(name), `deferred op exists: ${name}`).toBe(true);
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

  it("emits the tool_search pointer only when deferredTools is enabled and tool_search is available", () => {
    expect(buildDeferredToolsBlock()).toContain("tool_search");
    expect(buildDeferredToolsBlock({ hasToolSearch: false })).toBe("");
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

  it("disarms lesson_propose after proposeLesson exhausts retries or completes without clobbering tool_search tools", async () => {
    vi.stubEnv("ORBIT_LESSONS", "on");
    try {
      let active = ["read", "run_tool", "tool_search", "get_tool_citations"];
      const registered: Array<{ name: string; defaultActive?: boolean }> = [];
      const pi = {
        getActiveTools: () => [...active],
        setActiveTools: (next: string[]) => {
          active = [...next];
        },
        registerTool: (tool: { name: string; defaultActive?: boolean }) => {
          registered.push(tool);
        },
      };

      registerLessonProposeTool(pi as never);
      expect(registered[0]).toMatchObject({ name: "lesson_propose", defaultActive: false });

      // Arming merges lesson_propose without clobbering get_tool_citations (activated via tool_search).
      armLessonProposal("explicit", { live: true });
      expect(active).toEqual([
        "read",
        "run_tool",
        "tool_search",
        "get_tool_citations",
        "lesson_propose",
      ]);

      // Two invalid proposals exhaust retriesLeft -> must disarm lesson_propose while keeping get_tool_citations!
      const badInput = {
        namespace: "invalid-ns",
        slug: "bad slug!",
        kind: "gotcha",
        stage: ["run"],
        trigger: "test",
        summary: "test",
        body: "test",
      } as never;
      const noopUi = {
        hasUI: false,
        select: async () => undefined,
        confirm: async () => false,
      };
      await proposeLesson(badInput, noopUi);
      expect(active).toContain("lesson_propose"); // 1 retry remaining
      await proposeLesson(badInput, noopUi);
      expect(active).toEqual(["read", "run_tool", "tool_search", "get_tool_citations"]);

      // Resumed session with stale lesson_propose in activeTools gets stripped by resetLessonProposalArming.
      active = ["read", "tool_search", "lesson_propose"];
      resetLessonProposalArming();
      expect(active).toEqual(["read", "tool_search"]);

      // Worker profile (deferredTools: false) clears activation hooks and omits defaultActive: false.
      setCapabilityProfile({
        shell: false,
        files: false,
        notebook: "page",
        network: false,
        mcpServers: false,
        ui: "worker",
        deferredTools: false,
      });
      registered.length = 0;
      const setCalls = vi.fn();
      registerLessonProposeTool({
        getActiveTools: () => [],
        setActiveTools: setCalls,
        registerTool: (tool: { name: string; defaultActive?: boolean }) => registered.push(tool),
      } as never);
      expect(registered[0].defaultActive).toBeUndefined();
      armLessonProposal("explicit");
      expect(setCalls).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("wires reconcileDeferredActiveTools into session_start and skips setActiveTools on worker profile", async () => {
    const runSessionStart = async (opts: {
      deferredTools: boolean;
      hasToolSearch: boolean;
      initialActive: string[];
    }) => {
      if (!opts.deferredTools) {
        setCapabilityProfile({
          shell: false,
          files: false,
          notebook: "page",
          network: false,
          mcpServers: false,
          ui: "worker",
          deferredTools: false,
        });
      }
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      let active = [...opts.initialActive];
      const setActiveTools = vi.fn((next: string[]) => {
        active = [...next];
      });
      const allTools = [
        { name: "read", exposure: "direct" },
        { name: "get_tool_citations", exposure: "deferred" },
        { name: "upload_file", exposure: "hidden" },
        { name: "lesson_propose", exposure: "direct" },
        ...(opts.hasToolSearch ? [{ name: "tool_search", exposure: "model-only" }] : []),
      ];
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-session-start-"));
      try {
        registerSessionLifecycle({
          on: (event: string, h: (event: unknown, ctx: unknown) => Promise<unknown>) =>
            handlers.set(event, h),
          getActiveTools: () => [...active],
          getAllTools: () => allTools,
          setActiveTools,
          sendUserMessage: () => {},
        } as never);
        await handlers.get("session_start")!(
          {},
          {
            cwd: tmpDir,
            hasUI: false,
            ui: {
              setStatus: () => {},
              setWidget: () => {},
              setToolsExpanded: () => {},
              notify: () => {},
            },
          },
        );
        return { active, setActiveTools };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const withSearch = await runSessionStart({
      deferredTools: true,
      hasToolSearch: true,
      initialActive: ["read"],
    });
    expect(withSearch.active).toEqual(["read", "tool_search"]);

    const withoutSearch = await runSessionStart({
      deferredTools: true,
      hasToolSearch: false,
      initialActive: ["read"],
    });
    expect(withoutSearch.active).toEqual(["read", "get_tool_citations"]);

    const worker = await runSessionStart({
      deferredTools: false,
      hasToolSearch: false,
      initialActive: ["read"],
    });
    expect(worker.setActiveTools).not.toHaveBeenCalled();
  });

  it("handles compact prompt combinations (Llama-4 omitAnchors, read-only page notebook, remote-only)", async () => {
    vi.stubEnv("GALAXY_URL", "https://galaxy.example.org");
    vi.stubEnv("GALAXY_API_KEY", "fixture-key");
    try {
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      setupContextInjection({
        on: (event: string, h: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          handlers.set(event, h),
        getAllTools: () => [{ name: "tool_search" }],
      } as never);
      const beforeAgentStart = handlers.get("before_agent_start")!;

      const llamaCompact = (await beforeAgentStart(
        {},
        {
          cwd: process.cwd(),
          model: { id: "Llama-4-Maverick-17B", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(llamaCompact.systemPrompt).toContain("Do not write `{#plan-X-step-N}` anchors");
      expect(llamaCompact.systemPrompt).toContain("inputs_by");

      setCapabilityProfile({
        shell: false,
        files: false,
        notebook: "page",
        network: false,
        mcpServers: false,
        ui: "worker",
        galaxy: "read",
        deferredTools: false,
      });
      const readOnlyCompact = (await beforeAgentStart(
        {},
        {
          cwd: process.cwd(),
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(readOnlyCompact.systemPrompt).not.toContain("galaxy_invocation_check_all");
      expect(readOnlyCompact.systemPrompt).not.toContain(
        "Write to the notebook in the same turn you submit a run",
      );
      expect(readOnlyCompact.systemPrompt).not.toContain("## Deferred tools");
    } finally {
      vi.unstubAllEnvs();
    }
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
