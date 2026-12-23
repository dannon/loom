import { describe, expect, it } from "vitest";
import { parseGtnTutorialMarkdown } from "./gtn-parser";

const TS = "toolshed.g2.bx.psu.edu/repos";
const BWA = `{% tool [Map with BWA-MEM](${TS}/devteam/bwa/bwa_mem/0.7.17.1) %}`;
const BOWTIE2 = `{% tool [Bowtie2](${TS}/devteam/bowtie2/bowtie2/2.5.5+galaxy0) %}`;
const FALCO = `{% tool [falco](${TS}/iuc/falco/falco/1.3.2+galaxy0) %}`;

function parse(...lines: string[]) {
  return parseGtnTutorialMarkdown(`---\ntitle: T\n---\n# Section\n\n${lines.join("\n")}\n`, {
    topic: "t",
    tutorial: "u",
    gtnCommit: "abc",
  }).steps;
}

const repos = (steps: ReturnType<typeof parse>) => steps.map((s) => s.toolRepo);

/** A well-formed box, to show that the page is still being read. */
const FALCO_BOX = [
  "",
  "> <hands-on-title>Quality control</hands-on-title>",
  `> 1. ${FALCO} with the following parameters:`,
  '>    - *"Disable grouping"*: `No`',
  "{: .hands_on}",
];

describe("hands-on box boundaries", () => {
  it("resumes after a nested comment whose closing line is indented differently", () => {
    const steps = parse(
      "> <hands-on-title>Read Mapping</hands-on-title>",
      `> 1. Use ${BWA} to map the reads:`,
      '>    - *"Using reference genome"*: `Human: hg19`',
      ">",
      ">      > <comment-title>Using the imported sequence</comment-title>",
      ">      > If you have imported it instead:",
      '>      >   - *"Using reference genome"*: `From history`',
      ">     {: .comment}",
      ">",
      '>    - *"Single or Paired-end reads"*: `Paired`',
      ">",
      `> 2. Use ${BWA} to map the other sample:`,
      '>    - *"Single or Paired-end reads"*: `Single`',
      "{: .hands_on}",
    );
    expect(steps.map((s) => s.settings.map((x) => x.expectedValue))).toEqual([
      ["Human: hg19", "Paired"],
      ["Single"],
    ]);
  });

  it("does not turn a tool mentioned in a comment into a step", () => {
    const steps = parse(
      "> <hands-on-title>Map</hands-on-title>",
      `> 1. ${BWA} with the following parameters:`,
      ">    > <comment-title>Faster</comment-title>",
      ">    >",
      `>    > * For large genomes, ${BOWTIE2} is an alternative.`,
      ">   {: .comment}",
      "{: .hands_on}",
    );
    expect(repos(steps)).toEqual(["bwa"]);
  });

  it("keeps a question and its solution when the closing line is misindented", () => {
    const [step] = parse(
      "> <hands-on-title>Map</hands-on-title>",
      `> 1. ${BWA} with the following parameters:`,
      '>    - *"Mode"*: `Simple`',
      ">",
      ">    > <question-title></question-title>",
      ">    >",
      ">    > How many reads mapped?",
      ">    >",
      ">    > > <solution-title></solution-title>",
      ">    > > 95%",
      ">    > {: .solution}",
      ">   {: .question}",
      ">",
      '>    - *"Set read groups"*: `No`',
      "{: .hands_on}",
    );
    expect(step.questions).toEqual([{ prompt: "How many reads mapped?", solution: "95%" }]);
    expect(step.settings.map((s) => s.expectedValue)).toEqual(["Simple", "No"]);
  });

  it("reads a box closed with a misspelled class", () => {
    const steps = parse(
      "    > <hands-on-title>Map</hands-on-title>",
      "    >",
      `    > 1. ${BWA} with the following parameters:`,
      '    >    - *"Mode"*: `Simple`',
      "    {: .hands-on}",
    );
    expect(repos(steps)).toEqual(["bwa"]);
  });

  it("reads past a stray space before the quote mark", () => {
    const steps = parse(
      "> <hands-on-title>Map</hands-on-title>",
      "> 1. Import the reads",
      ">",
      ` > 2. Run ${BWA} with the following parameters`,
      '>    - *"Mode"*: `Simple`',
      "{: .hands_on}",
    );
    expect(steps.map((s) => [s.toolRepo, s.settings.length])).toEqual([["bwa", 1]]);
  });

  it("does not lose the rest of the page to a fence closed outside its quote", () => {
    const steps = parse(
      "> <comment-title>Dovetailing</comment-title>",
      "> We will allow dovetailing:",
      "> ```",
      "<--------------------Mate 1-----------------------",
      "AGCTTCAACATCGAATACGCCGCAGGCCCC",
      "```",
      "> This is a valid concordant alignment.",
      "{: .comment}",
      ...FALCO_BOX,
    );
    expect(repos(steps)).toEqual(["falco"]);
  });

  it("does not read inline code in triple backticks as a fence", () => {
    const steps = parse(
      "Models testing the effect of",
      "```'habitat'``` on a metric.",
      ...FALCO_BOX,
    );
    expect(repos(steps)).toEqual(["falco"]);
  });

  it("skips boxes that are commented out of the page", () => {
    const steps = parse(
      "<!--## Mapping",
      "",
      "> <hands-on-title>Map</hands-on-title>",
      `> 1. ${BWA} with the following parameters:`,
      "{: .hands-on}",
      "-->",
      ...FALCO_BOX,
    );
    expect(repos(steps)).toEqual(["falco"]);
  });

  it("accepts an unclosed tool tag on a numbered step, not in a parameter", () => {
    const steps = parse(
      "> <hands-on-title>Map</hands-on-title>",
      `> 1. ${BWA.replace(" %}", "")} with the following parameters:`,
      `>    - {% icon param-file %} *"Reads"*: output of ${FALCO.replace(" %}", "")}`,
      '>    - *"Mode"*: `Simple`',
      "{: .hands_on}",
    );
    expect(steps.map((s) => [s.toolRepo, s.settings.length])).toEqual([["bwa", 1]]);
  });
});

describe("tool tags inside a parameter", () => {
  const box = (...params: string[]) => [
    "> <hands-on-title>Map</hands-on-title>",
    `> 1. ${FALCO} on the reads`,
    `> 2. ${BWA} with the following parameters:`,
    ...params.map((p) => `>    ${p}`),
    "{: .hands_on}",
  ];

  it("reads the tag as the input's origin and keeps the settings below it", () => {
    const steps = parse(
      ...box(
        '- *"Mode"*: `Simple`',
        `- {% icon param-file %} *"Reads"*: Output of ${FALCO}`,
        '- *"Minimum score"*: `30`',
      ),
    );
    expect(repos(steps)).toEqual(["falco", "bwa"]);
    expect(steps[0].settings).toEqual([]);
    expect(steps[1].inputs).toMatchObject([
      { labelPath: ["Reads"], description: "Output of falco" },
    ]);
    expect(steps[1].settings.map((s) => s.expectedValue)).toEqual(["Simple", "30"]);
    expect(steps[1].upstreamStepIds).toEqual([steps[0].id]);
  });

  it("does so under a heading, for a numbered label and without a dataset icon", () => {
    const steps = parse(
      ...box(
        '- In *"Inputs"*:',
        `  - {% icon param-collection %} *"1: Reads"*: \`trimmed\` (output of ${FALCO})`,
        `  - *"2: Report"*: the output of ${FALCO}`,
        '  - *"Minimum score"*: `30`',
      ),
    );
    expect(repos(steps)).toEqual(["falco", "bwa"]);
    expect(steps[1].inputs).toMatchObject([
      { labelPath: ["Inputs", "1: Reads"], description: "`trimmed` (output of falco)" },
    ]);
    expect(steps[1].settings.map((s) => [s.labelPath, s.expectedValue])).toEqual([
      [["Inputs", "2: Report"], "the output of falco"],
      [["Inputs", "Minimum score"], "30"],
    ]);
  });

  it("still opens a step for a tool that a bullet says to run", () => {
    const steps = parse(
      "> <hands-on-title>Quality control</hands-on-title>",
      `> - ${FALCO} on the reads`,
      `> - *Long reads only*: ${BOWTIE2}`,
      '>    - *"Mode"*: `Simple`',
      "{: .hands_on}",
    );
    expect(steps.map((s) => [s.toolRepo, s.settings.length])).toEqual([
      ["falco", 0],
      ["bowtie2", 1],
    ]);
  });
});

describe("quotes and asterisks in a label", () => {
  const SORT = `{% tool [Sort](${TS}/someone/sorter/sorter/1.0) %}`;
  const step = (...params: string[]) =>
    parse(
      "> <hands-on-title>Sort</hands-on-title>",
      `> 1. ${SORT} with the following parameters:`,
      ...params.map((p) => `>    - ${p}`),
      "{: .hands_on}",
    )[0];
  const labels = (...params: string[]) => step(...params).settings.map((s) => s.labelPath.at(-1));

  it("keeps a setting whose label has a stray quote or asterisk", () => {
    expect(
      labels(
        '*"Minimum depth""*: `4`',
        '*"Skip first\\*"*: `2`',
        '*"Shown columns * "*: `3`',
        '*"*"SORT MODE"*"*: `fast`',
      ),
    ).toEqual(["Minimum depth", "Skip first", "Shown columns", "SORT MODE"]);
  });

  it("keeps the quotes that belong to the label", () => {
    expect(
      labels(
        '*"Style, e.g. {"line":"solid"} (optional)"*: `{"line":"dotted"}`',
        "*\"Order to use - default is 'natural'\"*: `reverse`",
        "*\"Number of passes'*: `5`",
      ),
    ).toEqual([
      'Style, e.g. {"line":"solid"} (optional)',
      "Order to use - default is 'natural'",
      "Number of passes",
    ]);
  });

  it("keeps a dataset input whose label has a stray quote", () => {
    expect(step('{% icon param-file %} *"File to sort""*: `reads`').inputs).toMatchObject([
      { labelPath: ["File to sort"], description: "`reads`" },
    ]);
  });

  it("does not run two labels on one line together", () => {
    expect(labels('*"First key"*: `a`, *"Second key"*: `b`')).toEqual(["First key"]);
    expect(labels('*"First key"* and *"Second key"*: `a`')).toEqual([]);
  });
});

describe("values written below their label", () => {
  const QUERY = `{% tool [Query Tabular](${TS}/iuc/query_tabular/query_tabular/3.3.2) %}`;
  const settings = (...params: string[]) =>
    parse(
      "> <hands-on-title>Query</hands-on-title>",
      `> 1. ${QUERY} with the following parameters:`,
      ...params.map((p) => `>    ${p}`),
      "{: .hands_on}",
    )[0].settings.map((s) => [s.labelPath.join(" > "), s.expectedValue]);

  it("reads a quoted value on the next line, even when it wraps", () => {
    expect(
      settings(
        '- *"Column names"*:',
        "  `id,name,length`",
        '- *"Skip reads that are"*:',
        "  `Unmapped` **and** `Duplicate`",
        '- *"Extra columns"*:  ',
        "  `start, end,",
        "  strand`",
        '- *"Header"*: `Yes`',
      ),
    ).toEqual([
      ["Column names", "id,name,length"],
      ["Skip reads that are", "Unmapped, Duplicate"],
      ["Extra columns", "start, end, strand"],
      ["Header", "Yes"],
    ]);
  });

  it("reads a code block as the value, keeping its lines and inner quotes", () => {
    expect(
      settings(
        '- *"SQL query"*:',
        "  ``` sql",
        "  SELECT c1 AS `name`",
        "    FROM t1",
        "  ```",
        '- *"Header"*: `No`',
      ),
    ).toEqual([
      ["SQL query", "SELECT c1 AS `name`\n  FROM t1"],
      ["Header", "No"],
    ]);
  });

  it("keeps the settings listed under such a value inside it", () => {
    expect(settings('- *"Report"*:', "  `Custom`", '    - *"Columns"*: `c1`')).toEqual([
      ["Report", "Custom"],
      ["Report > Columns", "c1"],
    ]);
  });

  it("does not take a heading's list or a remark for its value", () => {
    expect(
      settings(
        '- *"Table options"*:',
        '    - *"Name"*: `t1`',
        '- In *"Output"*:',
        "  see `Help` for the choices",
        '- *"Filters"*:',
        "  these are optional",
      ),
    ).toEqual([["Table options > Name", "t1"]]);
  });
});

describe("parameters listed in the item after the tool", () => {
  const TRIM = `{% tool [Trim](${TS}/iuc/trim/trim/1.0) %}`;
  const parseItems = (...items: string[]) =>
    parse(
      "> <hands-on-title>Trim</hands-on-title>",
      `> 1. Click on ${TRIM}`,
      ...items.map((item) => `> ${item}`),
      "{: .hands_on}",
    ).map((s) => s.settings.map((x) => x.expectedValue));

  it("gives them to the tool that was just opened", () => {
    expect(parseItems("2. Set the following parameters:", '    - *"Length"*: `20`')).toEqual([
      ["20"],
    ]);
    expect(
      parseItems(
        "2. Within Trim, select the following parameters (leave the rest unchanged):",
        '    - *"Length"*: `20`',
      ),
    ).toEqual([["20"]]);
  });

  it("does not give it the parameters of something else", () => {
    for (const item of [
      "2. **Filter** {% icon tool %} with the following parameters:",
      "2. Run the workflow using the following parameters:",
      "2. Look at the output",
    ]) {
      expect(parseItems(item, '    - *"Length"*: `20`')).toEqual([[]]);
    }
    expect(
      parseItems("2. Look at it", "3. Set the following parameters:", '    - *"Length"*: `20`'),
    ).toEqual([[]]);
  });
});
