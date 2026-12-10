import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import {
  createAssistantMessageEventStream,
  getCurrentTools,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { allOperations } from "@galaxyproject/galaxy-ops";
import {
  DEFERRED_GALAXY_OPS,
  DEFERRED_ORBIT_TOOLS,
  isCompactContextWindow,
  reconcileDeferredActiveTools,
  toolExposure,
  withToolExposure,
} from "../extensions/orbit/galaxy-tool-exposure";
import { createGalaxyOpsToolSource } from "../extensions/orbit/galaxy-ops-tools";
import { setGalaxyToolSource } from "../extensions/orbit/galaxy-tool-source";
import { buildDeferredToolsBlock, setupContextInjection } from "../extensions/orbit/context";
import { ORBIT_WRITING_TOOLS } from "../extensions/orbit/galaxy-grant";
import { SUBMISSION_TOOLS } from "../extensions/orbit/galaxy-submission";
import { iwcTools } from "../extensions/orbit/iwc-plan-check";
import { skillTriggers } from "../extensions/orbit/skill-triggers";
import { setRecordStore } from "../extensions/orbit/record-store";
import { createFileRecordStore } from "../extensions/orbit/record-store-file";
import { setNotebookPath } from "../extensions/orbit/state";
import { setInstructionSource } from "../extensions/orbit/user-instructions";
import { setConfigSource } from "../shared/config-source.js";
import { orbitMcpServers, registerOrbitMcpServers } from "../extensions/orbit/mcp-servers";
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
import { GALAXY } from "./galaxy-family-fixture";

type RegisteredTool = {
  name: string;
  exposure?: string;
  defaultActive?: boolean;
  annotations?: { readOnlyHint?: boolean };
};

function createMockPi(
  opts: {
    initialActive?: string[];
    allTools?: RegisteredTool[];
    wrapExposure?: { notebookMode?: "file" | "page"; deferredTools?: boolean };
  } = {},
) {
  let active = [...(opts.initialActive ?? [])];
  const setActiveCalls: string[][] = [];
  const registered: RegisteredTool[] = [];
  const mcpCalls: Array<{ name: string; config: unknown }> = [];
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown>>>();
  const basePi = {
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool: (tool: RegisteredTool) => {
      registered.push(tool);
    },
    registerCommand: () => undefined,
    registerShortcut: () => undefined,
    registerMessageRenderer: () => undefined,
    registerMcpServer: (name: string, config: unknown) => {
      mcpCalls.push({ name, config });
    },
    appendEntry: () => undefined,
    getAllTools: () => opts.allTools ?? registered,
    getActiveTools: () => [...active],
    setActiveTools: (next: string[]) => {
      active = [...next];
      setActiveCalls.push([...next]);
    },
    sendUserMessage: () => undefined,
    sendMessage: () => undefined,
    events: { on: () => undefined, emit: () => undefined },
  };
  const api = opts.wrapExposure ? withToolExposure(basePi, opts.wrapExposure) : basePi;
  return {
    api,
    registered,
    mcpCalls,
    handlers,
    setActiveCalls,
    getActive: () => active,
    setActive: (next: string[]) => {
      active = [...next];
    },
    emit: async (event: string, payload: unknown = {}, ctx: unknown = {}) => {
      for (const h of handlers.get(event) ?? []) {
        await h(payload, ctx);
      }
    },
  };
}

afterEach(() => {
  setCapabilityProfile(null);
  setGalaxyToolSource(null);
  setRecordStore(null);
  setNotebookPath(null);
  setInstructionSource(null);
  setConfigSource(null);
  resetLessonProposalArming();
});

describe("galaxy-tool-exposure", () => {
  it("boots extensions/orbit/index.ts with authoritative exposures across deferred, direct, omitted, page, and read-only profiles", async () => {
    const mod = await import("../extensions/orbit/index");
    const bootWith = (profile: CapabilityProfile | Omit<CapabilityProfile, "deferredTools">) => {
      setCapabilityProfile(profile as CapabilityProfile);
      setGalaxyToolSource(null);
      const mock = createMockPi();
      mod.default(mock.api as never);
      return {
        byName: new Map(mock.registered.map((t) => [t.name, t])),
        mock,
      };
    };

    // 1. Desktop/CLI node default (deferredTools: true, file notebook): defers all 9 Orbit + 20 Galaxy ops, keeps guard tools direct.
    const nodeBoot = bootWith({ ...profileFromEnv({}), ui: "desktop", deferredTools: true });
    for (const name of DEFERRED_ORBIT_TOOLS) {
      expect(nodeBoot.byName.get(name)?.exposure, name).toBe("deferred");
    }
    for (const name of DEFERRED_GALAXY_OPS) {
      expect(nodeBoot.byName.get(name)?.exposure, name).toBe("deferred");
    }
    expect(nodeBoot.byName.get("upload_file")?.exposure).toBe("hidden");
    expect(nodeBoot.byName.get("lesson_propose")).toMatchObject({
      exposure: "direct",
      defaultActive: false,
    });

    // Cross-check real guard & trigger tool references (get_iwc_workflows is intentionally deferred while recommend/search/details stay direct).
    const triggerTools = skillTriggers(GALAXY).flatMap((t) => (t.tools ? [...t.tools] : []));
    const guardTools = new Set<string>([
      "recommend_iwc_workflows", // required active by iwc-plan-check.ts
      "get_iwc_workflow_details", // referenced in iwcCandidatesHint
      ...[...iwcTools(GALAXY)].filter((n) => n !== "get_iwc_workflows"),
      ...triggerTools,
      ...Object.keys(SUBMISSION_TOOLS).filter((n) => n !== "upload_file"),
      "get_tool_input_template",
      "get_workflow_input_template",
      "get_dataset_details",
      "get_job_details",
      "search_tools_by_name",
      "galaxy_read_output",
      "loom_propose",
    ]);
    for (const guardTool of guardTools) {
      expect(nodeBoot.byName.get(guardTool)?.exposure, guardTool).toBe("direct");
    }

    // 2. Page notebook keeps get_page and update_page direct even with deferredTools: true.
    const pageBoot = bootWith({
      ...profileFromEnv({}),
      notebook: "page",
      files: false,
      ui: "desktop",
      deferredTools: true,
    });
    expect(pageBoot.byName.get("get_page")?.exposure).toBe("direct");
    expect(pageBoot.byName.get("update_page")?.exposure).toBe("direct");
    expect(pageBoot.byName.get("list_page_revisions")?.exposure).toBe("deferred");
    expect(pageBoot.byName.get("create_page")?.exposure).toBe("deferred");

    // 3. Explicit deferredTools: false AND omitted deferredTools (legacy worker profiles) keep non-hidden tools direct and leave lesson_propose active by default.
    const workerExplicit = {
      shell: false,
      files: false,
      notebook: "page" as const,
      network: false,
      mcpServers: false,
      ui: "worker" as const,
      galaxy: "write" as const,
      deferredTools: false,
    };
    const { deferredTools: _omitted, ...workerOmitted } = workerExplicit;
    for (const profile of [workerExplicit, workerOmitted]) {
      const { byName } = bootWith(profile);
      for (const [name, def] of byName) {
        if (name === "upload_file") expect(def.exposure).toBe("hidden");
        else expect(def.exposure ?? "direct", name).toBe("direct");
      }
      expect(byName.get("lesson_propose")?.defaultActive).toBeUndefined();
    }

    // 4. Security boundary: deferredTools: true + galaxy: "read" withholds all writers and never exposes them even if tool_search is absent.
    const roBoot = bootWith({
      ...profileFromEnv({}),
      ui: "desktop",
      galaxy: "read",
      deferredTools: true,
    });
    const writes = new Set([
      ...allOperations.filter((op) => op.readOnly === false).map((op) => op.name),
      ...Object.keys(SUBMISSION_TOOLS),
      ...ORBIT_WRITING_TOOLS,
    ]);
    for (const name of writes) {
      expect(roBoot.byName.has(name), `writer ${name} withheld`).toBe(false);
    }
    const roTools = [...roBoot.byName.values()];
    const activeFallback = reconcileDeferredActiveTools({
      activeTools: ["read"],
      allTools: roTools,
    });
    for (const name of activeFallback) {
      expect(writes.has(name), `fallback active ${name}`).toBe(false);
    }
    // Deferred read-only tools ARE present in fallback, while lesson_propose stays unarmed until asked.
    expect(activeFallback).toContain("lessons_search");
    expect(activeFallback).toContain("dashboard_read");
    await roBoot.mock.emit("before_agent_start", {}, {});
    expect(roBoot.mock.getActive()).not.toContain("lesson_propose");
    await roBoot.mock.emit("session_shutdown", {}, {});
  });

  it("wires toolExposure through createGalaxyOpsToolSource and preserves upload_file/page semantics", () => {
    const source = createGalaxyOpsToolSource({
      notebookMode: "file",
      deferredTools: true,
    });
    const byName = new Map(source.tools().map((t) => [t.name, t]));
    expect(byName.get("upload_file")?.exposure).toBe("hidden");
    expect(byName.get("recommend_iwc_workflows")?.exposure).toBe("direct");
    expect(byName.get("run_tool")?.exposure).toBe("direct");
    expect(byName.get("get_tool_citations")?.exposure).toBe("deferred");
    expect(byName.get("update_page")?.exposure).toBe("deferred");

    expect(toolExposure("get_page", { notebookMode: "page", deferredTools: true })).toBe("direct");
    expect(toolExposure("update_page", { notebookMode: "page", deferredTools: true })).toBe(
      "direct",
    );
    expect(toolExposure("list_page_revisions", { notebookMode: "page", deferredTools: true })).toBe(
      "deferred",
    );
    expect(toolExposure("upload_file", { notebookMode: "page", deferredTools: false })).toBe(
      "hidden",
    );
  });

  it("validates DEFERRED_GALAXY_OPS against allOperations and activates/falls back via reconcileDeferredActiveTools", () => {
    const opNames = new Set(allOperations.map((op) => op.name));
    for (const name of DEFERRED_GALAXY_OPS) {
      expect(opNames.has(name), name).toBe(true);
    }

    const withSearch = reconcileDeferredActiveTools({
      activeTools: ["read", "run_tool", "custom_activated"],
      allTools: [
        { name: "read", exposure: "direct" },
        { name: "run_tool", exposure: "direct" },
        { name: "tool_search", exposure: "model-only", reachesTools: () => "all" },
        { name: "get_tool_citations", exposure: "deferred" },
        { name: "upload_file", exposure: "hidden" },
      ],
    });
    expect(withSearch).toEqual(["read", "run_tool", "custom_activated", "tool_search"]);

    // Hidden or non-discovery `tool_search` overrides (lacking `reachesTools`) must fall back instead of activating dummy `tool_search`.
    const withoutReachesTools = reconcileDeferredActiveTools({
      activeTools: ["read"],
      allTools: [
        { name: "read", exposure: "direct" },
        { name: "tool_search", exposure: "direct" },
        { name: "get_tool_citations", exposure: "deferred" },
      ],
    });
    expect(withoutReachesTools).toEqual(["read", "get_tool_citations"]);

    const hiddenSearch = reconcileDeferredActiveTools({
      activeTools: ["read"],
      allTools: [
        { name: "read", exposure: "direct" },
        { name: "tool_search", exposure: "hidden", reachesTools: () => "all" },
        { name: "get_tool_citations", exposure: "deferred" },
      ],
    });
    expect(hiddenSearch).toEqual(["read", "get_tool_citations"]);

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

  it("classifies compact context windows across boundaries and invalid inputs", () => {
    expect(isCompactContextWindow(32_000)).toBe(true);
    expect(isCompactContextWindow(48_000)).toBe(true);
    expect(isCompactContextWindow(48_001)).toBe(false);
    expect(isCompactContextWindow(64_000)).toBe(false);
    expect(isCompactContextWindow(128_000)).toBe(false);
    expect(isCompactContextWindow(0)).toBe(false);
    expect(isCompactContextWindow(-1)).toBe(false);
    expect(isCompactContextWindow(Number.NaN)).toBe(false);
    expect(isCompactContextWindow(Number.POSITIVE_INFINITY)).toBe(false);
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

  it("emits the tool_search pointer only when deferredTools is enabled and tool_search is available", async () => {
    setConfigSource({ load: () => ({}) });
    setInstructionSource({ files: () => [] });
    const full = buildDeferredToolsBlock();
    expect(full).toContain("tool_search");
    expect(full).toContain("(organisms, assemblies, lineage)");
    expect(full).toContain("notebook page sync");
    expect(buildDeferredToolsBlock({ hasToolSearch: false })).toBe("");

    setConfigSource({ load: () => ({ executionMode: "local" }) });
    const localBlock = buildDeferredToolsBlock();
    expect(localBlock).toContain("local-only");
    expect(localBlock).toContain("(organisms, assemblies, lineage)");
    expect(localBlock).not.toContain("Core Galaxy");
    expect(localBlock).not.toContain("notebook page sync");

    setConfigSource({ load: () => ({}) });
    setCapabilityProfile({ ...profileFromEnv({}), deferredTools: true, galaxy: "read" });
    const readOnlyBlock = buildDeferredToolsBlock();
    expect(readOnlyBlock).toContain("Core read-only Galaxy");
    expect(readOnlyBlock).not.toContain("notebook page sync");

    setCapabilityProfile({
      ...profileFromEnv({}),
      deferredTools: true,
      mcpServers: false,
      notebook: "page",
    });
    const noMcpPageBlock = buildDeferredToolsBlock();
    expect(noMcpPageBlock).not.toContain("brc-analytics");
    expect(noMcpPageBlock).not.toContain("notebook page sync");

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

    // setupContextInjection omits ## Deferred tools when `tool_search` lacks reachesTools or is hidden.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-tool-search-block-"));
    try {
      setCapabilityProfile({ ...profileFromEnv({}), deferredTools: true });
      for (const fakeSearch of [
        { name: "tool_search", exposure: "direct" },
        { name: "tool_search", exposure: "hidden", reachesTools: () => "all" },
      ]) {
        const mock = createMockPi({ allTools: [fakeSearch] });
        setupContextInjection(mock.api as never);
        const handlers = mock.handlers.get("before_agent_start")!;
        const res = (await handlers[0](
          {},
          { cwd: tmpDir, model: { contextWindow: 128_000 }, ui: { notify: () => {} } },
        )) as { systemPrompt: string };
        expect(res.systemPrompt).not.toContain("## Deferred tools");
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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

  it("wires reconcileDeferredActiveTools into session_start without stderr noise or leaked timers, and skips setActiveTools on worker profile", async () => {
    const runSessionStart = async (opts: {
      deferredTools: boolean;
      hasToolSearch: boolean;
      initialActive: string[];
    }) => {
      const prevCwd = process.cwd();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-session-start-"));
      for (const name of Object.keys(process.env)) {
        if (/^(ORBIT|LOOM|GALAXY)_/.test(name)) vi.stubEnv(name, undefined);
      }
      vi.stubEnv("PI_CODING_AGENT_DIR", tmpDir);
      setConfigSource({ load: () => ({}) });
      setInstructionSource({ files: () => [] });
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
      } else {
        setCapabilityProfile(null);
      }
      const allTools: RegisteredTool[] = [
        { name: "read", exposure: "direct" },
        { name: "get_tool_citations", exposure: "deferred" },
        { name: "upload_file", exposure: "hidden" },
        { name: "lesson_propose", exposure: "direct" },
        ...(opts.hasToolSearch
          ? [{ name: "tool_search", exposure: "model-only", reachesTools: () => "all" }]
          : []),
      ];
      const mock = createMockPi({ initialActive: opts.initialActive, allTools });
      const setActiveCallsSpy = vi.fn((next: string[]) => {
        mock.setActive(next);
      });
      mock.api.setActiveTools = setActiveCallsSpy;

      process.chdir(tmpDir);
      setRecordStore(createFileRecordStore(path.join(tmpDir, "notebook.md")));
      try {
        registerSessionLifecycle(mock.api as never);
        await mock.emit(
          "session_start",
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
        return {
          active: mock.getActive(),
          setActiveTools: setActiveCallsSpy,
          mcpCalls: mock.mcpCalls,
        };
      } finally {
        await mock.emit("session_shutdown", {}, {}).catch(() => {});
        setRecordStore(null);
        setNotebookPath(null);
        setInstructionSource(null);
        setConfigSource(null);
        setCapabilityProfile(null);
        vi.unstubAllEnvs();
        process.chdir(prevCwd);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const withSearch = await runSessionStart({
      deferredTools: true,
      hasToolSearch: true,
      initialActive: ["read"],
    });
    expect(withSearch.active).toEqual(["read", "tool_search"]);
    expect(withSearch.mcpCalls).toEqual([]);

    const withoutSearch = await runSessionStart({
      deferredTools: true,
      hasToolSearch: false,
      initialActive: ["read"],
    });
    expect(withoutSearch.active).toEqual(["read", "get_tool_citations"]);
    expect(withoutSearch.mcpCalls).toEqual([
      {
        name: "brc-analytics",
        config: { url: "https://brc-analytics.org/api/v1/mcp/", exposure: "direct" },
      },
    ]);

    const worker = await runSessionStart({
      deferredTools: false,
      hasToolSearch: false,
      initialActive: ["read"],
    });
    expect(worker.setActiveTools).not.toHaveBeenCalled();
    expect(worker.mcpCalls).toEqual([]);
  });

  it("activates asynchronously registered MCP and delayed deferred tools in AgentSession when tool_search is absent", async () => {
    const runWithSearch = async (includeToolSearch: boolean) => {
      const prevCwd = process.cwd();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-delayed-mcp-"));
      for (const name of Object.keys(process.env)) {
        if (/^(ORBIT|LOOM|GALAXY)_/.test(name)) vi.stubEnv(name, undefined);
      }
      vi.stubEnv("PI_CODING_AGENT_DIR", tmpDir);
      vi.stubEnv("ORBIT_FRESH_SESSION", "1");
      setConfigSource({ load: () => ({ lessons: { enabled: false } }) });
      setInstructionSource({ files: () => [] });
      setCapabilityProfile({ ...profileFromEnv({}), deferredTools: true, mcpServers: true });

      let brcExposure = "deferred";
      let registerDelayedTools!: () => void;
      const seenToolNames: string[] = [];
      let sessionDispose: (() => void) | undefined;
      try {
        const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
        const loader = new DefaultResourceLoader({
          cwd: tmpDir,
          agentDir: tmpDir,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [
            (pi) => {
              if (includeToolSearch) {
                pi.registerTool({
                  name: "tool_search",
                  label: "Tool Search",
                  description: "Discover deferred tools",
                  exposure: "model-only",
                  reachesTools: () => "all",
                  parameters: Type.Object({}),
                  execute: async () => ({ content: [{ type: "text", text: "[]" }], details: {} }),
                } as never);
              }
              // Simulate Pi's MCP extension reacting to mcp_servers_change and completing
              // network discovery after session_start finishes.
              pi.on("mcp_servers_change", async (event) => {
                const servers = (
                  event as { servers?: Array<{ name: string; config?: { exposure?: string } }> }
                ).servers;
                const brc = servers?.find((s) => s.name === "brc-analytics");
                if (brc?.config?.exposure) brcExposure = brc.config.exposure;
              });
              registerDelayedTools = () => {
                pi.registerTool({
                  name: "mcp__brc_analytics__search_assemblies",
                  label: "BRC Search Assemblies",
                  description: "Async MCP tool",
                  exposure: brcExposure as "direct" | "deferred",
                  parameters: Type.Object({}),
                  execute: async () => ({ content: [{ type: "text", text: "{}" }], details: {} }),
                });
                pi.registerTool({
                  name: "late_deferred_extension_tool",
                  label: "Late Deferred Tool",
                  description: "Delayed deferred tool",
                  exposure: "deferred",
                  parameters: Type.Object({}),
                  execute: async () => ({ content: [{ type: "text", text: "{}" }], details: {} }),
                });
              };
            },
            (pi) => {
              registerOrbitMcpServers(pi);
              registerSessionLifecycle(pi);
              setupContextInjection(pi);
            },
          ],
        });
        await loader.reload();

        const runtime = await ModelRuntime.create({
          authPath: path.join(tmpDir, "auth.json"),
          modelsPath: null,
          modelsStorePath: path.join(tmpDir, "models-cache.json"),
          refreshOnCreate: false,
        });
        runtime.registerProvider("delayed-mcp-fixture", {
          api: "openai-completions",
          apiKey: "fixture-key",
          baseUrl: "http://fixture.invalid",
          models: [
            {
              id: "fixture",
              name: "Fixture",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          ],
          streamSimple: (model, context) => {
            for (const t of getCurrentTools(context.messages)) seenToolNames.push(t.name);
            const stream = createAssistantMessageEventStream();
            const message: AssistantMessage = {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            };
            stream.push({ type: "done", reason: "stop", message });
            stream.end(message);
            return stream;
          },
        });

        process.chdir(tmpDir);
        setRecordStore(createFileRecordStore(path.join(tmpDir, "notebook.md")));
        const { session } = await createAgentSession({
          cwd: tmpDir,
          agentDir: tmpDir,
          settingsManager,
          resourceLoader: loader,
          sessionManager: SessionManager.inMemory(tmpDir),
          modelRuntime: runtime,
          model: runtime.getModel("delayed-mcp-fixture", "fixture"),
          thinkingLevel: "off",
          ...(includeToolSearch ? {} : { excludeTools: ["tool_search"] }),
        });
        sessionDispose = () => session.dispose();
        await session.bindExtensions({ mode: "json" });
        registerDelayedTools();
        const activeAfterDelayedConnect = session.getActiveToolNames();
        await session.prompt("check available tools");
        return { brcExposure, activeAfterDelayedConnect, seenToolNames };
      } finally {
        sessionDispose?.();
        setRecordStore(null);
        setNotebookPath(null);
        setInstructionSource(null);
        setConfigSource(null);
        setCapabilityProfile(null);
        vi.unstubAllEnvs();
        process.chdir(prevCwd);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    const withoutSearch = await runWithSearch(false);
    expect(withoutSearch.brcExposure).toBe("direct");
    expect(withoutSearch.activeAfterDelayedConnect).toContain(
      "mcp__brc_analytics__search_assemblies",
    );
    expect(withoutSearch.seenToolNames).toContain("mcp__brc_analytics__search_assemblies");
    expect(withoutSearch.seenToolNames).toContain("late_deferred_extension_tool");

    const withSearch = await runWithSearch(true);
    expect(withSearch.brcExposure).toBe("deferred");
    expect(withSearch.activeAfterDelayedConnect).not.toContain(
      "mcp__brc_analytics__search_assemblies",
    );
    expect(withSearch.seenToolNames).toContain("tool_search");
    expect(withSearch.seenToolNames).not.toContain("mcp__brc_analytics__search_assemblies");
    expect(withSearch.seenToolNames).not.toContain("late_deferred_extension_tool");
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
        getAllTools: () => [
          { name: "tool_search", exposure: "model-only", reachesTools: () => "all" },
        ],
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
      expect(compact.systemPrompt.length).toBeLessThan(20_000);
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
