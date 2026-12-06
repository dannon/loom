import { describe, expect, it, vi } from "vitest";
import {
  assertNonAdminGalaxyKey,
  buildOpenCodeConfig,
  normalizeOpenCodeEvents,
  resolveOrbitGalaxyOpsVersion,
} from "../evals/lib/opencode-runner.js";
import { buildBarePiMcpConfig } from "../evals/lib/bare-pi-runner.js";
import { parseArgs, shouldSkipScenarioForHarness } from "../evals/run.js";
import { sumUsage } from "../evals/lib/usage.js";
import type { ModelEntry, Scenario } from "../evals/lib/types.js";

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
  it("refuses admin Galaxy API keys (is_admin: true)", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: "u1", username: "admin", is_admin: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "secret-admin-key", mockFetch),
    ).rejects.toThrow(/admin/i);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://test.galaxyproject.org/api/users/current",
      expect.objectContaining({
        headers: expect.objectContaining({ "x-api-key": "secret-admin-key" }),
      }),
    );
  });

  it("refuses HTTP 500 or missing is_admin field", async () => {
    const errFetch = vi.fn(async () => new Response("Internal Server Error", { status: 500 })) as unknown as typeof fetch;
    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org/", "key-1", errFetch),
    ).rejects.toThrow(/500|failed/i);

    const ambiguousFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: "u1", username: "alice" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;
    await expect(
      assertNonAdminGalaxyKey("https://test.galaxyproject.org", "key-1", ambiguousFetch),
    ).rejects.toThrow(/non-admin|is_admin/i);
  });

  it("passes only when GET /api/users/current returns is_admin: false", async () => {
    const okFetch = vi.fn(async () =>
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

describe("Track 1D: buildOpenCodeConfig & buildBarePiMcpConfig parity", () => {
  it("uses env-var references (never raw secrets), pins galaxy-mcp version, and matches contextWindow/maxTokens", () => {
    const prevKey = process.env.PROXY_API_KEY;
    const prevUrl = process.env.PROXY_URL;
    const prevGalaxyKey = process.env.GALAXY_API_KEY;
    process.env.PROXY_API_KEY = "SUPER_SECRET_PROXY_KEY_DO_NOT_WRITE";
    process.env.PROXY_URL = "https://secret-proxy.example/v1";
    process.env.GALAXY_API_KEY = "SUPER_SECRET_GALAXY_KEY_DO_NOT_WRITE";
    try {
      const version = resolveOrbitGalaxyOpsVersion();
      expect(version).toMatch(/^\d+\.\d+\.\d+/);

      const cfg = buildOpenCodeConfig(TACC_MODEL, {
        galaxyEnabled: true,
        galaxyMcpVersion: version,
        skillsDir: "/tmp/orbit-skills",
      });
      const serialized = JSON.stringify(cfg);

      // Must never write literal secret values onto disk
      expect(serialized).not.toContain("SUPER_SECRET_PROXY_KEY_DO_NOT_WRITE");
      expect(serialized).not.toContain("SUPER_SECRET_GALAXY_KEY_DO_NOT_WRITE");
      expect(serialized).not.toContain("https://secret-proxy.example/v1");

      // Uses OpenCode env-var interpolation refs
      expect(serialized).toContain("{env:PROXY_URL}");
      expect(serialized).toContain("{env:PROXY_API_KEY}");
      expect(serialized).toContain("{env:GALAXY_URL}");
      expect(serialized).toContain("{env:GALAXY_API_KEY}");

      // Pins uvx galaxy-mcp==<version> matching Orbit's @galaxyproject/galaxy-ops version
      const mcp = (cfg as { mcp?: { galaxy?: { command?: string[] } } }).mcp?.galaxy;
      expect(mcp?.command).toEqual(["uvx", `galaxy-mcp==${version}`]);

      // Matches contextWindow and maxTokens
      const modelDef = (
        cfg as {
          provider?: Record<string, { models?: Record<string, { limit?: { context?: number; output?: number } }> }>;
        }
      ).provider?.tacc?.models?.["MiniMax-M2.7"];
      expect(modelDef?.limit?.context).toBe(128000);
      expect(modelDef?.limit?.output).toBe(16384);

      // Bare-Pi MCP config also uses env-var refs and pins the exact same version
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
});

describe("Track 1D: normalizeOpenCodeEvents", () => {
  it("preserves tool-call IDs, error flags, incomplete stream indicators, and token/cache usage", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", part: { type: "step-start" } }),
      JSON.stringify({
        type: "tool_use",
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
      JSON.stringify({ type: "text", part: { text: "Found 0 histories." } }),
      JSON.stringify({
        type: "step_finish",
        part: {
          reason: "stop",
          cost: 0.002,
          tokens: { input: 1200, output: 150, reasoning: 50, cache: { read: 800, write: 100 } },
        },
      }),
      // Incomplete / truncated trailing tool call + partial JSON line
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

    const events = normalizeOpenCodeEvents(ndjson);

    const starts = events.filter((e) => e.type === "tool_execution_start");
    expect(starts.map((s) => [s.toolCallId, s.toolName])).toEqual([
      ["call-1", "galaxy_get_histories"],
      ["call-2", "galaxy_run_tool"],
      ["call-3", "galaxy_get_tool_details"],
    ]);

    const ends = events.filter((e) => e.type === "tool_execution_end");
    expect(ends).toHaveLength(2);
    expect(ends[0]).toMatchObject({
      toolCallId: "call-1",
      toolName: "galaxy_get_histories",
      isError: false,
    });
    expect(ends[1]).toMatchObject({
      toolCallId: "call-2",
      toolName: "galaxy_run_tool",
      isError: true,
    });

    const textDeltas = events
      .filter((e) => e.type === "message_update")
      .map((e) => (e.assistantMessageEvent as { delta?: string }).delta)
      .join("");
    expect(textDeltas).toBe("Found 0 histories.");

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

    const incomplete = events.filter((e) => e.type === "stream_incomplete");
    expect(incomplete.length).toBeGreaterThanOrEqual(2);
    expect(incomplete.some((e) => e.reason === "unfinished_tool_call" && e.toolCallId === "call-3")).toBe(true);
    expect(incomplete.some((e) => e.reason === "truncated_json_line")).toBe(true);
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

    expect(() => parseArgs(["--harness", "claude-code"])).toThrow(/harness|orbit|opencode|bare-pi/i);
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

  it("skips orbitOnly scenarios on non-Orbit harnesses with a clear reason", () => {
    const orbitOnlyScenario: Scenario = {
      name: "notebook-init-gate",
      tier: 2,
      requiresModel: true,
      orbitOnly: true,
      inputs: ["plan this"],
      assertions: {},
    };
    const sharedScenario: Scenario = {
      name: "galaxy-tools-list",
      tier: 2,
      requiresModel: true,
      requiresGalaxy: true,
      inputs: ["list histories"],
      assertions: {},
    };

    expect(shouldSkipScenarioForHarness(orbitOnlyScenario, "orbit")).toBeNull();
    expect(shouldSkipScenarioForHarness(orbitOnlyScenario, "opencode")).toMatch(/orbitOnly/i);
    expect(shouldSkipScenarioForHarness(orbitOnlyScenario, "bare-pi")).toMatch(/orbitOnly/i);
    expect(shouldSkipScenarioForHarness(sharedScenario, "opencode")).toBeNull();
    expect(shouldSkipScenarioForHarness(sharedScenario, "bare-pi")).toBeNull();
  });
});
