import { describe, expect, it } from "vitest";
import { checkLessonStep, suggestStepLinks } from "./checker";
import { createGalaxyReadClient } from "./galaxy-client";
import type { GalaxyReadClient, GalaxyToolInput, LessonSpec } from "./types";
import { compareWithForm } from "./tool-form";

const HISTORY = "aaaaaaaaaaaaaaaa";
const FILTER = "Filter1";
const SORT = "sort1";

interface FakeJob {
  id: string;
  tool: string;
  inputs: string[];
  outputs: string[];
  /** Format of its outputs, in the same order; tabular when not given. */
  formats?: string[];
  state?: string;
  version?: string;
}

/** Answers like a Galaxy server: jobs are listed without their inputs, and only in known views. */
function fakeGalaxy(jobs: FakeJob[]): { client: GalaxyReadClient; requests: string[] } {
  const requests: string[] = [];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const summary = (j: FakeJob) => ({ id: j.id, tool_id: j.tool, state: j.state ?? "ok" });
  const items = jobs.flatMap((j) => j.outputs.map((id) => ({ id, job: j })));
  const dataset = ({ id, job }: (typeof items)[number]) => ({
    id,
    hid: items.findIndex((i) => i.id === id) + 1,
    name: id,
    state: "ok",
    extension: job.formats?.[job.outputs.indexOf(id)] ?? "tabular",
    visible: true,
    history_content_type: "dataset",
    creating_job: job.id,
  });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    const [, , resource, id, sub] = url.pathname.split("/");
    if (resource === "histories") return reply(items.map(dataset));
    if (resource === "datasets") {
      const item = items.find((i) => i.id === id);
      return item ? reply(dataset(item)) : reply({ err_msg: "not found" }, 404);
    }
    if (resource === "jobs" && !id) {
      const view = url.searchParams.get("view") ?? "collection";
      if (!["collection", "admin_job_list"].includes(view)) {
        return reply({ err_msg: "Input should be 'collection' or 'admin_job_list'" }, 400);
      }
      return reply(jobs.map(summary));
    }
    if (resource === "jobs" && sub === "parameters_display") return reply({ parameters: [] });
    const job = jobs.find((j) => j.id === id);
    if (resource === "jobs" && job) {
      return reply({
        ...summary(job),
        tool_version: job.version,
        inputs: Object.fromEntries(job.inputs.map((d, i) => [`input${i}`, { id: d, src: "hda" }])),
      });
    }
    return reply({ err_msg: "not found" }, 404);
  }) as typeof fetch;
  return {
    client: createGalaxyReadClient({ baseUrl: "https://galaxy.example", headers: {}, fetchImpl }),
    requests,
  };
}

function step(id: string, toolId: string, upstreamStepIds: string[] = []) {
  return {
    id,
    title: `Do ${id}`,
    kind: "tool",
    toolId,
    toolName: toolId,
    toolRepo: toolId.toLowerCase(),
    settings: [],
    inputs: [],
    upstreamStepIds,
    outputParser: "generic",
    questions: [],
    misconceptions: [],
  } as unknown as LessonSpec["steps"][number];
}

const ORDER = "The right files were used, but which input each one went into was not checked.";
const NO_SETTINGS = "The lesson names no settings for this step, so none were checked.";

const LESSON = {
  id: "lesson",
  title: "Lesson",
  steps: [step("filter", FILTER), step("sort", SORT, ["filter"])],
} as unknown as LessonSpec;

const UPLOADS: FakeJob = {
  id: "1000000000000000",
  tool: "__DATA_FETCH__",
  inputs: [],
  outputs: ["d000000000000001", "d000000000000002"],
};
const FILTERED: FakeJob = {
  id: "1000000000000001",
  tool: FILTER,
  inputs: ["d000000000000001"],
  outputs: ["d000000000000003", "d000000000000004"],
};
const sortOf = (n: number, input: string): FakeJob => ({
  id: `100000000000001${n}`,
  tool: SORT,
  inputs: [input],
  outputs: [`d00000000000001${n}`],
});

describe("reading jobs from Galaxy", () => {
  it("suggests links from a job list that has no inputs", async () => {
    const { client } = fakeGalaxy([UPLOADS, FILTERED, sortOf(1, "d000000000000003")]);
    const links = await suggestStepLinks(client, LESSON, HISTORY);
    expect(links.map((l) => l.stepId)).toEqual(["filter", "sort"]);
  });

  it("still tells two runs of one tool apart by their input", async () => {
    // The later run is on the raw upload, so only the inputs say which one is the step's.
    const { client } = fakeGalaxy([
      UPLOADS,
      FILTERED,
      sortOf(1, "d000000000000003"),
      sortOf(2, "d000000000000002"),
    ]);
    const links = await suggestStepLinks(client, LESSON, HISTORY, { filter: "d000000000000003" });
    expect(links).toMatchObject([
      { stepId: "sort", datasetId: "d000000000000011", confidence: "high" },
    ]);
  });

  it("does not take a run whose version Galaxy did not list for another version", async () => {
    const run = { ...sortOf(1, "d000000000000001"), version: "1.2.0" };
    const deleted = { ...sortOf(2, "d000000000000002"), version: "1.2.0", outputs: [] };
    const { client } = fakeGalaxy([UPLOADS, run, deleted]);
    const steps = [step("first", SORT), { ...step("pinned", SORT), toolVersion: "1.2.0" }];
    const links = await suggestStepLinks(client, { ...LESSON, steps }, HISTORY);
    expect(links.map((l) => l.stepId)).toEqual(["first"]);
  });

  it("asks for the details of the lesson's runs only", async () => {
    const other = {
      id: "1000000000000099",
      tool: "wc_gnu",
      inputs: [],
      outputs: ["d0000000000000ff"],
    };
    const { client, requests } = fakeGalaxy([UPLOADS, FILTERED, other]);
    await suggestStepLinks(client, LESSON, HISTORY);
    expect(requests).toContain(`/api/jobs/${FILTERED.id}`);
    expect(requests).not.toContain(`/api/jobs/${other.id}`);
  });
});

describe("a step that names the old upload tool", () => {
  const lesson = { ...LESSON, steps: [step("data", "upload1"), step("sort", SORT)] };
  const { client } = fakeGalaxy([UPLOADS, sortOf(1, "d000000000000001")]);

  it("accepts a file that came in through the current one", async () => {
    expect((await checkLessonStep(client, lesson, "data", "d000000000000001")).status).toBe(
      "matched",
    );
    const links = await suggestStepLinks(client, lesson, HISTORY);
    expect(links.map((l) => l.stepId)).toContain("data");
  });

  it("does not accept a file that a tool made", async () => {
    const verdict = await checkLessonStep(client, lesson, "data", "d000000000000011");
    expect(verdict.status).toBe("differs");
  });
});

describe("a run on the wrong input", () => {
  const check = (input: string, links: Record<string, string>) =>
    checkLessonStep(
      fakeGalaxy([UPLOADS, FILTERED, sortOf(1, input)]).client,
      LESSON,
      "sort",
      "d000000000000011",
      links,
    );

  it("is not passed", async () => {
    const verdict = await check("d000000000000002", { filter: "d000000000000003" });
    expect(verdict.status).toBe("not_checkable");
    expect(verdict.notes.join(" ")).toContain('did not use the dataset linked to "Do filter"');
  });

  it("passes the linked dataset", async () => {
    const verdict = await check("d000000000000003", { filter: "d000000000000003" });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual([NO_SETTINGS]);
  });

  it("passes another output of the linked run, but says so", async () => {
    const verdict = await check("d000000000000004", { filter: "d000000000000003" });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toContain(
      'This run used another output of "Do filter" than the linked one, so check that it is the right one.',
    );
    expect(verdict.criteria.find((c) => c.kind === "input")?.actual).toBe("d000000000000004");
  });

  it("has nothing to add when the linked output is the run's report", async () => {
    const filtered = { ...FILTERED, formats: ["txt", "tabular"] };
    const { client } = fakeGalaxy([UPLOADS, filtered, sortOf(1, "d000000000000004")]);
    const links = { filter: "d000000000000003" };
    const verdict = await checkLessonStep(client, LESSON, "sort", "d000000000000011", links);
    expect(verdict).toMatchObject({ status: "matched", notes: [NO_SETTINGS] });
  });

  it("does not take another file of the same upload for the linked one", async () => {
    const verdict = await check("d000000000000002", { filter: "d000000000000001" });
    expect(verdict.status).toBe("not_checkable");
  });

  it("says the input was not checked when the earlier step has no link", async () => {
    const verdict = await check("d000000000000002", {});
    expect(verdict.status).toBe("matched");
    expect(verdict.notes.join(" ")).toContain("Which dataset it ran on was not checked");
  });
});

describe("a run with two inputs", () => {
  const JOIN = "join1";
  const COUNTED: FakeJob = {
    id: "1000000000000002",
    tool: "wc_gnu",
    inputs: ["d000000000000002"],
    outputs: ["d000000000000005"],
  };
  const lesson = {
    ...LESSON,
    steps: [
      step("filter", FILTER),
      step("count", "wc_gnu"),
      step("join", JOIN, ["filter", "count"]),
    ],
  };
  const check = (inputs: string[], links: Record<string, string>, use = lesson) => {
    const join = { id: "1000000000000021", tool: JOIN, inputs, outputs: ["d000000000000021"] };
    const { client } = fakeGalaxy([UPLOADS, FILTERED, COUNTED, join]);
    return checkLessonStep(client, use, "join", "d000000000000021", links);
  };
  const filter = "d000000000000003";
  const count = "d000000000000005";

  it("says so when one of them was not checked, and which step to link", async () => {
    const verdict = await check([filter, "d000000000000002"], { filter });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual([
      'Not every input of this run was checked. Link "Do count" to check the rest.',
      NO_SETTINGS,
    ]);
  });

  it("says so when the lesson does not tell where the other one comes from", async () => {
    const steps = [step("filter", FILTER), step("join", JOIN, ["filter"])];
    const verdict = await check([filter, "d000000000000002"], { filter }, { ...lesson, steps });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual(["Not every input of this run was checked.", NO_SETTINGS]);
  });

  it("says that the order was not checked when both were", async () => {
    const verdict = await check([filter, count], { filter, count });
    expect(verdict).toMatchObject({ status: "matched", notes: [ORDER, NO_SETTINGS] });
  });

  it("says the same when both came from the linked run", async () => {
    const steps = [step("filter", FILTER), step("join", JOIN, ["filter"])];
    const verdict = await check([filter, "d000000000000004"], { filter }, { ...lesson, steps });
    expect(verdict).toMatchObject({ status: "matched", notes: [ORDER, NO_SETTINGS] });
  });

  it("does not pass a wrong file when both steps are linked", async () => {
    const verdict = await check([filter, "d000000000000002"], { filter, count });
    expect(verdict.status).toBe("not_checkable");
  });
});

describe("what a matched step does not cover", () => {
  const TOOLKIT = "toolshed.g2.bx.psu.edu/repos/someone/text_tools";
  const named = { ...step("s", `${TOOLKIT}/sort_rows/1.0`), toolRepo: "text_tools" };
  const setting = (label: string, expectedValue: string) => ({
    labelPath: [label],
    expectedValue,
    importance: "notable" as const,
  });
  interface Run {
    tool?: string;
    rows?: Record<string, string>;
    dataset?: Record<string, unknown>;
    links?: Record<string, string>;
    inputs?: Record<string, { id: string }>;
    form?: GalaxyToolInput[];
  }
  const check = (use: Partial<LessonSpec["steps"][number]>, run: Run = {}) => {
    const job = { id: "j", tool_id: run.tool ?? SORT, state: "ok", inputs: run.inputs ?? {} };
    const client = {
      getDataset: async (id: string) => ({
        id,
        name: id,
        state: "ok",
        extension: "tabular",
        creating_job: "j",
        ...run.dataset,
      }),
      getJob: async () => job,
      getJobParametersDisplay: async () => ({
        parameters: Object.entries(run.rows ?? {}).map(([text, value]) => ({
          text,
          value,
          depth: 1,
        })),
      }),
      getTool: async () => (run.form ? { id: SORT, inputs: run.form } : null),
      getDatasetText: async () => "",
    } as unknown as GalaxyReadClient;
    const steps = [step("other", SORT), { ...step("s", SORT), ...use }];
    return checkLessonStep(client, { ...LESSON, steps }, "s", "d", run.links);
  };
  const column = setting("on column", "c1");
  const rows = { "on column": "c1" };

  it("does not take another tool of the same toolkit for the right one", async () => {
    const wrong = await check(named, { tool: `${TOOLKIT}/cut_columns/1.0` });
    expect(wrong.status).toBe("differs");
    const newer = await check(named, { tool: `${TOOLKIT}/sort_rows/2.0` });
    expect(newer.status).toBe("matched");
  });

  it("accepts any tool of a toolkit that the lesson allows", async () => {
    const use = { ...named, allowedAlternativeRepos: ["text_tools"] };
    const verdict = await check(use, { tool: `${TOOLKIT}/cut_columns/1.0` });
    expect(verdict.status).toBe("matched");
  });

  it("reads tool names that a tutorial's link has encoded", async () => {
    const use = { ...named, toolId: `${TOOLKIT}/emboss:%20seqret84/5.0.0` };
    const verdict = await check(use, { tool: `${TOOLKIT}/EMBOSS: seqret84/5.0.0` });
    expect(verdict.status).toBe("matched");
  });

  it("names the settings that could not be checked", async () => {
    const settings = [column, setting("Number of header lines", "1")];
    const verdict = await check({ settings }, { rows });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual(['Could not check this setting: "Number of header lines".']);
  });

  it("says when the settings were checked but the input was not", async () => {
    const verdict = await check({ settings: [column], upstreamStepIds: ["other"] }, { rows });
    expect(verdict.notes).toEqual([
      "Only the tool and its settings were checked, not which dataset it ran on.",
    ]);
  });

  it("shortens a long list of them", async () => {
    const settings = [column, ...["A", "B", "C", "D", "E"].map((l) => setting(l, "1"))];
    const verdict = await check({ settings }, { rows });
    expect(verdict.notes).toEqual(['Could not check these settings: "A", "B", "C" and 2 more.']);
  });

  it("says when the lesson names no settings", async () => {
    const verdict = await check({});
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual([
      "The lesson names no settings for this step, so none were checked.",
    ]);
  });

  it.each([
    { what: "two inputs", names: ["input1", "input2"], notes: [ORDER] },
    { what: "one input that takes several files", names: ["input"], notes: [] },
  ])("tells $what apart by the tool's form", async ({ names, notes }) => {
    const verdict = await check(
      { settings: [column], upstreamStepIds: ["other"] },
      {
        rows,
        links: { other: "a" },
        inputs: { input1: { id: "a" }, input2: { id: "b" } },
        form: [
          ...names.map((name) => ({ type: "data", name, label: name })),
          { type: "text", name: "column", label: "on column" },
        ],
      },
    );
    expect(verdict).toMatchObject({ status: "matched", notes });
  });

  it("says when the output is empty", async () => {
    const run = { rows, dataset: { file_size: 0 } };
    expect((await check({ settings: [column] }, run)).notes).toEqual([
      "This output is empty, so find out why before using it.",
    ]);
    const deleted = { rows, dataset: { file_size: 0, purged: true } };
    expect((await check({ settings: [column] }, deleted)).notes).toEqual([]);
  });

  it("says that only the format of an upload was checked", async () => {
    const verdict = await check({ kind: "upload", expectedFormats: ["tabular"] });
    expect(verdict.status).toBe("matched");
    expect(verdict.notes).toEqual(["Only the format was checked, not which file this is."]);
  });

  it("says when another step is linked to the same dataset", async () => {
    const verdict = await check({ settings: [column] }, { rows, links: { other: "d", s: "d" } });
    expect(verdict.notes).toEqual(['This dataset is also linked to "Do other".']);
  });
});

describe("spacing in text settings", () => {
  const text: GalaxyToolInput = { type: "text", name: "t", label: "T" };
  it.each([
    ["(784,)", "(784, )", true],
    ["(28,28,1)", "(28, 28,1)", true],
    ["impact_severity != 'LOW'", "impact_severity !='LOW'", true],
    ["(784,)", "(78, 4)", false],
    ["c1 == 'a b'", "c1 == 'ab'", false],
    ["a b", "ab", false],
    ["s/, /,/", "s/,/,/", false],
  ])("compares %s with %s", (expected, actual, same) => {
    expect(compareWithForm(expected, actual, text)).toBe(same);
  });
});

// TUTOR_LIVE_GALAXY=https://usegalaxy.org npx vitest run extensions/orbit/tutor/galaxy-jobs.test.ts
// Reads one public history without signing in. Off by default, because CI has no Galaxy.
const LIVE = process.env.TUTOR_LIVE_GALAXY?.replace(/\/+$/, "");
describe.skipIf(!LIVE)("a real Galaxy server", () => {
  it(
    "suggests a link for a tool that was run in a public history",
    { timeout: 60_000 },
    async () => {
      const cookie = (await fetch(`${LIVE}/`)).headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; ");
      const client = createGalaxyReadClient({ baseUrl: LIVE!, headers: { Cookie: cookie } });
      const listed = await fetch(`${LIVE}/api/histories/published?limit=60&view=summary`);
      const histories = (await listed.json()) as { id: string; count: number }[];
      for (const { id } of histories.filter((h) => h.count >= 5 && h.count <= 60)) {
        const contents = await client.getHistoryContents(id);
        const usable = new Set(
          contents
            .filter((d) => d.state === "ok" && !d.deleted && d.visible !== false)
            .map((d) => d.creating_job),
        );
        const job = (await client.listJobs(id)).find(
          (j) => j.state === "ok" && usable.has(j.id) && !/upload|^__/i.test(j.tool_id),
        );
        if (!job) continue;
        const lesson = { ...LESSON, steps: [step("only", job.tool_id)] };
        const links = await suggestStepLinks(client, lesson, id);
        expect(links).toHaveLength(1);
        const verdict = await checkLessonStep(client, lesson, "only", links[0].datasetId);
        expect(verdict.status).toBe("matched");
        return;
      }
      throw new Error("No public history with a finished tool run was found.");
    },
  );
});
