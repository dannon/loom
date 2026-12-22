import { describe, expect, it } from "vitest";

import { checkLessonStep } from "./checker";
import type {
  GalaxyDisplayParameter,
  GalaxyReadClient,
  GalaxyToolInput,
  LessonSpec,
  StepVerdict,
} from "./types";

type Setting = [labelPath: string[], expectedValue: string];

/** Check one linked dataset whose job showed these rows, against a step with these settings. */
function check(
  settings: Setting[],
  parameters: GalaxyDisplayParameter[],
  inputs?: GalaxyToolInput[],
): Promise<StepVerdict> {
  const lesson = {
    schemaVersion: 1,
    id: "l",
    title: "L",
    reviewed: false,
    steps: [
      {
        id: "s",
        index: 1,
        section: "",
        title: "S",
        kind: "tool",
        toolId: "tool1",
        toolRepo: "tool1",
        inputs: [],
        settings: settings.map(([labelPath, expectedValue]) => ({
          labelPath,
          expectedValue,
          importance: "notable",
        })),
        upstreamStepIds: [],
        outputParser: "generic",
        questions: [],
      },
    ],
  } as unknown as LessonSpec;
  const client = {
    getDataset: async () => ({ id: "d", name: "out", hid: 2, state: "ok", creating_job: "j" }),
    getJob: async () => ({ id: "j", tool_id: "tool1", state: "ok" }),
    getJobParametersDisplay: async () => ({ parameters }),
    getDatasetText: async () => "",
    getTool: async () => (inputs ? { id: "tool1", version: "1", name: "T", inputs } : null),
  } as unknown as GalaxyReadClient;
  return checkLessonStep(client, lesson, "s", "d");
}

const replaceForm: GalaxyToolInput[] = [
  {
    type: "repeat",
    name: "replacements",
    title: "Replacement",
    inputs: [
      { type: "data_column", name: "column", label: "in column" },
      { type: "text", name: "find", label: "Find pattern" },
      { type: "text", name: "replace", label: "Replace with" },
    ],
  },
];
// Galaxy shows nothing for the repeat itself; its children are just one level deeper.
const replaceRows = (...blocks: [string, string, string][]): GalaxyDisplayParameter[] =>
  blocks.flatMap(([column, find, replace]) => [
    { text: "in column", depth: 2, value: column },
    { text: "Find pattern", depth: 2, value: find },
    { text: "Replace with", depth: 2, value: replace },
  ]);
const block = (path: string[], [column, find, replace]: [string, string, string]): Setting[] => [
  [[...path, "in column"], `Column: ${column}`],
  [[...path, "Find pattern"], find],
  [[...path, "Replace with"], replace],
];

const late: [string, string, string] = ["5", "True", "Late"];
const early: [string, string, string] = ["5", "False", "Early"];
const female: [string, string, string] = ["2", "F", "Female"];

describe("settings in repeat blocks", () => {
  const styles: Record<string, string[][]> = {
    "a heading around numbered blocks": [1, 2, 3].map((n) => ["Replacement", `${n}: Replacement`]),
    "numbers with a dot": [1, 2, 3].map((n) => [`${n}. Replacement`]),
    "a plain first block, then Insert": [
      ["Replacement"],
      ["Insert Replacement"],
      ["Insert Replacement"],
    ],
    "the same number copied onto every block": [1, 2, 3].map(() => ["1: Replacement"]),
  };

  for (const [style, paths] of Object.entries(styles)) {
    it(`pairs each block with its own rows: ${style}`, async () => {
      const settings = [late, early, female].flatMap((b, i) => block(paths[i], b));
      const right = await check(settings, replaceRows(late, early, female), replaceForm);
      expect(right.status).toBe("matched");
      expect(right.criteria.every((c) => c.status === "matched")).toBe(true);

      // "Late" is also in another block, which used to hide this mistake.
      const wrong = await check(
        settings,
        replaceRows(late, ["5", "False", "Late"], female),
        replaceForm,
      );
      expect(wrong.status).toBe("differs");
      expect(wrong.criteria.filter((c) => c.status === "differs")).toMatchObject([
        { expected: "Early", actual: "Late" },
      ]);
    });
  }

  it("neither passes nor fails the same blocks in another order", async () => {
    const settings = [
      ...block(["Replacement", "1: Replacement"], late),
      ...block(["Replacement", "2: Replacement"], female),
    ];
    const verdict = await check(settings, replaceRows(female, late), replaceForm);
    expect(verdict.status).toBe("not_checkable");
    expect(verdict.criteria.some((c) => c.status === "differs")).toBe(false);
  });

  it("does the same when the tutorial gives the setting for one block only", async () => {
    const setting: Setting = [["Replacement", "3: Replacement", "Replace with"], "Female"];
    const moved = await check([setting], replaceRows(late, female, early), replaceForm);
    expect(moved.status).toBe("not_checkable");
    const absent = await check([setting], replaceRows(late, early, ["2", "F", "x"]), replaceForm);
    expect(absent.status).toBe("differs");
  });

  it("goes by order when a repeat inside a repeat hides where a block starts", async () => {
    const form: GalaxyToolInput[] = [
      {
        type: "repeat",
        name: "conditions",
        title: "Condition",
        inputs: [
          {
            type: "repeat",
            name: "filters",
            title: "Filter",
            inputs: [{ type: "text", name: "flag", label: "Alignment flag" }],
          },
        ],
      },
    ];
    const rows = ["0", "16"].map((value) => ({ text: "Alignment flag", depth: 3, value }));
    const setting = (n: number, value: string): Setting => [
      ["Condition", `${n}: Condition`, "Filter", "1: Filter", "Alignment flag"],
      value,
    ];
    expect((await check([setting(1, "0"), setting(2, "16")], rows, form)).status).toBe("matched");
    expect((await check([setting(1, "0"), setting(2, "4")], rows, form)).status).toBe("differs");
  });
});

describe("dataset inputs among the settings", () => {
  const rows: GalaxyDisplayParameter[] = [
    { text: "Input file", depth: 1, value: [{ id: "x", src: "hda", hid: 1, name: "115473.zip" }] },
    { text: "Mode", depth: 1, value: "x" },
  ];
  const form: GalaxyToolInput[] = [
    { type: "data", name: "input", label: "Input file" },
    { type: "select", name: "mode", label: "Mode", options: [["Fast", "f", true]] },
  ];
  const dataset: Setting = [["Input file"], "115473.zip"];

  it("judges a step by its tool when a dataset is all it lists", async () => {
    const verdict = await check([dataset], rows, form);
    expect(verdict.status).toBe("matched");
    expect(verdict.criteria.find((c) => c.kind === "setting")?.status).toBe("not_checkable");
  });

  it("stays uncheckable when a real setting could not be read, or without the form", async () => {
    expect((await check([dataset, [["Old label"], "1"]], rows, form)).status).toBe("not_checkable");
    expect((await check([[["Input file"], "Trimmed reads"]], rows)).status).toBe("not_checkable");
  });
});

describe("labels that lost markup in the lesson", () => {
  it("finds a label that ends in a quoted word or contains backticks", async () => {
    const verdict = await check(
      [
        [["Database to use - default is 'resfinder"], "vfdb"],
        [["Name of the column in anndata.var that contains gene name"], "_index"],
      ],
      [
        { text: "Database to use - default is 'resfinder'", depth: 1, value: "vfdb" },
        {
          text: "Name of the column in `anndata.var` that contains gene name",
          depth: 1,
          value: "_index",
        },
      ],
    );
    expect(verdict.criteria.filter((c) => c.kind === "setting").map((c) => c.status)).toEqual([
      "matched",
      "matched",
    ]);
  });
});
