import { describe, expect, it } from "vitest";

import { buildParameterPaths, matchSetting } from "./checker";
import { alignRowsToForm, compareWithForm } from "./tool-form";
import type { GalaxyToolInput, LessonSetting } from "./types";

const setting = (labelPath: string[], expectedValue: string): LessonSetting => ({
  labelPath,
  expectedValue,
  importance: "notable",
});

describe("alignRowsToForm", () => {
  const form: GalaxyToolInput[] = [
    {
      type: "conditional",
      name: "mode",
      test_param: { type: "select", name: "sel", label: "Mode", options: [["Basic", "b", true]] },
      cases: [{ value: "b", inputs: [{ type: "text", name: "p", label: "Pattern" }] }],
    },
    {
      type: "repeat",
      name: "checks",
      title: "Check",
      inputs: [
        { type: "text", name: "f", label: "Find Regex" },
        { type: "text", name: "r", label: "Replacement" },
      ],
    },
  ];
  // Galaxy emits no row for the repeat, so its children look like the conditional's.
  const rows = [
    { text: "Mode", depth: 1, value: "b" },
    { text: "Pattern", depth: 2, value: "x" },
    { text: "Find Regex", depth: 2, value: "a" },
    { text: "Replacement", depth: 2, value: "b" },
    { text: "Find Regex", depth: 2, value: "c" },
    { text: "Replacement", depth: 2, value: "d" },
  ];

  it("splits header-less repeat rows into instances after a conditional", () => {
    const matches = alignRowsToForm(rows, form);
    expect([...matches.values()].map((m) => m.parents.at(-1)?.instance)).toEqual([
      undefined,
      undefined,
      1,
      1,
      2,
      2,
    ]);
    expect(matches.get(1)?.parents[0].names).toContain("Mode");
  });

  it("leaves rows out when the form does not explain them", () => {
    const matches = alignRowsToForm(
      [{ text: "Removed option", depth: 1, value: "1" }, ...rows.slice(0, 2)],
      form,
    );
    expect([...matches.keys()]).toEqual([1, 2]);
  });

  it("follows the branch whose case value matches in upper and lower case", () => {
    const minLength = { type: "integer", name: "len", label: "Minimum length" };
    const matches = alignRowsToForm(
      [
        { text: "PolyG tail trimming", depth: 1, value: "-G" },
        { text: "Tail base", depth: 2, value: "G" },
      ],
      [
        {
          type: "conditional",
          name: "polyg",
          test_param: { type: "select", name: "sel", label: "PolyG tail trimming" },
          cases: [
            { value: "-g", inputs: [minLength] },
            { value: "-G", inputs: [{ type: "text", name: "base", label: "Tail base" }] },
          ],
        },
      ],
    );
    expect(matches.get(1)?.input.name).toBe("base");
  });

  it("uses repeat numbers and order to pick the right instance", () => {
    const flat = buildParameterPaths(rows, form);
    expect(matchSetting(setting(["2: Check", "Find Regex"], "c"), flat).status).toBe("matched");
    expect(matchSetting(setting(["2: Check", "Find Regex"], "a"), flat).status).toBe("differs");

    const unnumbered = setting(["Insert Check", "Find Regex"], "c");
    expect(matchSetting(unnumbered, flat).status).toBe("not_checkable");
    expect(matchSetting(unnumbered, flat, { occurrence: { index: 1, total: 2 } }).status).toBe(
      "matched",
    );
    expect(matchSetting(setting(["Insert Check", "Find Regex"], "z"), flat).status).toBe("differs");
  });

  it("tells same-named settings apart by section title", () => {
    const section = (name: string, title: string): GalaxyToolInput => ({
      type: "section",
      name,
      title,
      inputs: [{ type: "text", name: "adapter", label: "Adapter" }],
    });
    const flat = buildParameterPaths(
      [
        { text: "r1", depth: 1 },
        { text: "Adapter", depth: 2, value: "AAA" },
        { text: "r2", depth: 1 },
        { text: "Adapter", depth: 2, value: "CCC" },
      ],
      [section("r1", "Read 1 Options"), section("r2", "Read 2 Options")],
    );
    expect(matchSetting(setting(["Read 2 Options", "Adapter"], "CCC"), flat).status).toBe(
      "matched",
    );
    expect(matchSetting(setting(["Read 1 Options", "Adapter"], "CCC"), flat).status).toBe(
      "differs",
    );
  });

  it("keeps an ambiguous value that appears nowhere from passing unnoticed", () => {
    const flat = buildParameterPaths(rows);
    const missing = matchSetting(setting(["Find Regex"], "z"), flat, { requireForm: true });
    expect(missing).toMatchObject({ status: "not_checkable", actual: "a / c" });
    const present = matchSetting(setting(["Find Regex"], "a"), flat, { requireForm: true });
    expect(present.status).toBe("not_checkable");
    expect(present.actual).toBeUndefined();
  });

  it("does not grade which dataset was used", () => {
    const flat = buildParameterPaths(
      [{ text: "RDS file", depth: 1, value: [{ id: "x", src: "hda", hid: 4, name: "Seurat" }] }],
      [{ type: "data", name: "rds", label: "RDS file" }],
    );
    const verdict = matchSetting(setting(["RDS file"], "Initial Seurat Object"), flat);
    expect(verdict.status).toBe("not_checkable");
    expect(verdict.actual).toBeUndefined();
  });
});

describe("compareWithForm", () => {
  const select = (...options: [string, string][]): GalaxyToolInput => ({ type: "select", options });

  it("compares selections by option, not by overlapping text", () => {
    const db = select(["PlusPF", "pf"], ["PlusPF-16", "pf16"]);
    expect(compareWithForm("PlusPF", "PlusPF", db)).toBe(true);
    expect(compareWithForm("PlusPF", "PlusPF-16", db)).toBe(false);
  });

  it("accepts a shortened label only when it names one option", () => {
    const input = select(["Count reads", "r"], ["Count bases", "b"], ["Tab separated", "T"]);
    expect(compareWithForm("separated", "T", input)).toBe(true);
    expect(compareWithForm("Count", "r", input)).toBeNull();
    expect(compareWithForm("Renamed option", "r", input)).toBeNull();
  });

  it("reads case values that are empty or flags differing only in case", () => {
    const polyG = select(
      ["Automatic trimming for Illumina NextSeq/NovaSeq data", ""],
      ["Force polyG tail trimming", "-g"],
      ["Disable polyG tail trimming", "-G"],
    );
    expect(compareWithForm("Disable polyG tail trimming", "-G", polyG)).toBe(true);
    expect(compareWithForm("Disable polyG tail trimming", "-g", polyG)).toBe(false);
    expect(compareWithForm("Disable polyG tail trimming", "", polyG)).toBe(false);

    const sortKey = select(["coordinate", ""], ["name (-n)", "-n"]);
    expect(compareWithForm("coordinate", "", sortKey)).toBe(true);
    expect(compareWithForm("name (-n)", "", sortKey)).toBe(false);
    expect(compareWithForm("Sort order", "", sortKey)).toBeNull();
    // Without an empty option, an empty value says nothing.
    expect(compareWithForm("Paired", "", select(["Paired", "p"], ["Single", "s"]))).toBeNull();
  });

  it("compares colours by their code, and leaves colour names open", () => {
    const color = { type: "color" };
    // The parser drops the underscore of the color_picker tag.
    expect(compareWithForm("{% colorpicker #FF0000 %} (red)", "#ff0000", color)).toBe(true);
    expect(compareWithForm("{% colorpicker #ff0000 %} (red)", "#0000ff", color)).toBe(false);
    expect(compareWithForm("{% colorpicker rgb(84,141,212) %}", "#548dd4", color)).toBe(true);
    expect(compareWithForm("{% colorpicker black %}", "#000000", color)).toBeNull();
  });

  it("splits several choices even when a label contains a comma", () => {
    const input = select(["Log, summary", "log"], ["QC plot", "qc"], ["Table", "t"]);
    expect(compareWithForm("QC plot, Log, summary", "Log, summary\nQC plot", input)).toBe(true);
    expect(compareWithForm("QC plot, Log, summary", "QC plot", input)).toBe(false);
    expect(compareWithForm("QC plot", "Nothing selected.", input)).toBe(false);
  });

  it("reads booleans through truevalue and falsevalue", () => {
    const input = { type: "boolean", truevalue: "--gzip", falsevalue: "" };
    expect(compareWithForm("Yes", "True", input)).toBe(true);
    expect(compareWithForm("Yes", "--gzip", input)).toBe(true);
    expect(compareWithForm("No", "True", input)).toBe(false);
    expect(compareWithForm("Compress it", "True", input)).toBeNull();
  });

  it("compares columns, numbers, free text and unset values", () => {
    expect(compareWithForm("Column: 2", "2", { type: "data_column" })).toBe(true);
    expect(compareWithForm("c1, c3", "1\n2", { type: "data_column" })).toBe(false);
    expect(compareWithForm("Class", "2", { type: "data_column" })).toBeNull();
    expect(compareWithForm("0.10", "0.1", { type: "float" })).toBe(true);
    expect(compareWithForm("30", "Empty.", { type: "integer" })).toBe(false);
    expect(compareWithForm("padding", "padding (same)", { type: "text" })).toBe(false);
    expect(compareWithForm("leave empty", "Empty.", { type: "text" })).toBe(true);
    expect(compareWithForm("Nothing selected", "x", { type: "text" })).toBe(false);
  });
});

describe("one value written in two ways", () => {
  const select = (...options: [string, string][]): GalaxyToolInput => ({ type: "select", options });

  it("reads numbers in option labels in any notation", () => {
    const size = select(
      ["D. rerio (1,370,000,000)", "1370000000"],
      ["S. cerevisiae (12,000,000)", "12000000"],
    );
    expect(compareWithForm("D.rerio (1.37e9)", "1370000000", size)).toBe(true);
    expect(compareWithForm("D.rerio (1.37e9)", "12000000", size)).toBe(false);
    expect(compareWithForm("D.rerio (1.4e9)", "1370000000", size)).toBeNull();
  });

  it("ignores punctuation that was retyped, but not a sign or a decimal point", () => {
    const code = select(["4. Mold Mitochondrial", "4"], ["5. Invertebrate Mitochondrial", "5"]);
    expect(compareWithForm("4: Mold Mitochondrial", "4. Mold Mitochondrial", code)).toBe(true);
    expect(compareWithForm("4: Mold Mitochondrial", "5", code)).toBe(false);

    const mode = select(["1.Quick preset", "quick"], ["2.Full parameter list", "full"]);
    expect(compareWithForm("Quick preset", "quick", mode)).toBe(true);

    const cutoff = select(["cutoff .5", "a"], ["cutoff -5", "b"]);
    expect(compareWithForm("cutoff: 5", "a", cutoff)).toBeNull();
    expect(compareWithForm("....", "a", select(["--", "a"], ["(?)", "b"]))).toBeNull();
  });

  it("accepts a sentence cut off with dots only when it fits one option", () => {
    const output = select(
      ["Report each read once. Fastest choice (-u)", "-u"],
      ["Report each pair. Slower (-p)", "-p"],
    );
    expect(compareWithForm("Report each read once...", "-u", output)).toBe(true);
    expect(compareWithForm("Report each read once...", "-p", output)).toBe(false);
    expect(compareWithForm("Report each...", "-u", output)).toBeNull();
  });

  it("reads a genome given by its common name and build", () => {
    const genome = select(
      ["Cow (Bos taurus) (ARS-UCD1.2): bosTau9", "bosTau9"],
      ["Cow (Bos taurus) (UMD3.1): bosTau8", "bosTau8"],
    );
    expect(compareWithForm("Cow: bosTau9", "bosTau9", genome)).toBe(true);
    expect(compareWithForm("Cow: bosTau9", "bosTau8", genome)).toBe(false);
    // The name and the build contradict each other.
    expect(compareWithForm("Sheep: bosTau9", "bosTau9", genome)).toBeNull();
  });

  it("compares a query over several lines whatever its line breaks and indentation", () => {
    const text = { type: "text" };
    const query = "SELECT c1 AS `name`,\n  c2\nFROM t1";
    expect(compareWithForm(query, query.replace(/\n/g, "\r\n"), text)).toBe(true);
    expect(compareWithForm(query, "SELECT c1 AS `name`, c2 FROM t1", text)).toBe(true);
    expect(compareWithForm(query, query.replace("t1", "t2"), text)).toBe(false);
  });

  it("reads a picked column where the tool has a text field", () => {
    const text = { type: "text" };
    expect(compareWithForm("Column: 7", "7", text)).toBe(true);
    expect(compareWithForm("Column: 7", "8", text)).toBe(false);
    expect(compareWithForm("Column: 7", "Empty.", text)).toBe(false);
    // Typed column names are literal text to some tools.
    expect(compareWithForm("c7", "7", text)).toBe(false);
  });
});

describe("rows Galaxy shows for parameters without a value", () => {
  it("reads 'Not available.' as an empty setting", () => {
    const length: GalaxyToolInput = { type: "integer", name: "m", label: "Maximum length" };
    const adapter: GalaxyToolInput = { type: "text", name: "a", label: "Adapter" };
    expect(compareWithForm("leave empty", "Not available.", length)).toBe(true);
    expect(compareWithForm("Nothing selected", "Not available.", adapter)).toBe(true);
    // The tutorial gives a value and the learner left the field empty.
    expect(compareWithForm("30", "Not available.", length)).toBe(false);
  });

  it("copes with a row that has no label", () => {
    // summarize_job_parameters does this for an unlabelled conditional added after the job ran.
    const rows = [
      { text: null as unknown as string, depth: 1, notes: "not used" },
      { text: "Pattern", depth: 1, value: "x" },
    ];
    const flattened = buildParameterPaths(rows, [{ type: "text", name: "p", label: "Pattern" }]);
    expect(matchSetting(setting(["Pattern"], "x"), flattened).status).toBe("matched");
  });
});
