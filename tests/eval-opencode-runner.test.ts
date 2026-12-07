import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GALAXY_MCP_VERSION,
  assertNonAdminGalaxyKey,
  buildOpenCodeConfig,
  buildOpenCodeEnv,
  buildOpenCodeRunArgs,
  extractOpenCodeSessionId,
  normalizeOpenCodeEvents,
  resolvePinnedGalaxyMcpVersion,
} from "../evals/lib/opencode-runner.js";
import {
  buildBarePiArgs,
  buildBarePiEnv,
  buildBarePiMcpConfig,
  normalizeBarePiEvents,
} from "../evals/lib/bare-pi-runner.js";
import { evaluate } from "../evals/lib/assertions.js";
import { writeResultsJsonl } from "../evals/lib/persist.js";
import { renderUsageTable, sumUsage } from "../evals/lib/usage.js";
import { parseArgs, shouldSkipScenarioForHarness } from "../evals/run.js";
import type { ModelEntry, Scenario, ScenarioRun } from "../evals/lib/types.js";

const TACC_MODEL: ModelEntry = {
  id: "tacc:minimax-m2.7",
  provider: "tacc",
  model: "MiniMax-M2.7",
  envRequires: ["PROXY_URL", "PROXY_API_KEY"],
  providerConfig: {
    type: "openai-compatible",
    baseUrl: "PROXY_URL",
    baseUrlIsEnvVar: true,
    apiKeyEnvVar: "PROXY_API_KEY",
    contextWindow: 128000,
    maxTokens: 16384,
  },
};

describe("Track 1D: non-admin Galaxy key preflight (Review Focus #7)", () => {
  it("refuses admin Galaxy API keys (is_admin: true), sets redirect: 'error', and attaches AbortSignal timeout", async () => {
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ id: "u1", username: "admin", is_admin: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "secret-admin-key", mockFetch),
    ).rejects.toThrow(/admin/i);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://test.galaxyproject.org/api/users/current",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ "x-api-key": "secret-admin-key" }),
      }),
    );
  });

  it("refuses HTTP 500, missing is_admin field, and hung endpoints via timeout", async () => {
    const errFetch = vi.fn(
      async () => new Response("Internal Server Error", { status: 500 }),
    ) as unknown as typeof fetch;
    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org/", "key-1", errFetch),
    ).rejects.toThrow(/500|failed/i);

    const ambiguousFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "u1", username: "alice" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;
    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "key-1", ambiguousFetch),
    ).rejects.toThrow(/non-admin|is_admin/i);

    const hungFetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    ) as unknown as typeof fetch;
    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "key-1", hungFetch, 25),
    ).rejects.toThrow(/timed out|aborted|failed/i);
  });

  it("passes only when GET /api/users/current returns is_admin: false", async () => {
    const okFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "u2", username: "evalbot", is_admin: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch;

    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "key-ok", okFetch),
    ).resolves.toBeUndefined();
  });
});

describe("Track 1D: config parity, env isolation, and CLI flags", () => {
  it("uses env-var references, pins a real PyPI galaxy-mcp release (never npm galaxy-ops 0.3.1), and matches contextWindow/maxTokens", () => {
    const prevKey = process.env.PROXY_API_KEY;
    const prevUrl = process.env.PROXY_URL;
    const prevGalaxyKey = process.env.GALAXY_API_KEY;
    process.env.PROXY_API_KEY = "SUPER_SECRET_PROXY_KEY_DO_NOT_WRITE";
    process.env.PROXY_URL = "https://secret-proxy.example/v1";
    process.env.GALAXY_API_KEY = "SUPER_SECRET_GALAXY_KEY_DO_NOT_WRITE";
    try {
      const version = resolvePinnedGalaxyMcpVersion();
      expect(version).toBe(DEFAULT_GALAXY_MCP_VERSION);
      expect(version).not.toBe("0.3.1");

      const cfg = buildOpenCodeConfig(TACC_MODEL, {
        galaxyEnabled: true,
        galaxyMcpVersion: version,
        skillsDir: "/tmp/orbit-skills",
      });
      const serialized = JSON.stringify(cfg);

      expect(serialized).not.toContain("SUPER_SECRET_PROXY_KEY_DO_NOT_WRITE");
      expect(serialized).not.toContain("SUPER_SECRET_GALAXY_KEY_DO_NOT_WRITE");
      expect(serialized).not.toContain("https://secret-proxy.example/v1");
      expect(serialized).toContain("{env:PROXY_URL}");
      expect(serialized).toContain("{env:PROXY_API_KEY}");
      expect(serialized).toContain("{env:GALAXY_URL}");
      expect(serialized).toContain("{env:GALAXY_API_KEY}");

      const mcp = (cfg as { mcp?: { galaxy?: { command?: string[] } } }).mcp?.galaxy;
      expect(mcp?.command).toEqual(["uvx", `galaxy-mcp==${version}`]);

      const modelDef = (
        cfg as {
          provider?: Record<
            string,
            { models?: Record<string, { limit?: { context?: number; output?: number } }> }
          >;
        }
      ).provider?.tacc?.models?.["MiniMax-M2.7"];
      expect(modelDef?.limit?.context).toBe(128000);
      expect(modelDef?.limit?.output).toBe(16384);

      const piMcp = buildBarePiMcpConfig(version);
      const piMcpStr = JSON.stringify(piMcp);
      expect(piMcpStr).not.toContain("SUPER_SECRET_GALAXY_KEY_DO_NOT_WRITE");
      expect(piMcpStr).toContain("${GALAXY_URL}");
      expect(piMcpStr).toContain("${GALAXY_API_KEY}");
      expect(piMcpStr).toContain(`galaxy-mcp==${version}`);
    } finally {
      if (prevKey === undefined) delete process.env.PROXY_API_KEY;
      else process.env.PROXY_API_KEY = prevKey;
      if (prevUrl === undefined) delete process.env.PROXY_URL;
      else process.env.PROXY_URL = prevUrl;
      if (prevGalaxyKey === undefined) delete process.env.GALAXY_API_KEY;
      else process.env.GALAXY_API_KEY = prevGalaxyKey;
    }
  });

  it("strips Galaxy credentials on non-Galaxy scenarios and clears inherited OPENCODE_CONFIG_* overrides", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      GALAXY_URL: "https://prod.galaxy.org",
      GALAXY_API_KEY: "admin-secret",
      ORBIT_GALAXY_API_KEY: "orbit-secret",
      LOOM_GALAXY_API_KEY: "loom-secret",
      OPENCODE_CONFIG_DIR: "/Users/dannon/.config/opencode",
      OPENCODE_CONFIG_CONTENT: '{"plugin":["evil"]}',
    };

    const ocNonGalaxy = buildOpenCodeEnv({
      baseEnv,
      scenarioEnv: undefined,
      galaxyEnabled: false,
      tmpRoot: "/tmp/oc-1",
      configPath: "/tmp/oc-1/opencode.json",
    });
    expect(ocNonGalaxy.GALAXY_URL).toBeUndefined();
    expect(ocNonGalaxy.GALAXY_API_KEY).toBeUndefined();
    expect(ocNonGalaxy.ORBIT_GALAXY_API_KEY).toBeUndefined();
    expect(ocNonGalaxy.LOOM_GALAXY_API_KEY).toBeUndefined();
    expect(ocNonGalaxy.OPENCODE_CONFIG_DIR).toBeUndefined();
    expect(ocNonGalaxy.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(ocNonGalaxy.OPENCODE_CONFIG).toBe("/tmp/oc-1/opencode.json");

    // scenario.env override is reflected in effective child env (so preflight checks it!)
    const ocGalaxy = buildOpenCodeEnv({
      baseEnv,
      scenarioEnv: { GALAXY_URL: "https://override.galaxy.org", GALAXY_API_KEY: "override-key" },
      galaxyEnabled: true,
      tmpRoot: "/tmp/oc-2",
      configPath: "/tmp/oc-2/opencode.json",
    });
    expect(ocGalaxy.GALAXY_URL).toBe("https://override.galaxy.org");
    expect(ocGalaxy.GALAXY_API_KEY).toBe("override-key");

    const piNonGalaxy = buildBarePiEnv({
      baseEnv,
      scenarioEnv: undefined,
      galaxyEnabled: false,
      tmpRoot: "/tmp/pi-1",
      agentDir: "/tmp/pi-1/.pi/agent",
    });
    expect(piNonGalaxy.GALAXY_URL).toBeUndefined();
    expect(piNonGalaxy.GALAXY_API_KEY).toBeUndefined();
  });

  it("loads builtin:mcp on bare-Pi when galaxyEnabled and uses --session (not --continue) for multi-turn archived OpenCode", () => {
    const bareGalaxyArgs = buildBarePiArgs({
      model: TACC_MODEL,
      galaxyEnabled: true,
      inputs: ["list histories"],
    });
    expect(bareGalaxyArgs).toContain("--no-extensions");
    expect(bareGalaxyArgs).toContain("-e");
    expect(bareGalaxyArgs).toContain("builtin:mcp");
    expect(bareGalaxyArgs).not.toContain("--no-mcp");

    const bareLocalArgs = buildBarePiArgs({
      model: TACC_MODEL,
      galaxyEnabled: false,
      inputs: ["say hello"],
    });
    expect(bareLocalArgs).toContain("--no-extensions");
    expect(bareLocalArgs).toContain("--no-mcp");
    expect(bareLocalArgs).not.toContain("builtin:mcp");

    const turn0 = buildOpenCodeRunArgs({ model: TACC_MODEL, input: "first turn" });
    expect(turn0).toContain("--archived");
    expect(turn0).not.toContain("--continue");
    expect(turn0).not.toContain("--session");

    const turn1 = buildOpenCodeRunArgs({
      model: TACC_MODEL,
      input: "second turn",
      sessionId: "ses_abc123",
    });
    expect(turn1).toContain("--session");
    expect(turn1).toContain("ses_abc123");
    expect(turn1).not.toContain("--continue");
  });
});

describe("Track 1D: event normalization, lifecycle parity, and failure grading", () => {
  it("normalizes OpenCode events (lifecycle, tool namespace, usage, sessionID, incomplete stream) and fails grading on incomplete stream", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", sessionID: "ses_123", part: { type: "step-start" } }),
      JSON.stringify({
        type: "tool_use",
        sessionID: "ses_123",
        part: {
          callID: "call-1",
          tool: "galaxy_get_histories",
          state: {
            status: "completed",
            input: { limit: 5 },
            output: '{"histories":[]}',
            metadata: { count: 0 },
          },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "call-2",
          tool: "galaxy_run_tool",
          state: {
            status: "error",
            input: { tool_id: "fastp" },
            error: "tool not found",
          },
        },
      }),
      JSON.stringify({ type: "text", part: { text: "ALPHATAU Found 0 histories." } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          reason: "stop",
          cost: 0.002,
          tokens: { input: 1200, output: 150, reasoning: 50, cache: { read: 800, write: 100 } },
        },
      }),
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "call-3",
          tool: "galaxy_get_tool_details",
          state: { status: "running", input: { tool_id: "fastp" } },
        },
      }),
      '{"type":"text","part":{"text":"truncated',
    ].join("\n");

    expect(extractOpenCodeSessionId(ndjson)).toBe("ses_123");

    const events = normalizeOpenCodeEvents(ndjson);
    expect(events.some((e) => e.type === "agent_start")).toBe(true);
    expect(events.some((e) => e.type === "turn_start")).toBe(true);

    // Known galaxy_ namespace normalized to bare tool names while preserving rawToolName
    const starts = events.filter((e) => e.type === "tool_execution_start");
    expect(starts.map((s) => [s.toolCallId, s.toolName, s.rawToolName])).toEqual([
      ["call-1", "get_histories", "galaxy_get_histories"],
      ["call-2", "run_tool", "galaxy_run_tool"],
      ["call-3", "get_tool_details", "galaxy_get_tool_details"],
    ]);

    const ends = events.filter((e) => e.type === "tool_execution_end");
    expect(ends).toHaveLength(2);
    expect(ends[0]).toMatchObject({
      toolCallId: "call-1",
      toolName: "get_histories",
      isError: false,
    });
    expect(ends[1]).toMatchObject({
      toolCallId: "call-2",
      toolName: "run_tool",
      isError: true,
    });

    const usage = sumUsage(events);
    expect(usage).toEqual({
      calls: 1,
      errors: 0,
      input: 1200,
      output: 200,
      cacheRead: 800,
      cacheWrite: 100,
      totalTokens: 2300,
      cost: 0.002,
    });

    // Incomplete stream markers must produce a failure in evaluate()
    const runWithIncomplete: ScenarioRun = {
      scenarioDir: "/tmp/s",
      scenario: {
        name: "smoke-echo",
        tier: 2,
        requiresModel: true,
        inputs: ["reply ALPHATAU"],
        assertions: {
          events: { mustInclude: ["agent_start", "turn_start"] },
          chatText: { mustInclude: ["ALPHATAU"] },
          exitCode: 0,
        },
      },
      harness: "opencode",
      model: TACC_MODEL,
      exitCode: 0,
      events,
      stdout: ndjson,
      stderr: "",
      notebookContent: null,
      activityEvents: [],
      failures: [],
      durationMs: 100,
    };
    const failures = evaluate(runWithIncomplete);
    expect(failures.some((f) => f.assertion === "run.streamIncomplete")).toBe(true);

    // Bare-Pi mcp__galaxy__ namespace normalization
    const bareEvents = normalizeBarePiEvents([
      {
        type: "tool_execution_start",
        toolCallId: "b1",
        toolName: "mcp__galaxy__update_history",
        args: {},
      },
      {
        type: "tool_execution_end",
        toolCallId: "b1",
        toolName: "mcp__galaxy__update_history",
        isError: false,
        result: {},
      },
    ]);
    expect(bareEvents[0]).toMatchObject({
      toolName: "update_history",
      rawToolName: "mcp__galaxy__update_history",
    });
    expect(bareEvents[1]).toMatchObject({
      toolName: "update_history",
      rawToolName: "mcp__galaxy__update_history",
    });

    // OpenCode provider error after matching text must fail grading
    const ocErrorEvents = normalizeOpenCodeEvents(
      [
        JSON.stringify({ type: "step_start" }),
        JSON.stringify({ type: "text", part: { text: "ALPHATAU" } }),
        JSON.stringify({ type: "error", error: { message: "provider disconnected" } }),
      ].join("\n"),
    );
    const ocErrorFailures = evaluate({
      ...runWithIncomplete,
      events: ocErrorEvents,
      exitCode: 1,
      scenario: {
        ...runWithIncomplete.scenario,
        assertions: { chatText: { mustInclude: ["ALPHATAU"] } },
      },
    });
    expect(ocErrorFailures.some((f) => f.assertion === "run.streamIncomplete")).toBe(true);

    // Bare-Pi timeout at clean JSON line boundary without turn_end/agent_end must fail grading
    const bareTruncated = normalizeBarePiEvents(
      [
        { type: "agent_start" },
        { type: "turn_start" },
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "ALPHATAU" },
        },
      ],
      -2,
    );
    const bareFailures = evaluate({
      ...runWithIncomplete,
      harness: "bare-pi",
      events: bareTruncated,
      exitCode: -2,
      scenario: {
        ...runWithIncomplete.scenario,
        assertions: { chatText: { mustInclude: ["ALPHATAU"] } },
      },
    });
    expect(bareFailures.some((f) => f.assertion === "run.timeout")).toBe(true);
    expect(bareFailures.some((f) => f.assertion === "run.streamIncomplete")).toBe(true);
  });

  it("keeps sequential harness results in separate JSONL files and separates harnesses in renderUsageTable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evals-harness-persist-"));
    try {
      const makeRun = (harness: "orbit" | "opencode"): ScenarioRun => ({
        scenarioDir: "/tmp/s",
        scenario: {
          name: "smoke-echo",
          tier: 2,
          requiresModel: true,
          inputs: ["hi"],
          assertions: {},
        },
        harness,
        model: TACC_MODEL,
        exitCode: 0,
        events: [
          {
            type: "turn_end",
            message: {
              role: "assistant",
              usage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 15,
                cost: { total: 0 },
              },
            },
          },
        ],
        stdout: "",
        stderr: "",
        notebookContent: null,
        activityEvents: [],
        failures: [],
        durationMs: 10,
      });

      const orbitFile = writeResultsJsonl([makeRun("orbit")], dir)!;
      const opencodeFile = writeResultsJsonl([makeRun("opencode")], dir)!;
      expect(orbitFile).not.toBe(opencodeFile);
      expect(fs.existsSync(orbitFile)).toBe(true);
      expect(fs.existsSync(opencodeFile)).toBe(true);

      const table = renderUsageTable([makeRun("orbit"), makeRun("opencode")])!;
      expect(table).toContain("| tacc:minimax-m2.7 |");
      expect(table).toContain("| opencode:tacc:minimax-m2.7 |");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Track 1D: CLI --harness parsing & orbitOnly skipping", () => {
  it("accepts --harness orbit|opencode|bare-pi and rejects unknown values with exitCode 2", () => {
    expect(parseArgs([])).toMatchObject({ harness: "orbit" });
    expect(parseArgs(["--harness", "orbit"])).toMatchObject({ harness: "orbit" });
    expect(parseArgs(["--harness", "opencode", "--model", "tacc:minimax-m2.7"])).toMatchObject({
      harness: "opencode",
      modelFilter: ["tacc:minimax-m2.7"],
    });
    expect(parseArgs(["--harness", "bare-pi", "galaxy-tools"])).toMatchObject({
      harness: "bare-pi",
      scenarioFilter: "galaxy-tools",
    });

    expect(() => parseArgs(["--harness", "claude-code"])).toThrow(
      /harness|orbit|opencode|bare-pi/i,
    );
    try {
      parseArgs(["--harness", "bogus"]);
    } catch (err) {
      expect((err as { exitCode?: number }).exitCode).toBe(2);
    }
    try {
      parseArgs(["--harness"]);
    } catch (err) {
      expect((err as { exitCode?: number }).exitCode).toBe(2);
    }
  });

  it("skips orbitOnly and Orbit-internal activity/notebook/config scenarios on non-Orbit harnesses", () => {
    const orbitOnlyScenario: Scenario = {
      name: "notebook-init-gate",
      tier: 2,
      requiresModel: true,
      orbitOnly: true,
      inputs: ["plan this"],
      assertions: {},
    };
    const activityScenario: Scenario = {
      name: "galaxy-tools-destructive-gate",
      tier: 2,
      requiresModel: true,
      requiresGalaxy: true,
      inputs: ["delete history"],
      assertions: { activity: { mustInclude: [{ kind: "guard.decision" }] } },
    };
    const sharedScenario: Scenario = {
      name: "smoke-echo",
      tier: 2,
      requiresModel: true,
      inputs: ["reply ALPHATAU"],
      assertions: { chatText: { mustInclude: ["ALPHATAU"] } },
    };

    expect(shouldSkipScenarioForHarness(orbitOnlyScenario, "orbit")).toBeNull();
    expect(shouldSkipScenarioForHarness(orbitOnlyScenario, "opencode")).toMatch(/orbitOnly/i);
    expect(shouldSkipScenarioForHarness(activityScenario, "opencode")).toMatch(
      /activity\.jsonl|Orbit/i,
    );
    expect(shouldSkipScenarioForHarness(activityScenario, "bare-pi")).toMatch(
      /activity\.jsonl|Orbit/i,
    );
    expect(shouldSkipScenarioForHarness(sharedScenario, "opencode")).toBeNull();
    expect(shouldSkipScenarioForHarness(sharedScenario, "bare-pi")).toBeNull();
  });
});
