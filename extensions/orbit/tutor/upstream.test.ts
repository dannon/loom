import { describe, expect, it } from "vitest";
import { parseGtnTutorialMarkdown } from "./gtn-parser";
import { parseRenameTargets } from "./upstream";

const TS = "toolshed.g2.bx.psu.edu/repos";
const CUTADAPT = `{% tool [Cutadapt](${TS}/lparsons/cutadapt/cutadapt/4.9+galaxy1) %}`;
const FASTP = `{% tool [fastp](${TS}/iuc/fastp/fastp/1.0.1+galaxy3) %}`;
const KRAKEN2 = `{% tool [Kraken2](${TS}/iuc/kraken2/kraken2/2.1.3+galaxy1) %}`;
const GENERIC_FILTER = `{% tool [Generic_Filter](${TS}/melpetera/generic_filter/generic_filter/2020.01) %}`;
const MULTIQC = `{% tool [MultiQC](${TS}/iuc/multiqc/multiqc/1.27+galaxy3) %}`;
const FILE = "{% icon param-file %}";
const ICON = "{% icon tool %}";

/** One hands-on box per entry; each entry is the box's lines. */
function lesson(...boxes: string[][]) {
  const body = boxes
    .map((lines) =>
      [
        "> <hands-on-title>Run</hands-on-title>",
        ...lines.map((l) => `> ${l}`),
        "{: .hands_on}",
      ].join("\n"),
    )
    .join("\n\n");
  return parseGtnTutorialMarkdown(`---\ntitle: T\n---\n# Section\n\n${body}\n`, {
    topic: "t",
    tutorial: "u",
    gtnCommit: "abc",
  }).steps;
}

/** Upstream steps of the last step, as 1-based step numbers. */
function upstreamOfLast(...boxes: string[][]): number[] {
  const steps = lesson(...boxes);
  const last = steps[steps.length - 1];
  return last.upstreamStepIds.map((id) => steps.find((s) => s.id === id)!.index);
}

describe("upstream steps from tutorial prose", () => {
  it("links an input to the tool whose output it names", () => {
    expect(
      upstreamOfLast(
        [`1. ${CUTADAPT} with:`, `   - ${FILE} *"FASTQ/A file"*: \`reads\` (Input dataset)`],
        [
          `1. ${KRAKEN2} with:`,
          `   - ${FILE} *"Input sequences"*: \`Read 1 Output\` (output of **cutadapt** ${ICON})`,
        ],
      ),
    ).toEqual([1]);
  });

  it("uses the nearest earlier run unless the text says which one", () => {
    const run = [`1. ${GENERIC_FILTER} with:`, `   - ${FILE} *"Data"*: \`x\` (Input dataset)`];
    const input = (which: string) => [
      `1. ${MULTIQC} with:`,
      `   - ${FILE} *"Data"*: \`Filtered_dataMatrix\` (output of the ${which} **Generic Filter** ${ICON} job)`,
    ];
    expect(upstreamOfLast(run, run, input("last"))).toEqual([2]);
    expect(upstreamOfLast(run, run, input("first"))).toEqual([1]);
  });

  it("follows a renamed output, and prefers the run that was given that name", () => {
    const run = (name: string) => [
      `1. ${GENERIC_FILTER} with:`,
      `   - *"Mode"*: \`a\``,
      `2. **Rename** {% icon galaxy-pencil %} the output to \`${name}\``,
    ];
    const input = (value: string) => [`1. ${MULTIQC} with:`, `   - ${FILE} *"Data"*: ${value}`];
    expect(upstreamOfLast(run("QC pass"), run("QC fail"), input("`QC pass`"))).toEqual([1]);
    expect(
      upstreamOfLast(
        run("QC pass"),
        run("QC fail"),
        input(`\`QC pass\` (output of **Generic Filter** ${ICON})`),
      ),
    ).toEqual([1]);
  });

  it("tells runs on differently tagged data apart", () => {
    const run = (tag: string) => [
      `1. ${FASTP} with:`,
      `   - ${FILE} *"Input"*: \`reads\` with \`#${tag}\` tag`,
    ];
    expect(
      upstreamOfLast(run("forward"), run("reverse"), [
        `1. ${MULTIQC} with:`,
        `   - ${FILE} *"Results"*: output of **fastp** with \`#forward\` tag`,
      ]),
    ).toEqual([1]);
  });

  it("links through a tool tag inside a parameter, never to the tag itself", () => {
    const steps = lesson(
      [`1. ${FASTP} with:`, `   - ${FILE} *"Input"*: \`reads\` (Input dataset)`],
      [`1. ${KRAKEN2} with:`, `   - ${FILE} *"Input sequences"*: output of ${FASTP}`],
      [`1. ${MULTIQC} with:`, `   - ${FILE} *"Results"*: output of **fastp** ${ICON}`],
    );
    const fastp = steps.find((s) => s.toolRepo === "fastp")!;
    const kraken = steps.find((s) => s.toolRepo === "kraken2")!;
    expect(kraken.upstreamStepIds).toEqual([fastp.id]);
    expect(steps[steps.length - 1].upstreamStepIds).toEqual([fastp.id]);
  });

  it("understands default output names, shortened tool names and 'the previous step'", () => {
    const kraken = [`1. ${KRAKEN2} with:`, `   - *"Confidence"*: \`0.1\``];
    for (const value of [
      "`Report: Kraken2 on collection`",
      "**Report** output of **Kraken**",
      "`output from the previous step`",
    ]) {
      expect(
        upstreamOfLast(kraken, [`1. ${MULTIQC} with:`, `   - ${FILE} *"Results"*: ${value}`]),
      ).toEqual([1]);
    }
  });

  it("gives no link when the text does not settle the origin", () => {
    const earlier = [
      [`1. ${GENERIC_FILTER} with:`, `   - *"Mode"*: \`a\``],
      [
        `1. {% tool [Filter FASTQ](${TS}/devteam/fastq_filter/fastq_filter/1.1.5) %} with:`,
        `   - *"Minimum size"*: \`20\``,
      ],
    ];
    for (const line of [
      `${FILE} *"Data"*: \`output\` (Input dataset)`,
      `${FILE} *"Data"*: output of **Filter** ${ICON}`, // two different tools fit
      `${FILE} *"Data"*: output of **Trimmomatic** ${ICON}`, // never run
      `${FILE} *"Data"*: \`table\` output from the **Generic Filter** workflow`,
      `*"Width"*: \`1278\` (Use the width from the **Generic Filter** result)`,
    ]) {
      expect(upstreamOfLast(...earlier, [`1. ${MULTIQC} with:`, `   - ${line}`])).toEqual([]);
    }
  });
});

describe("parseRenameTargets", () => {
  it("returns only the new names", () => {
    expect(parseRenameTargets("2. Rename the collection `A` as `B`")).toEqual(["B"]);
    expect(parseRenameTargets("2. Rename the output `mask`")).toEqual(["mask"]);
    expect(
      parseRenameTargets('   {% snippet faqs/galaxy/datasets_rename.md name="Gaps" %}'),
    ).toEqual(["Gaps"]);
    expect(parseRenameTargets("1. **Rename** your history as `My analysis`")).toEqual([]);
    expect(parseRenameTargets("   {% snippet faqs/galaxy/datasets_rename.md %}")).toEqual([]);
  });
});
