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
  isCompactContextWindow,
  reconcileDeferredActiveTools,
  toolExposure,
  withToolExposure,
} from "../extensions/orbit/galaxy-tool-exposure";
import { createGalaxyOpsToolSource } from "../extensions/orbit/galaxy-ops-tools";
import { buildDeferredToolsBlock, setupContextInjection } from "../extensions/orbit/context";
import { setNotebookPath } from "../extensions/orbit/state";
import { setInstructionSource } from "../extensions/orbit/user-instructions";
import { setConfigSource } from "../shared/config-source.js";
import { orbitMcpServers } from "../extensions/orbit/mcp-servers";
import {
  armLessonProposal,
  disarmLessonProposal,
  peekLessonProposalArming,
  proposeLesson,
  registerLessonArmingLifecycle,
  resetLessonProposalArming,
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
  resetLessonProposalArming();
});

describe("galaxy-tool-exposure", () => {
  it("keeps every guard-referenced Galaxy op direct even when deferredTools is enabled", () => {
    for (const opName of GUARD_REQUIRED_GALAXY_OPS) {
      expect(toolExposure(opName, { notebookMode: "file", deferredTools: true }), opName).toBe(
        "direct",
      );
      expect(toolExposure(opName, { notebookMode: "page", deferredTools: true }), opName).toBe(
        "direct",
      );
    }
  });

  it("keeps upload_file hidden regardless of deferredTools or notebookMode", () => {
    expect(toolExposure("upload_file", { notebookMode: "file", deferredTools: true })).toBe(
      "hidden",
    );
    expect(toolExposure("upload_file", { notebookMode: "page", deferredTools: false })).toBe(
      "hidden",
    );
  });

  it("falls back every non-hidden Galaxy op to direct when deferredTools is false", () => {
    for (const op of allOperations) {
      const expected = op.name === "upload_file" ? "hidden" : "direct";
      expect(toolExposure(op.name, { notebookMode: "file", deferredTools: false }), op.name).toBe(
        expected,
      );
    }
  });

  it("defers page ops on file notebooks but keeps get_page and update_page direct on page notebooks", () => {
    expect(toolExposure("get_page", { notebookMode: "file", deferredTools: true })).toBe(
      "deferred",
    );
    expect(toolExposure("update_page", { notebookMode: "file", deferredTools: true })).toBe(
      "deferred",
    );
    expect(toolExposure("get_page", { notebookMode: "page", deferredTools: true })).toBe("direct");
    expect(toolExposure("update_page", { notebookMode: "page", deferredTools: true })).toBe(
      "direct",
    );
    // Page revision/list tools remain deferred even on page notebooks.
    expect(toolExposure("list_page_revisions", { notebookMode: "page", deferredTools: true })).toBe(
      "deferred",
    );
  });

  it("defers every declared long-tail Galaxy op, never overlaps GUARD_REQUIRED_GALAXY_OPS, and only names real galaxy-ops operations", () => {
    const opNames = new Set(allOperations.map((op) => op.name));
    for (const name of GUARD_REQUIRED_GALAXY_OPS) {
      expect(opNames.has(name), `guard op exists: ${name}`).toBe(true);
    }
    for (const name of DEFERRED_GALAXY_OPS) {
      expect(opNames.has(name), `deferred op exists: ${name}`).toBe(true);
      expect(GUARD_REQUIRED_GALAXY_OPS.has(name), name).toBe(false);
      expect(toolExposure(name, { notebookMode: "file", deferredTools: true }), name).toBe(
        "deferred",
      );
    }
  });

  it("defers low-frequency Orbit tools only when deferredTools is true", () => {
    for (const name of DEFERRED_ORBIT_TOOLS) {
      expect(toolExposure(name, { deferredTools: true }), name).toBe("deferred");
      expect(toolExposure(name, { deferredTools: false }), name).toBe("direct");
    }
    expect(toolExposure("loom_propose", { deferredTools: true })).toBe("direct");
    expect(toolExposure("skills_fetch", { deferredTools: true })).toBe("direct");
  });

  it("wires toolExposure through createGalaxyOpsToolSource", () => {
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

  it("manages lesson_propose lifecycle across completions, retries, unused turns, session_start, session_tree, and shutdown without mid-run cache busts or _pendingToolNames wipes", async () => {
    const tmpLessons = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lesson-lifecycle-"));
    vi.stubEnv("ORBIT_LESSONS", "on");
    vi.stubEnv("ORBIT_LESSONS_DIR", tmpLessons);
    try {
      let active = ["read", "run_tool", "tool_search", "get_tool_citations"];
      const setActiveCalls: string[][] = [];
      const registered: Array<{ name: string; defaultActive?: boolean }> = [];
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      const pi = {
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          handlers.set(event, handler),
        getActiveTools: () => [...active],
        setActiveTools: (next: string[]) => {
          active = [...next];
          setActiveCalls.push([...next]);
        },
        registerTool: (tool: { name: string; defaultActive?: boolean }) => {
          registered.push(tool);
        },
      };

      const exposedPi = withToolExposure(pi, { notebookMode: "file", deferredTools: true });
      registerLessonArmingLifecycle(exposedPi as never);
      registerLessonProposeTool(exposedPi as never);
      expect(registered[0]).toMatchObject({ name: "lesson_propose", defaultActive: false });
      expect(handlers.has("session_tree")).toBe(true);
      expect(handlers.has("before_agent_start")).toBe(true);
      expect(handlers.has("session_shutdown")).toBe(true);

      const validDraft = (slug: string) =>
        ({
          namespace: "stats",
          slug,
          title: "Numeric filters treat NA as zero, so missing p-values pass a cutoff",
          description: "A significance filter counts NA rows as significant and nothing errors.",
          kind: "pitfall",
          stage: ["result-interpretation"],
          stale_after: "2027-09-30",
          cues: "thresholding a p-value column with awk",
          applies_to: { versions: "any", tested: "awk on DESeq2 output" },
          evidence: {
            symptom: "verified",
            cause: "verified",
            outcome: "validated",
            method: "coercion check plus a recount excluding NA",
          },
          trigger: { tools: ["deseq2"] },
          sections: {
            symptom: "Implausibly many significant genes. Nothing errors.",
            check_first: "Count rows where the tested column is literally NA.",
            intervention: "Exclude NA explicitly before comparing.",
            validate: "State the significant count among non-NA rows and the total.",
            not_when: "The table has no missing values in that column.",
          },
        }) as never;

      const noopUi = {
        hasUI: false,
        ui: {
          notify: () => {},
          select: async () => undefined,
          confirm: async () => false,
        },
      };
      const uiWithChoice = (choice: string) => ({
        hasUI: true,
        ui: {
          notify: () => {},
          select: async () => choice,
          confirm: async () => true,
        },
      });

      // 1. Validation retry exhaustion disarms armed state mid-run WITHOUT calling setActiveTools mid-turn;
      //    agent_end then drops lesson_propose while keeping get_tool_citations intact.
      armLessonProposal("explicit", { live: true });
      expect(active).toEqual([
        "read",
        "run_tool",
        "tool_search",
        "get_tool_citations",
        "lesson_propose",
      ]);
      const callsBeforePropose = setActiveCalls.length;
      const badInput = {
        namespace: "invalid-ns",
        slug: "bad slug!",
        kind: "gotcha",
        stage: ["run"],
        trigger: "test",
        summary: "test",
        body: "test",
      } as never;
      await proposeLesson(badInput, noopUi);
      expect(peekLessonProposalArming()).toBe("explicit");
      await proposeLesson(badInput, noopUi);
      expect(peekLessonProposalArming()).toBeNull();
      expect(setActiveCalls.length).toBe(callsBeforePropose); // no mid-run cache bust
      await handlers.get("agent_end")!({}, {});
      expect(active).toEqual(["read", "run_tool", "tool_search", "get_tool_citations"]);

      // 2. Completion via Save it & Discard it disarms on agent_end without mid-run setActiveTools.
      for (const [slug, choice] of [
        ["na-coerced-to-zero-save", "Save it"],
        ["na-coerced-to-zero-discard", "Discard it"],
      ] as const) {
        armLessonProposal("explicit");
        await handlers.get("before_agent_start")!({}, {});
        await handlers.get("agent_start")!({}, {});
        expect(active).toContain("lesson_propose");
        const beforeCall = setActiveCalls.length;
        const outcome = await proposeLesson(validDraft(slug), uiWithChoice(choice));
        expect(outcome.ok).toBe(choice === "Save it");
        expect(peekLessonProposalArming()).toBeNull();
        expect(setActiveCalls.length).toBe(beforeCall);
        await handlers.get("agent_end")!({}, {});
        expect(active).toEqual(["read", "run_tool", "tool_search", "get_tool_citations"]);
      }

      // 3. Unused arming expires after its turn finishes at agent_end.
      armLessonProposal("explicit");
      await handlers.get("before_agent_start")!({}, {});
      await handlers.get("agent_start")!({}, {});
      expect(active).toContain("lesson_propose");
      await handlers.get("agent_end")!({}, {});
      expect(peekLessonProposalArming()).toBeNull();
      expect(active).toEqual(["read", "run_tool", "tool_search", "get_tool_citations"]);

      // 4. Pre-run disarmLessonProposal clears active tool immediately when not yet live.
      const preRunArming = armLessonProposal("explicit");
      expect(active).toContain("lesson_propose");
      disarmLessonProposal(preRunArming);
      expect(active).toEqual(["read", "run_tool", "tool_search", "get_tool_citations"]);

      // 5. Resumed session (--continue) or /tree branch switch clears armed state WITHOUT calling
      //    setActiveTools synchronously inside session_start/session_tree (preserving _pendingToolNames);
      //    stale lesson_propose is pruned at before_agent_start.
      armLessonProposal("user_correction");
      active = ["read", "tool_search", "lesson_propose"];
      setActiveCalls.length = 0;
      await handlers.get("session_start")!({}, {});
      expect(peekLessonProposalArming()).toBeNull();
      expect(setActiveCalls).toEqual([]);
      await handlers.get("before_agent_start")!({}, {});
      expect(active).toEqual(["read", "tool_search"]);

      armLessonProposal("user_correction");
      active = ["read", "tool_search", "lesson_propose"];
      setActiveCalls.length = 0;
      await handlers.get("session_tree")!({}, {});
      expect(peekLessonProposalArming()).toBeNull();
      expect(setActiveCalls).toEqual([]);
      await handlers.get("before_agent_start")!({}, {});
      expect(active).toEqual(["read", "tool_search"]);

      // 6. session_shutdown detaches the host pi so subsequent armLessonProposal does not touch it.
      await handlers.get("session_shutdown")!({}, {});
      setActiveCalls.length = 0;
      armLessonProposal("explicit");
      expect(setActiveCalls).toEqual([]);
      resetLessonProposalArming();

      // 7. Worker profile (deferredTools: false) omits defaultActive, keeps 3 worker handlers, and never calls setActiveTools.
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
      const workerHandlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      const workerSetCalls = vi.fn();
      const workerPi = {
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          workerHandlers.set(event, handler),
        getActiveTools: () => [],
        setActiveTools: workerSetCalls,
        registerTool: (tool: { name: string; defaultActive?: boolean }) => registered.push(tool),
      };
      registerLessonArmingLifecycle(workerPi as never);
      registerLessonProposeTool(workerPi as never);
      expect(registered[0].defaultActive).toBeUndefined();
      expect([...workerHandlers.keys()].sort()).toEqual([
        "agent_end",
        "agent_start",
        "session_start",
      ]);
      armLessonProposal("explicit");
      expect(workerSetCalls).not.toHaveBeenCalled();

      // 8. Errors from setActiveTools are surfaced instead of swallowed by bare try/catch.
      setCapabilityProfile(null);
      const throwingHandlers = new Map<
        string,
        (event: unknown, ctx: unknown) => Promise<unknown>
      >();
      registerLessonArmingLifecycle({
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          throwingHandlers.set(event, handler),
        getActiveTools: () => ["read"],
        setActiveTools: () => {
          throw new Error("setActiveTools boom");
        },
      } as never);
      expect(() => armLessonProposal("explicit")).toThrow("setActiveTools boom");
      await throwingHandlers.get("session_shutdown")!({}, {});
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmpLessons, { recursive: true, force: true });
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

  it("handles compact prompt combinations (Llama-4 omitAnchors, read-only page notebook, remote-only, local-mode, disconnected)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-compact-prompt-"));
    const stubCleanEnv = () => {
      for (const name of Object.keys(process.env)) {
        if (/^(ORBIT|LOOM|GALAXY)_/.test(name)) vi.stubEnv(name, undefined);
      }
      vi.stubEnv("PI_CODING_AGENT_DIR", tmpDir);
    };
    stubCleanEnv();
    vi.stubEnv("GALAXY_URL", "https://galaxy.example.org");
    vi.stubEnv("GALAXY_API_KEY", "fixture-key");
    setConfigSource({
      load: () => ({ llm: { active: "tacc", providers: { tacc: { model: "qwen3-32b" } } } }),
    });
    setInstructionSource({ files: () => [] });
    setNotebookPath(null);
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
          cwd: tmpDir,
          model: { id: "Llama-4-Maverick-17B", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(llamaCompact.systemPrompt).toContain("Do not write `{#plan-X-step-N}` anchors");
      expect(llamaCompact.systemPrompt).toContain("inputs_by");
      expect(llamaCompact.systemPrompt).toContain("loom_propose");
      expect(llamaCompact.systemPrompt).toContain("/approve");
      expect(llamaCompact.systemPrompt).toContain("proposalId");
      expect(llamaCompact.systemPrompt).toContain("notebook_list_galaxy_pages");
      expect(llamaCompact.systemPrompt).toContain("notebook_resume_from_galaxy");
      expect(llamaCompact.systemPrompt).toContain("drop the surrounding ```plan fence");

      // executionMode=local must not direct recommend_iwc_workflows or Galaxy routing tags.
      setConfigSource({ load: () => ({ executionMode: "local" }) });
      const localCompact = (await beforeAgentStart(
        {},
        {
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(localCompact.systemPrompt).not.toContain("recommend_iwc_workflows");
      expect(localCompact.systemPrompt).toContain("## Execution mode: LOCAL");
      expect(localCompact.systemPrompt).toMatch(/All step\s+routing must be `\[local\]`/);
      const localPlanHeading = localCompact.systemPrompt.slice(
        localCompact.systemPrompt.indexOf("## Project model and plan sections"),
        localCompact.systemPrompt.indexOf("## Parameter review"),
      );
      expect(localPlanHeading).toContain("`[local]`");
      expect(localPlanHeading).not.toContain("`[remote]`");

      // Disconnected Galaxy must also drop recommend_iwc_workflows from compact plan guidance.
      setConfigSource({ load: () => ({}) });
      vi.stubEnv("GALAXY_URL", undefined);
      vi.stubEnv("GALAXY_API_KEY", undefined);
      const disconnectedCompact = (await beforeAgentStart(
        {},
        {
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(disconnectedCompact.systemPrompt).not.toContain("recommend_iwc_workflows");

      // Reconnect Galaxy + remote-only shell: plan routing restricts to `[remote]` (no [hybrid]/[local]).
      vi.stubEnv("GALAXY_URL", "https://galaxy.example.org");
      vi.stubEnv("GALAXY_API_KEY", "fixture-key");
      setCapabilityProfile({
        shell: false,
        files: true,
        notebook: "file",
        network: true,
        mcpServers: false,
        ui: "desktop",
        galaxy: "write",
        deferredTools: false,
      });
      const remoteOnlyCompact = (await beforeAgentStart(
        {},
        {
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      const remotePlanSection = remoteOnlyCompact.systemPrompt.slice(
        remoteOnlyCompact.systemPrompt.indexOf("## Project model and plan sections"),
        remoteOnlyCompact.systemPrompt.indexOf("## Parameter review"),
      );
      expect(remotePlanSection).toContain("`[remote]`");
      expect(remotePlanSection).not.toContain("`[hybrid]`");
      expect(remotePlanSection).not.toContain("`[local]`");

      // Writable page notebook keeps `~~~` fence guidance for Galaxy pages.
      setCapabilityProfile({
        shell: false,
        files: false,
        notebook: "page",
        network: false,
        mcpServers: false,
        ui: "worker",
        galaxy: "write",
        deferredTools: false,
      });
      const writablePageCompact = (await beforeAgentStart(
        {},
        {
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(writablePageCompact.systemPrompt).toContain("update_page");
      expect(writablePageCompact.systemPrompt).toContain("~~~");
      expect(writablePageCompact.systemPrompt).not.toContain("notebook_list_galaxy_pages");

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
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };
      expect(readOnlyCompact.systemPrompt).not.toContain("galaxy_invocation_check_all");
      expect(readOnlyCompact.systemPrompt).not.toContain(
        "Write to the notebook in the same turn you submit a run",
      );
      expect(readOnlyCompact.systemPrompt).not.toContain("only then write to");
      expect(readOnlyCompact.systemPrompt).not.toContain("## Deferred tools");
    } finally {
      setNotebookPath(null);
      setInstructionSource(null);
      setConfigSource(null);
      vi.unstubAllEnvs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("switches to compact system prompt on <=48K context windows while preserving core Orbit invariants", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-compact-ratio-"));
    for (const name of Object.keys(process.env)) {
      if (/^(ORBIT|LOOM|GALAXY)_/.test(name)) vi.stubEnv(name, undefined);
    }
    vi.stubEnv("PI_CODING_AGENT_DIR", tmpDir);
    vi.stubEnv("GALAXY_URL", "https://galaxy.example.org");
    vi.stubEnv("GALAXY_API_KEY", "fixture-key");
    setConfigSource({
      load: () => ({
        llm: { active: "anthropic", providers: { anthropic: { model: "claude-test" } } },
      }),
    });
    setInstructionSource({ files: () => [] });
    setNotebookPath(null);
    setCapabilityProfile({
      shell: true,
      files: true,
      notebook: "file",
      network: true,
      mcpServers: true,
      ui: "cli",
      galaxy: "write",
      deferredTools: true,
    });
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
          cwd: tmpDir,
          model: { id: "claude-test", provider: "anthropic", contextWindow: 128_000 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };

      const compact = (await beforeAgentStart(
        {},
        {
          cwd: tmpDir,
          model: { id: "qwen3-32b", provider: "tacc", contextWindow: 32_768 },
          ui: { notify: () => {} },
        },
      )) as { systemPrompt: string };

      expect(compact.systemPrompt.length).toBeLessThan(standard.systemPrompt.length * 0.45);
      for (const required of [
        "## Operating discipline",
        "Compaction (shrinking the",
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
        "loom_propose",
        "/approve",
        "proposalId",
        "notebook_list_galaxy_pages",
        "history_id",
        "notebook_resume_from_galaxy",
        "drop the surrounding ```plan fence",
      ]) {
        expect(compact.systemPrompt, required).toContain(required);
      }
      expect(compact.systemPrompt).not.toContain("### Verification examples");
      expect(compact.systemPrompt).not.toContain("### Plan section template");
    } finally {
      setNotebookPath(null);
      setInstructionSource(null);
      setConfigSource(null);
      vi.unstubAllEnvs();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
