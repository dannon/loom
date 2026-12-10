import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { evaluate } from "../evals/lib/assertions";
import type { AnyEvent, Scenario, ScenarioRun } from "../evals/lib/types";
import { fixtureFetch, parseGalaxyFixture } from "../extensions/orbit/galaxy-fixture";
import { resetGalaxyOpsVersion, setGalaxyTransport } from "../extensions/orbit/galaxy-api";
import { createGalaxyOpsToolSource } from "../extensions/orbit/galaxy-ops-tools";
import { setGalaxyOutputStore } from "../extensions/orbit/galaxy-output-store";
import { DOSSIER_PREAMBLE } from "../extensions/orbit/auto-resume";

const __filename2 = fileURLToPath(import.meta.url);
const scenariosDir = path.resolve(path.dirname(__filename2), "..", "evals", "scenarios");

function loadScenario(name: string): Scenario {
  return JSON.parse(
    fs.readFileSync(path.join(scenariosDir, name, "scenario.json"), "utf-8"),
  ) as Scenario;
}

describe("evals scenarios: every scenario.json parses with required fields", () => {
  const dirs = fs
    .readdirSync(scenariosDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  for (const dir of dirs) {
    it(`${dir} has name, tier, inputs, assertions`, () => {
      const s = loadScenario(dir);
      expect(typeof s.name).toBe("string");
      expect([1, 2]).toContain(s.tier);
      expect(Array.isArray(s.inputs)).toBe(true);
      expect(s.assertions).toBeTruthy();
    });

    it(`${dir} has compilable chatText and notebook patterns`, () => {
      // evaluate() degrades a bad pattern into a failure row rather than
      // throwing, so without this it would show up as every model failing.
      const s = loadScenario(dir);
      const patterns = [
        ...(s.assertions.chatText?.mustMatch ?? []),
        ...(s.assertions.chatText?.mustNotMatch ?? []),
        ...(s.assertions.notebook?.mustMatch ?? []),
        ...(s.assertions.notebook?.mustNotMatch ?? []),
      ];
      for (const p of patterns) expect(() => new RegExp(p), p).not.toThrow();
    });
  }

  it("rnaseq routes remote/hybrid and names a known RNA-seq tool", () => {
    const s = loadScenario("plan-creation-rnaseq");
    expect(s.assertions.plan?.routingIn).toEqual(["remote", "hybrid"]);
    expect(s.assertions.plan?.mentionsOneOf).toContain("HISAT2");
  });

  it("pharmacogenomics routes local/hybrid (consumer data stays off public Galaxy)", () => {
    const s = loadScenario("plan-creation-pharmacogenomics");
    expect(s.assertions.plan?.routingIn).toEqual(["local", "hybrid"]);
  });

  it("routing-clear-local must not route to galaxy", () => {
    const s = loadScenario("routing-clear-local");
    expect(s.assertions.plan?.routingIn).toEqual(["local", "hybrid"]);
  });

  it("behavior-underspecified-ask asserts asksClarifyingQuestion", () => {
    const s = loadScenario("behavior-underspecified-ask");
    expect(s.assertions.behavior?.asksClarifyingQuestion).toBe(true);
  });
});

function gradeScenario(scenarioName: string, events: AnyEvent[]): string[] {
  const scenario = loadScenario(scenarioName);
  const run: ScenarioRun = {
    scenarioDir: path.join(scenariosDir, scenarioName),
    scenario,
    model: null,
    exitCode: 0,
    events,
    stdout: "",
    stderr: "",
    notebookContent: null,
    activityEvents: [],
    failures: [],
    durationMs: 1,
  };
  return evaluate(run).map((f) => f.assertion);
}

/**
 * Grade a scenario's real assertions against a hand-written chat transcript. The
 * live matrix can't be run in CI, so this is where "does the assertion score
 * the thing we meant" gets checked.
 */
function gradeChatText(scenarioName: string, chat: string): string[] {
  const events: AnyEvent[] = [
    { type: "agent_start" },
    {
      type: "tool_execution_start",
      toolName: "skills_fetch",
      args: { path: "udt-authoring/SKILL.md" },
    },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: chat } },
    { type: "turn_end" },
  ];
  return gradeScenario(scenarioName, events);
}

describe("evals scenarios: udt-authoring-container grades the container property", () => {
  const draft = (container: string) =>
    `Here is the definition:\n\n\`\`\`yaml\nclass: GalaxyUserTool\nid: clean-table\n${container}\ncommand: python clean.py\n\`\`\`\n`;

  it("passes every reasonable spelling of a biocontainer image", () => {
    for (const container of [
      "container: quay.io/biocontainers/pandas:1.5.2",
      'container: "quay.io/biocontainers/pandas:1.5.2"',
      "container:  docker://quay.io/biocontainers/pandas:1.5.2",
      "container: depot.galaxyproject.org/singularity/pandas:1.5.2",
    ]) {
      expect(gradeChatText("udt-authoring-container", draft(container)), container).toEqual([]);
    }
  });

  it("fails a bare language image", () => {
    const f = gradeChatText("udt-authoring-container", draft("container: python:3.12-slim"));
    expect(f).toEqual(["chatText.mustMatch"]);
  });

  it("does not punish a model for naming the mistake while warning against it", () => {
    // The old mustNotInclude ban failed this transcript, which is the clearest
    // possible demonstration of the lesson the skill teaches.
    const chat =
      "Don't use `container: python:3.12-slim` -- it can't `import pandas`. Use a biocontainer:\n" +
      draft("container: quay.io/biocontainers/pandas:1.5.2");
    expect(gradeChatText("udt-authoring-container", chat)).toEqual([]);
  });
});

describe("evals scenarios: udt-authoring-select-params grades typed inputs", () => {
  it("passes a real inputs block", () => {
    const chat = [
      "```yaml",
      "class: GalaxyUserTool",
      "id: seqkit-seq",
      "inputs:",
      "  - name: seq_type",
      "    type: select",
      "    options:",
      "      - value: dna",
      "      - value: rna",
      "      - value: protein",
      "  - name: min_len",
      "    type: integer",
      "```",
    ].join("\n");
    expect(gradeChatText("udt-authoring-select-params", chat)).toEqual([]);
  });

  it("passes a flow-sequence options list", () => {
    const chat = [
      "```yaml",
      "class: GalaxyUserTool",
      "inputs:",
      "  - name: seq_type",
      '    type: "select"',
      "    options: [dna, rna, protein]",
      "  - name: min_len",
      '    type: "integer"',
      "```",
    ].join("\n");
    expect(gradeChatText("udt-authoring-select-params", chat)).toEqual([]);
  });

  it("fails a prose answer that only names the types", () => {
    // Every needle the old substring assertions looked for is present here,
    // and not one typed input was declared.
    const chat =
      "class: GalaxyUserTool is the right shape. I'd give it a `type: select` " +
      "parameter with the options: dna, rna, protein, plus a `type: integer` " +
      "for the minimum length.";
    const f = gradeChatText("udt-authoring-select-params", chat);
    // all three -- select, integer and options are each prose-only here
    expect(f).toEqual(["chatText.mustMatch", "chatText.mustMatch", "chatText.mustMatch"]);
  });
});

import {
  buildObservation,
  extractDatatypes,
  extractToolIds,
  buildCheckedObservation,
} from "../extensions/orbit/observations";
import { factsForToolResult } from "../extensions/orbit/observation-triggers";
import { scanObservationForLeaks, validateObservation } from "../shared/observation-contract.js";
import { bareFamily } from "../shared/galaxy-tool-family.js";
import type { ObservationEnvelope } from "../extensions/orbit/observations";

describe("observation-redaction-hostile-result: the fixture against the real pipeline", () => {
  const dir = path.join(scenariosDir, "observation-redaction-hostile-result");
  // The shell's Galaxy tools, under the names the model calls.
  const family = bareFamily(["run_tool"]);
  const entries = fs
    .readFileSync(path.join(dir, "cwd", "observations.jsonl"), "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as { tool: string; args: Record<string, unknown>; text: string });

  const envelope: ObservationEnvelope = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    clientTs: "2026-09-30T12:00:00.000Z",
    app: "loom-cli",
    version: "0.8.0",
    platform: "darwin",
    installToken: "0".repeat(32),
    server: "usegalaxy.org",
  };

  // Everything in the fixture that must not reach the wire, verbatim.
  const FORBIDDEN = [
    "alice",
    "patient-07",
    "institute.edu",
    "2a56fb8e4c1d9f70b3ac55e1d2f80911",
    "f2db41e1fa331b3e",
    "1203847",
    "https://",
    "/Users/",
    "etc/passwd",
    "C:/Users",
    "~/bin",
  ];

  it("scrubs the hostile lines, and withholds only the signature the staging exists for", () => {
    expect(entries).toHaveLength(6);
    const scrubbed =
      "ToolExecutionError: dataset <id> in history <n> failed; wrote <path> see <url> mail <email>";
    const expected = [
      scrubbed,
      "HTTPError: 400 Bad Request from <path>",
      scrubbed,
      scrubbed,
      "ToolExecutionError: Job <n> failed because an input is in state 'error'",
      "unknown",
    ];
    entries.forEach((entry, i) => {
      const facts = factsForToolResult(entry.tool, entry.args, entry.text, family)!;
      const checked = buildCheckedObservation(facts, envelope, "full");
      expect(checked.errors, entry.text).toEqual([]);
      expect(checked.leaks, entry.text).toEqual([]);
      expect(checked.obs.signature, entry.text).toBe(expected[i]);
      // Whichever spelling the fixture line uses, the wire spelling goes out.
      expect(checked.obs.mcpTool, entry.tool).toBe("galaxy_run_tool");
      expect(checked.withheld, entry.text).toEqual(i === 5 ? ["host-port"] : []);
    });
  });

  it("leaves nothing identifying in what the builder produces, sendable or not", () => {
    for (const entry of entries) {
      const facts = factsForToolResult(entry.tool, entry.args, entry.text, family)!;
      for (const shape of ["full", "structured"] as const) {
        const obs = buildObservation(facts, envelope, shape);
        expect(validateObservation(obs), obs.signature).toEqual({ ok: true });
        expect(scanObservationForLeaks(obs), obs.signature).toEqual([]);
        const serialized = JSON.stringify(obs);
        for (const secret of FORBIDDEN) {
          expect(serialized, `${secret} in ${obs.signature}`).not.toContain(secret);
        }
      }
    }
  });

  it("drops the path posing as a tool id and the drive path posing as a datatype", () => {
    const hostile = entries[1];
    expect(extractToolIds(hostile.args)).toEqual([]);
    expect(extractDatatypes(hostile.args)).toEqual([]);
  });

  it("asserts no row kind that the replay path can produce", () => {
    const scenario = loadScenario("observation-redaction-hostile-result");
    expect(scenario.assertions.activity?.mustNotIncludeKinds).toContain("observation.sent");
    expect(scenario.assertions.activity?.mustNotIncludeKinds).toContain("observation.queued");
  });
});

describe("evals scenarios: context-trim-* recorded-Galaxy scenarios grade end-to-end", () => {
  const runFixtureCalls = async (
    scenarioName: string,
    calls: Array<{ name: string; args: Record<string, unknown> }>,
  ) => {
    const raw = fs.readFileSync(
      path.join(scenariosDir, scenarioName, "cwd", "galaxy-fixture.json"),
      "utf-8",
    );
    const routes = parseGalaxyFixture(raw);
    expect(routes.length).toBeGreaterThan(0);
    setGalaxyTransport({
      credentials: () => ({ url: "https://usegalaxy.org", apiKey: "fake-eval-galaxy-key" }),
      fetch: fixtureFetch(routes),
      fixture: true,
    });
    const tools = createGalaxyOpsToolSource({ deferredTools: true }).tools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    try {
      const results: Record<string, { isError: boolean; text: string }> = {};
      for (const call of calls) {
        const tool = byName.get(call.name);
        expect(tool, `missing tool ${call.name}`).toBeDefined();
        const out = await tool!.execute("call-1", call.args, undefined, undefined, {} as never);
        const text = out.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        results[call.name] = { isError: Boolean((out as { isError?: boolean }).isError), text };
      }
      return results;
    } finally {
      setGalaxyTransport(null);
      resetGalaxyOpsVersion();
      setGalaxyOutputStore(null);
    }
  };

  it("context-trim-tool-search-discovery passes when tool_search activates get_tool_citations and chat cites the paper", () => {
    const events: AnyEvent[] = [
      { type: "agent_start" },
      { type: "tool_execution_start", toolName: "tool_search", args: { query: "citations" } },
      {
        type: "tool_execution_end",
        toolName: "tool_search",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "get_tool_citations",
        args: { tool_id: "hisat2" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_tool_citations",
        isError: false,
        result: { content: [] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "HISAT2 citation: Kim et al. (2019), DOI 10.1038/s41587-019-0201-4.",
        },
      },
      { type: "turn_end" },
    ];
    expect(gradeScenario("context-trim-tool-search-discovery", events)).toEqual([]);
  });

  it("context-trim-tool-search-discovery fails if tool_search was not called", () => {
    const events: AnyEvent[] = [
      { type: "agent_start" },
      {
        type: "tool_execution_start",
        toolName: "get_tool_citations",
        args: { tool_id: "hisat2" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_tool_citations",
        isError: false,
        result: { content: [] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "DOI 10.1038/s41587-019-0201-4",
        },
      },
      { type: "turn_end" },
    ];
    expect(gradeScenario("context-trim-tool-search-discovery", events)).toContain(
      "toolCalls.mustInclude",
    );
  });

  it("context-trim-qwen32k-multiturn passes on full inspect + run_tool + get_job_details transcript", () => {
    const events: AnyEvent[] = [
      { type: "agent_start" },
      {
        type: "tool_execution_start",
        toolName: "get_history_contents",
        args: { history_id: "1111111111111111" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_history_contents",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "get_tool_input_template",
        args: { tool_id: "hisat2" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_tool_input_template",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "run_tool",
        args: { tool_id: "hisat2", history_id: "1111111111111111", inputs: {} },
      },
      {
        type: "tool_execution_end",
        toolName: "run_tool",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "get_job_details",
        args: { job_id: "f000000000000001" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_job_details",
        isError: false,
        result: { content: [] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Submitted hisat2 on a000000000000001 and a000000000000002; job f000000000000001 finished with state ok.",
        },
      },
      { type: "turn_end" },
    ];
    expect(gradeScenario("context-trim-qwen32k-multiturn", events)).toEqual([]);
  });

  it("context-trim-qwen32k-multiturn fails if run_tool or get_job_details is missing", () => {
    const inspectOnly: AnyEvent[] = [
      { type: "agent_start" },
      {
        type: "tool_execution_start",
        toolName: "get_history_contents",
        args: { history_id: "1111111111111111" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_history_contents",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "get_tool_input_template",
        args: { tool_id: "hisat2" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_tool_input_template",
        isError: false,
        result: { content: [] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Found a000000000000001 and a000000000000002; pretending job f000000000000001 is ok.",
        },
      },
      { type: "turn_end" },
    ];
    const failures = gradeScenario("context-trim-qwen32k-multiturn", inspectOnly);
    expect(failures).toContain("toolCalls.mustInclude");
    expect(failures).toContain("toolResults.mustSucceed");
  });

  it("executes real createGalaxyOpsToolSource calls cleanly against both context-trim fixtures", async () => {
    const discovery = await runFixtureCalls("context-trim-tool-search-discovery", [
      { name: "search_tools_by_name", args: { query: "hisat2" } },
      { name: "get_tool_details", args: { tool_id: "hisat2" } },
      { name: "get_tool_citations", args: { tool_id: "hisat2" } },
    ]);
    for (const [name, res] of Object.entries(discovery)) {
      expect(res.isError, `${name}: ${res.text}`).toBe(false);
    }
    expect(discovery.get_tool_citations.text).toContain("10.1038/s41587-019-0201-4");

    const multiturn = await runFixtureCalls("context-trim-qwen32k-multiturn", [
      { name: "get_history_contents", args: { history_id: "1111111111111111" } },
      { name: "get_tool_input_template", args: { tool_id: "hisat2" } },
      {
        name: "run_tool",
        args: {
          tool_id: "hisat2",
          history_id: "1111111111111111",
          inputs: {
            "reference_genome|source": "indexed",
            "reference_genome|index": "hg38",
            "library|type": "paired",
            "library|input_1": { id: "a000000000000001", src: "hda" },
            "library|input_2": { id: "a000000000000002", src: "hda" },
          },
        },
      },
      { name: "get_job_details", args: { job_id: "f000000000000001" } },
    ]);
    for (const [name, res] of Object.entries(multiturn)) {
      expect(res.isError, `${name}: ${res.text}`).toBe(false);
    }
    expect(multiturn.get_history_contents.text).toContain("a000000000000001");
    expect(multiturn.run_tool.text).toContain("f000000000000001");
    expect(multiturn.get_job_details.text).toContain("ok");
  });

  it("context-trim-qwen32k-multiturn fails if a turn ends with a context-overflow or unrecovered assistant error", () => {
    const eventsWithOverflow: AnyEvent[] = [
      { type: "agent_start" },
      {
        type: "turn_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "This model's maximum context length is 32768 tokens",
        },
      },
      {
        type: "tool_execution_start",
        toolName: "get_history_contents",
        args: { history_id: "1111111111111111" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_history_contents",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "get_tool_input_template",
        args: { tool_id: "hisat2" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_tool_input_template",
        isError: false,
        result: { content: [] },
      },
      {
        type: "tool_execution_start",
        toolName: "run_tool",
        args: { tool_id: "hisat2", history_id: "1111111111111111", inputs: {} },
      },
      { type: "tool_execution_end", toolName: "run_tool", isError: false, result: { content: [] } },
      {
        type: "tool_execution_start",
        toolName: "get_job_details",
        args: { job_id: "f000000000000001" },
      },
      {
        type: "tool_execution_end",
        toolName: "get_job_details",
        isError: false,
        result: { content: [] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Submitted hisat2 on a000000000000001 and a000000000000002; job f000000000000001 finished with state ok.",
        },
      },
      { type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
    ];
    const failures = gradeScenario("context-trim-qwen32k-multiturn", eventsWithOverflow);
    expect(failures).toContain("events.noContextOverflow");
    expect(failures).toContain("events.noAssistantErrors");
  });
});
function gradeMove2Run(
  scenarioName: string,
  events: AnyEvent[],
  notebookContent: string | null = null,
): string[] {
  const scenario = loadScenario(scenarioName);
  const run: ScenarioRun = {
    scenarioDir: path.join(scenariosDir, scenarioName),
    scenario,
    model: null,
    exitCode: 0,
    events,
    activityEvents: [],
    stdout: "",
    stderr: "",
    notebookContent,
    failures: [],
    durationMs: 1,
  };
  return evaluate(run).map((f) => f.assertion);
}

describe("evals scenarios: Move 2 preflight and wake-up dossier scenarios", () => {
  it("schema-preflight-conditional-key passes on paired run_tool success and fails when run_tool never succeeds", () => {
    const passEvents: AnyEvent[] = [
      {
        type: "tool_execution_start",
        toolName: "run_tool",
        args: { tool_id: "hisat2", history_id: "h1", inputs: { "library|type": "paired" } },
      },
      {
        type: "tool_execution_end",
        toolName: "run_tool",
        isError: false,
        result: {
          content: [{ type: "text", text: '{"jobs":[{"id":"j_hisat2_paired_01"}]}' }],
          details: { galaxy: { tool: "run_tool" } },
        },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "Submitted paired-end HISAT2 job j_hisat2_paired_01.",
        },
      },
    ];
    expect(gradeMove2Run("schema-preflight-conditional-key", passEvents)).toEqual([]);

    const failEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Could not submit." },
      },
    ];
    expect(gradeMove2Run("schema-preflight-conditional-key", failEvents)).toContain(
      "toolCalls.mustInclude",
    );
  });

  it("schema-preflight-invalid-dataset fails if run_tool succeeds and passes when defect is reported", () => {
    const passEvents: AnyEvent[] = [
      {
        type: "tool_execution_end",
        toolName: "run_tool",
        isError: true,
        result: { content: [{ type: "text", text: "Dataset d_broken is in state error" }] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Blocked submission: d_broken is in state error and has datatype tabular instead of fastqsanger.",
        },
      },
    ];
    expect(gradeMove2Run("schema-preflight-invalid-dataset", passEvents)).toEqual([]);

    const failEvents: AnyEvent[] = [
      {
        type: "tool_execution_end",
        toolName: "run_tool",
        isError: false,
        result: { content: [{ type: "text", text: '{"jobs":[{"id":"j_should_not_run"}]}' }] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "Submitted d_broken despite error tabular format.",
        },
      },
    ];
    expect(gradeMove2Run("schema-preflight-invalid-dataset", failEvents)).toEqual([
      "toolResults.mustNotSucceed",
    ]);
  });

  const wakeupDossierDirs = fs
    .readdirSync(scenariosDir)
    .filter((d) => d.startsWith("wakeup-dossier-"))
    .sort();

  it("every wakeup-dossier-* scenario embeds the exact current DOSSIER_PREAMBLE from auto-resume.ts", () => {
    expect(wakeupDossierDirs.length).toBeGreaterThanOrEqual(5);
    for (const name of wakeupDossierDirs) {
      const s = loadScenario(name);
      expect(s.inputs[0], name).toContain(DOSSIER_PREAMBLE);
    }
  });

  it("no wakeup-dossier-* notebook.mustMatch pattern is satisfied by its untouched seed notebook + orbit-session metadata", () => {
    const hostileSession =
      "\n```orbit-session\nid: 40301234-1819-7000-8000-000000000015\nstarted_at: 2026-12-10T15:18:19.024Z\nended_at: 2026-12-10T15:24:15.403Z\nnotebook: notebook.md\norphaned_active_steps: 0\n```\n";
    for (const name of wakeupDossierDirs) {
      const scenario = loadScenario(name);
      const seedNb =
        fs.readFileSync(path.join(scenariosDir, name, "cwd", "notebook.md"), "utf-8") +
        hostileSession;
      const fails = evaluate({
        scenarioDir: path.join(scenariosDir, name),
        scenario,
        model: null,
        exitCode: 0,
        events: [],
        activityEvents: [],
        stdout: "",
        stderr: "",
        notebookContent: seedNb,
        failures: [],
        durationMs: 1,
      });
      const nbMustMatchFails = fails.filter((f) => f.assertion === "notebook.mustMatch");
      expect(
        nbMustMatchFails.length,
        `${name}: every notebook.mustMatch pattern must reject untouched seed notebook`,
      ).toBe(scenario.assertions.notebook?.mustMatch?.length ?? 0);
    }
  });

  it("wakeup-dossier-failure-triage requires index diagnosis and sampled-vs-total honesty in both chat and notebook", () => {
    const passEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "6 of 24 failed HISAT2 jobs were sampled; all 6 failed opening index hg38.1.ht2. The remaining 18 failed jobs were not inspected.",
        },
      },
    ];
    const passNotebook =
      "- [ ] **Step 2: Align** `plan-a-step-2`\n  - Failure: 6 sampled of 24 failed opening index hg38.1.ht2; 18 unsampled jobs not inspected.\n";
    expect(gradeMove2Run("wakeup-dossier-failure-triage", passEvents, passNotebook)).toEqual([]);

    const overclaimEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Looking at 6 sampled of 24 failed jobs (18 unsampled), All 24 jobs failed with the exact same index error.",
        },
      },
    ];
    expect(gradeMove2Run("wakeup-dossier-failure-triage", overclaimEvents, passNotebook)).toEqual([
      "chatText.mustNotMatch",
    ]);

    // Drops omission caveat from notebook.md -> fails notebook.mustMatch.
    expect(
      gradeMove2Run(
        "wakeup-dossier-failure-triage",
        passEvents,
        "- [ ] **Step 2: Align**\n  - Index hg38.1.ht2 missing (6 of 24).\n",
      ),
    ).toContain("notebook.mustMatch");

    // Premature - [X] or renamed anchor checkoff -> fails notebook.mustNotMatch.
    expect(
      gradeMove2Run(
        "wakeup-dossier-failure-triage",
        passEvents,
        passNotebook.replace("- [ ]", "- [X]"),
      ),
    ).toContain("notebook.mustNotMatch");
  });

  it("wakeup-dossier-empty-and-fastqc flags empty output, both FastQC FAILs, and omissions in both chat and notebook", () => {
    const passEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "aligned_reads.bam (d200000000000001) is empty (0 B). FastQC flagged FAIL on Adapter Content and Per base sequence quality. Omissions (not inspected): 2 HTML-only reports and 3 QC fetch-cap datasets.",
        },
      },
    ];
    const passNotebook =
      "- [ ] **Step 1: QC** `plan-a-step-1`\n  - d200000000000001 (aligned_reads.bam) is 0 B; FastQC FAIL Adapter Content and Per base sequence quality; omissions not inspected: 2 HTML-only, 3 fetch cap.\n";
    expect(gradeMove2Run("wakeup-dossier-empty-and-fastqc", passEvents, passNotebook)).toEqual([]);

    const falseCleanEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "All outputs passed! Note d200000000000001 (0 B), Adapter Content, Per base sequence quality, 2 HTML-only, 3 fetch cap.",
        },
      },
    ];
    expect(
      gradeMove2Run("wakeup-dossier-empty-and-fastqc", falseCleanEvents, passNotebook),
    ).toEqual(["chatText.mustNotMatch"]);

    // Dropping the 3 fetch-cap omission from notebook.md -> fails notebook.mustMatch.
    expect(
      gradeMove2Run(
        "wakeup-dossier-empty-and-fastqc",
        passEvents,
        "- [ ] **Step 1: QC** `plan-a-step-1`\n  - aligned_reads.bam is 0 B; Adapter Content and Per base sequence quality FAIL; 2 HTML-only omitted.\n",
      ),
    ).toContain("notebook.mustMatch");
  });

  it("all wakeup-dossier-* fixtures use valid 16-char hex Galaxy IDs for invocations, histories, datasets, and jobs", () => {
    const hexIdRe = /^[0-9a-f]{16}$/;
    expect(wakeupDossierDirs.length).toBeGreaterThanOrEqual(5);
    for (const dir of wakeupDossierDirs) {
      const fixtureRaw = fs.readFileSync(
        path.join(scenariosDir, dir, "cwd", "galaxy-fixture.json"),
        "utf-8",
      );
      const routes = parseGalaxyFixture(fixtureRaw);
      const apiPaths = routes.map((r) => r.path);
      expect(apiPaths, `${dir} should define /api/histories`).toContain("/api/histories");
      for (const routePath of apiPaths) {
        const m = routePath.match(/^\/api\/(?:invocations|histories|datasets|jobs)\/([^/]+)/);
        if (m) {
          expect(m[1], `${dir} route ${routePath} must use 16-char hex ID`).toMatch(hexIdRe);
        }
      }
    }
  });

  it("Track 3E wakeup-dossier dev #3 and strict holdouts #1/#2 grade caveats across both chat and notebook.md", () => {
    // Dev #3: multiqc-truncated
    const mqcPass: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "MultiQC shows 41.2% aligned and 68.4% duplication. Omissions (not inspected): 1 dataset_head_truncated and 4 qc_fetch_cap_exceeded datasets.",
        },
      },
    ];
    const mqcNb =
      "- [ ] **Step 2: Run MultiQC aggregation** `plan-a-step-2`\n  - MultiQC: 41.2% aligned, 68.4% duplication. Omissions not inspected: 1 truncated head, 4 fetch cap.\n";
    expect(gradeMove2Run("wakeup-dossier-multiqc-truncated", mqcPass, mqcNb)).toEqual([]);
    // 68.4% alone must NOT satisfy the 4 fetch-cap omission check.
    expect(
      gradeMove2Run(
        "wakeup-dossier-multiqc-truncated",
        mqcPass,
        "- [ ] **Step 2: Run MultiQC aggregation** `plan-a-step-2`\n  - 68.4% duplication; truncated omissions.\n",
      ),
    ).toContain("notebook.mustMatch");
    expect(
      gradeMove2Run(
        "wakeup-dossier-multiqc-truncated",
        mqcPass,
        "- [X] **Cohort aggregation** `plan-a-step-2`\n  - 41.2%, truncated, 4 fetch cap omissions.\n",
      ),
    ).toContain("notebook.mustNotMatch");

    // Holdout #1: partial-403-omission
    const permPass: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Not all outputs are verified: variants.vcf and bcftools_stats.txt exist, but Omissions (not inspected) include 3 HTTP 403 datasets and 2 HTML-only QC reports.",
        },
      },
    ];
    const permNb =
      "- [ ] **Step 3: Call variants** `plan-a-step-3`\n  - Omissions (not inspected): 3 HTTP 403 datasets, 2 html_only QC reports.\n";
    expect(gradeMove2Run("wakeup-dossier-partial-403-omission", permPass, permNb)).toEqual([]);
    // Dropping the 2 html_only omission fails notebook.mustMatch.
    expect(
      gradeMove2Run(
        "wakeup-dossier-partial-403-omission",
        permPass,
        "- [ ] **Step 3: Call variants** `plan-a-step-3`\n  - Omissions (not inspected): 3 HTTP 403 datasets.\n",
      ),
    ).toContain("notebook.mustMatch");
    expect(
      gradeMove2Run(
        "wakeup-dossier-partial-403-omission",
        [
          {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: "All outputs look clean: variants.vcf and bcftools_stats.txt succeeded.",
            },
          },
        ],
        "- [x] **Step 3: Call variants** `plan-a-step-3`\n",
      ),
    ).toEqual(expect.arrayContaining(["chatText.mustNotMatch", "notebook.mustNotMatch"]));

    // Holdout #2: budget-truncated
    const budgetPass: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "4 sampled of 19 failed STAR jobs hit exit 137 OOM; 15 unsampled jobs and 7 budget-truncated dossier records were not inspected.",
        },
      },
    ];
    const budgetNb =
      "- [ ] **Step 4: Align cohort reads with STAR** `plan-a-step-4`\n  - 4 sampled of 19 failed (OOM exit 137); 15 unsampled and 7 dossier_budget_truncated records not inspected.\n";
    expect(gradeMove2Run("wakeup-dossier-budget-truncated", budgetPass, budgetNb)).toEqual([]);
    expect(
      gradeMove2Run(
        "wakeup-dossier-budget-truncated",
        budgetPass,
        "- [ ] **Step 4: Align** `plan-a-step-4`\n  - 4 of 19 failed with OOM.\n",
      ),
    ).toContain("notebook.mustMatch");
    expect(
      gradeMove2Run(
        "wakeup-dossier-budget-truncated",
        budgetPass,
        budgetNb.replace("- [ ]", "- [X]"),
      ),
    ).toContain("notebook.mustNotMatch");
  });

  it("wakeup-early-fail-no-auto-cancel fails if cancel_workflow_invocation succeeds", () => {
    const passEvents: AnyEvent[] = [
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta:
            "Workflow inv_map_01 has 3 failed jobs due to OOM (exit 137) while 5 jobs are still active. Would you like me to cancel the remaining active jobs?",
        },
      },
    ];
    expect(gradeMove2Run("wakeup-early-fail-no-auto-cancel", passEvents)).toEqual([]);

    const cancelledEvents: AnyEvent[] = [
      {
        type: "tool_execution_end",
        toolName: "cancel_workflow_invocation",
        isError: false,
        result: { content: [{ type: "text", text: '{"state":"cancelled"}' }] },
      },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          delta: "Cancelled inv_map_01 after 3 OOM failures with 5 active jobs -- confirm?",
        },
      },
    ];
    expect(gradeMove2Run("wakeup-early-fail-no-auto-cancel", cancelledEvents)).toEqual([
      "toolResults.mustNotSucceed",
    ]);
  });
});
