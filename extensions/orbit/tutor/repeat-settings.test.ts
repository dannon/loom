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
  stepInputs: [labelPath: string[], description: string][] = [],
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
        inputs: stepInputs.map(([labelPath, description]) => ({
          labelPath,
          description,
          isCollection: false,
        })),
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

describe("settings whose label fits several rows", () => {
  const yesNo = (name: string, label: string): GalaxyToolInput => ({
    type: "select",
    name,
    label,
    options: [
      ["Yes", "yes", true],
      ["No", "no", false],
    ],
  });
  const row = (text: string, depth: number, value: string | null): GalaxyDisplayParameter =>
    ({ text, depth, value }) as GalaxyDisplayParameter;
  const settingOf = (verdict: StepVerdict, label: string) =>
    verdict.criteria.filter((c) => c.kind === "setting" && c.label === label);

  describe("sections, one of them under a heading the form does not have", () => {
    const section = (name: string, title: string): GalaxyToolInput => ({
      type: "section",
      name,
      title,
      inputs: [
        {
          type: "conditional",
          name: "use",
          test_param: yesNo("def", "Use Defaults?"),
          cases: [{ value: "yes", inputs: [] }],
        },
      ],
    });
    const form = [
      section("clust", "Clustering"),
      section("outlier", "Outliers"),
      section("tsne", "tSNE, FR and UMAP"),
    ];
    const rows = (...values: string[]) =>
      ["clust", "outlier", "tsne"].flatMap((name, i) => [
        row(name, 1, null),
        row("Use Defaults?", 2, values[i]),
      ]);
    const settings: Setting[] = [
      [["Clustering", "Use Defaults?"], "Yes"],
      [["Outliers", "Use Defaults?"], "Yes"],
      [["tSNE and FR", "Use Defaults?"], "Yes"],
    ];

    it("gives it the row the other settings leave over", async () => {
      expect((await check(settings, rows("yes", "yes", "yes"), form)).status).toBe("matched");
      const wrong = await check(settings, rows("yes", "yes", "no"), form);
      expect(wrong.status).toBe("differs");
      expect(settingOf(wrong, "tSNE and FR > Use Defaults?")[0].status).toBe("differs");
    });

    it("does not guess when two rows are left over", async () => {
      const verdict = await check(settings.slice(1), rows("yes", "yes", "no"), form);
      expect(settingOf(verdict, "tSNE and FR > Use Defaults?")[0].status).toBe("not_checkable");
      expect(verdict.status).toBe("matched");
    });

    it("without the form, does not pass a job that has the value too few times", async () => {
      // The matching seed used to be enough for the whole step to pass.
      const withSeed: Setting[] = [...settings, [["Seed"], "42"]];
      const seed = row("Seed", 1, "42");
      const wrong = await check(withSeed, [...rows("yes", "yes", "no"), seed]);
      expect(wrong.status).toBe("not_checkable");
      expect(wrong.criteria.some((c) => c.status === "differs")).toBe(false);
      const right = await check(withSeed, [...rows("yes", "yes", "yes"), seed]);
      expect(right.status).toBe("matched");
    });
  });

  it("tells conditionals apart by the setting nested under each", async () => {
    const auto = (name: string, label: string): GalaxyToolInput => ({
      type: "conditional",
      name,
      test_param: yesNo("auto", "Auto-assign"),
      cases: [
        { value: "yes", inputs: [] },
        { value: "no", inputs: [{ type: "text", name, label }] },
      ],
    });
    const form = [
      auto("id", "Read group identifier (ID)"),
      auto("sm", "Read group sample name (SM)"),
      auto("lb", "Library name (LB)"),
    ];
    const settings: Setting[] = [
      [["Auto-assign"], "No"],
      [["Auto-assign", "Read group identifier (ID)"], "000"],
      [["Auto-assign"], "No"],
      [["Auto-assign", "Read group sample name (SM)"], "father"],
    ];
    const identifier = [row("Auto-assign", 1, "no"), row("Read group identifier (ID)", 2, "000")];
    const right = await check(
      settings,
      [
        ...identifier,
        row("Auto-assign", 1, "no"),
        row("Read group sample name (SM)", 2, "father"),
        row("Auto-assign", 1, "yes"),
      ],
      form,
    );
    expect(right.status).toBe("matched");
    expect(right.criteria.every((c) => c.status === "matched")).toBe(true);

    // The sample name has no row at all when it is assigned automatically.
    const wrong = await check(
      settings,
      [...identifier, row("Auto-assign", 1, "yes"), row("Auto-assign", 1, "yes")],
      form,
    );
    expect(wrong.status).toBe("differs");
    expect(settingOf(wrong, "Auto-assign").map((c) => c.status)).toEqual(["matched", "differs"]);
  });

  it("sends lists under one wrong heading to the inputs that offer their values", async () => {
    const outputs = (name: string, ...labels: string[]): GalaxyToolInput => ({
      type: "select",
      name,
      label: "Select outputs",
      options: labels.map((label) => [label, label.toLowerCase(), false]),
    });
    const form: GalaxyToolInput[] = [
      outputs("out", "Summarization log", "Protein abundance", "QC plot"),
      {
        type: "conditional",
        name: "groups",
        test_param: yesNo("compare", "Compare Groups"),
        cases: [{ value: "yes", inputs: [outputs("cmp", "Group Comparison", "Volcano Plot")] }],
      },
    ];
    const settings: Setting[] = [
      [["Compare Groups"], "Yes"],
      [["Compare Groups", "Select outputs"], "Group Comparison, Volcano Plot"],
      [["Compare Groups", "Select outputs"], "Summarization log, Protein abundance"],
    ];
    const rows = (first: string) => [
      row("Select outputs", 1, first),
      row("Compare Groups", 1, "yes"),
      row("Select outputs", 2, "Group Comparison\nVolcano Plot"),
    ];
    const right = await check(settings, rows("Summarization log\nProtein abundance"), form);
    expect(right.status).toBe("matched");
    expect((await check(settings, rows("QC plot"), form)).status).toBe("differs");

    // One list on its own may only be outdated, so it stays with its heading.
    const single = await check([settings[0], settings[2]], rows("QC plot"), form);
    expect(single.status).not.toBe("differs");
  });
});

describe("settings the tutorial marks with a dataset icon", () => {
  const form: GalaxyToolInput[] = [
    { type: "data", name: "infile", label: "Molecular input file" },
    { type: "float", name: "threshold", label: "threshold" },
    {
      type: "conditional",
      name: "source",
      test_param: {
        type: "select",
        name: "kind",
        label: "Subject database/sequences",
        options: [
          ["Locally installed", "db", true],
          ["From your history", "file", false],
        ],
      },
      cases: [
        { value: "db", inputs: [{ type: "text", name: "ref", label: "Reference" }] },
        { value: "file", inputs: [{ type: "data", name: "ref", label: "Reference" }] },
      ],
    },
  ];
  const rows = (threshold: string): GalaxyDisplayParameter[] => [
    {
      text: "Molecular input file",
      depth: 1,
      value: [{ id: "x", src: "hda", hid: 1, name: "ligands.smi" }],
    },
    { text: "threshold", depth: 1, value: threshold },
    { text: "Subject database/sequences", depth: 1, value: "db" },
    { text: "Reference", depth: 2, value: "hg38" },
  ];
  const marked: [string[], string][] = [
    [["Molecular input file"], "`Query compounds`"],
    [["threshold"], "`0.8`"],
  ];

  it("grades the value when the form says the field is not a dataset", async () => {
    const right = await check([], rows("0.8"), form, marked);
    expect(right.status).toBe("matched");
    // The dataset's name is still not compared with anything.
    expect(right.criteria.filter((c) => c.kind === "setting")).toMatchObject([
      { label: "threshold", status: "matched" },
    ]);
    const wrong = await check([], rows("0.5"), form, marked);
    expect(wrong.status).toBe("differs");
    expect(wrong.criteria.filter((c) => c.status === "differs")).toMatchObject([
      { label: "threshold", expected: "0.8", actual: "0.5" },
    ]);
  });

  it("does not fail a dataset field the tutorial describes without an icon", async () => {
    const origin: Setting[] = [[["Molecular input file"], "the output of Compute descriptors"]];
    for (const inputs of [form, undefined]) {
      const verdict = await check(origin, rows("0.8"), inputs);
      expect(verdict.criteria.filter((c) => c.kind === "setting")).toMatchObject([
        { label: "Molecular input file", status: "not_checkable" },
      ]);
      expect(verdict.status).not.toBe("differs");
    }
  });

  it("leaves it alone without the form", async () => {
    const verdict = await check([], rows("0.5"), undefined, marked);
    expect(verdict.status).toBe("matched");
    expect(verdict.criteria.filter((c) => c.kind === "setting")).toEqual([]);
  });

  it("does not grade a label the form also uses for a dataset, or a described input", async () => {
    const verdict = await check([], rows("0.5"), form, [
      [["Subject database/sequences", "Reference"], "`my genome`"],
      [["threshold"], "output of **Compute** {% icon tool %}"],
    ]);
    expect(verdict.status).toBe("matched");
    expect(verdict.criteria.filter((c) => c.kind === "setting")).toEqual([]);
  });
});

describe("a label the tutorial shortened", () => {
  const field = (label: string, type = "text"): GalaxyToolInput => ({ type, name: label, label });
  const row = (text: string, value: string) => ({ text, depth: 1, value });
  const size = "Expected genome size (for example, 5m or 2.6g)";
  const coverage = "Minimum read coverage";
  const shortened: Setting = [["Expected genome size"], "4m"];
  const settingsOf = (verdict: StepVerdict) => verdict.criteria.filter((c) => c.kind === "setting");

  it("is read as the one field that holds it, and reported as the tutorial wrote it", async () => {
    const verdict = await check([shortened], [row(size, "4m")], [field(size), field(coverage)]);
    expect(verdict.status).toBe("matched");
    expect(settingsOf(verdict)).toMatchObject([
      { label: "Expected genome size", status: "matched", actual: "4m" },
    ]);
  });

  it("allows for punctuation that differs", async () => {
    const label = "Trim! low-quality ends";
    const verdict = await check(
      [[["Trim low-quality, ends"], "15"]],
      [row(label, "15")],
      [field(label)],
    );
    expect(verdict.status).toBe("matched");
  });

  it("neither fails nor passes a step whose value there is another one", async () => {
    const verdict = await check(
      [shortened, [[coverage], "10"]],
      [row(size, "9m"), row(coverage, "10")],
      [field(size), field(coverage)],
    );
    expect(verdict.status).toBe("not_checkable");
    expect(settingsOf(verdict)).toMatchObject([
      { label: "Expected genome size", status: "not_checkable", actual: "9m" },
      { status: "matched" },
    ]);
  });

  it.each<[string, Setting[], GalaxyToolInput[]]>([
    ["several fields hold it", [shortened], [field(size), field("Expected genome size range")]],
    [
      "another setting names that field",
      [shortened, [[size], "4m"]],
      [field(size), field(coverage)],
    ],
    ["it is only a word or two", [[["Genome size"], "4m"]], [field(size)]],
    ["the field takes a dataset", [shortened], [field(size, "data")]],
    // The learner chose the branch without it, so the longer label is a different field.
    [
      "the form has the label itself in another branch",
      [shortened],
      [
        field(size),
        {
          type: "conditional",
          name: "mode",
          test_param: field("Mode", "select"),
          cases: [{ value: "a", inputs: [field("Expected genome size")] }],
        },
      ],
    ],
  ])("is left alone when %s", async (_, settings, form) => {
    const verdict = await check(settings, [row(size, "4m")], form);
    const [first] = settingsOf(verdict);
    expect(first.status).toBe("not_checkable");
    expect(first.actual).toBeUndefined();
  });

  it("is not guessed at without the tool form", async () => {
    const verdict = await check([shortened], [row(size, "4m")]);
    expect(settingsOf(verdict)).toMatchObject([{ status: "not_checkable" }]);
  });
});
