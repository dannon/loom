import { describe, expect, it } from "vitest";
import { parseGtnTutorialMarkdown } from "./gtn-parser";
import { parseRenames } from "./upstream";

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

describe("origins that are wrapped or not in bold", () => {
  const tool = (name: string, id: string) => `{% tool [${name}](${TS}/x/${id}/${id}/1.0) %}`;
  const CALMD = tool("CalMD", "samtools_calmd");
  const VIEW = tool("Samtools view", "samtools_view");
  const OBITAB = tool("obitab", "obi_tab");
  const CUT = "{% tool [Cut](Cut1) %}";
  const FILTER = "{% tool [Filter data on any column](Filter1) %}";
  const SETTING = '   - *"Input"*:';

  it("reads an origin that wrapped onto the next lines", () => {
    const steps = lesson(
      [`1. ${CUTADAPT} on the reads`],
      [
        `1. ${KRAKEN2} with:`,
        `   - ${FILE} *"Input sequences"*: the trimmed`,
        "     forward reads of the **normal tissue** sample; output of",
        `     **Cutadapt** ${ICON}`,
        '   - *"Confidence"*: `0.1`',
      ],
    );
    expect(steps[1].upstreamStepIds).toEqual([steps[0].id]);
    expect(steps[1].settings.map((s) => s.expectedValue)).toEqual(["0.1"]);
  });

  it("does not take a later paragraph for part of the input", () => {
    expect(
      upstreamOfLast(
        [`1. ${CUTADAPT} on the reads`],
        [
          `1. ${KRAKEN2} with:`,
          `   - ${FILE} *"Input sequences"*: your reads`,
          "",
          "     Compare this with the output of **Cutadapt**.",
        ],
      ),
    ).toEqual([]);
  });

  it("does not skip a step when an output was processed first", () => {
    const input = (text: string) => [`1. ${VIEW} with:`, `   - ${FILE} *"BAM"*: ${text}`];
    const calmd = [`1. ${CALMD} on the reads`];
    expect(
      upstreamOfLast(calmd, input("one of the outputs of filtering the **CalMD** outputs")),
    ).toEqual([]);
    expect(upstreamOfLast(calmd, input("the output of running **CalMD**"))).toEqual([1]);
  });

  it("follows a tool named in backticks, in quotes or by the number-free part of its ID", () => {
    const input = (text: string) => [`1. ${MULTIQC} with:`, `   - ${FILE} *"Data"*: ${text}`];
    const runs = [[`1. ${VIEW} on the reads`], [`1. ${FILTER} on the table`]];
    expect(upstreamOfLast(...runs, input("the result of `Samtools view`."))).toEqual([1]);
    expect(upstreamOfLast(...runs, input('the output from "Samtools view"'))).toEqual([1]);
    expect(upstreamOfLast(...runs, input("the output dataset of the last filter."))).toEqual([2]);
  });

  it("follows output names on lines without a dataset icon", () => {
    const runs = [[`1. ${FASTP} on the reads`], [`1. ${CUT} on the table`]];
    const input = (text: string) => [`1. ${MULTIQC} with:`, `${SETTING} ${text}`];
    expect(upstreamOfLast(...runs, input("`fastp on X: Paired-end output`"))).toEqual([1]);
    expect(upstreamOfLast(...runs, input("`fastp on collection 12 reads`"))).toEqual([1]);
    expect(upstreamOfLast(...runs, input("`Cut output file`"))).toEqual([2]);
    // Plain settings, a shortened name, and a dataset some other tool derived from fastp's.
    for (const text of ["`Cut`", "`Paired-end output`", "`fastp on data 61 with matched ID`"]) {
      expect(upstreamOfLast(...runs, input(text))).toEqual([]);
    }
  });

  it("picks the run that was given the data the output name mentions", () => {
    const obitab = (input: string) => [`1. ${OBITAB} with:`, `${SETTING} \`${input}\``];
    const runs = [obitab("db_v05 with matched ID"), obitab("obiclean on data 61 with matched ID")];
    const join = (input: string) => [`1. ${CUT} with:`, `${SETTING} \`${input}\``];
    expect(upstreamOfLast(...runs, join("obitab on db_v05 with matched ID output file"))).toEqual([
      1,
    ]);
    expect(upstreamOfLast(...runs, join("obitab on obiclean output file"))).toEqual([2]);
    expect(upstreamOfLast(...runs, join("obitab on wolf_F output file"))).toEqual([]);
  });
});

describe("upstream steps named by method, number or file", () => {
  const SNAP = (n: string) =>
    `{% tool [SnapATAC2 ${n}](${TS}/iuc/snapatac2_${n}/snapatac2_${n}/2.6.4+galaxy1) %}`;
  const method = (value: string) => [
    `1. ${SNAP("preprocessing")} with:`,
    `   - *"Method used for preprocessing"*: \`${value}\``,
  ];
  const input = (value: string) => [`1. ${MULTIQC} with:`, `   - ${FILE} *"Data"*: ${value}`];

  it("follows a suite's step cited by the method it ran", () => {
    const runs = [
      method("Compute a neighborhood graph of observations, using 'pp.knn'"),
      method("Logarithmize the data matrix, using 'pp.log1p'"),
      method("Compute centrality scores (gr.centrality_scores)"),
    ];
    const cite = (name: string) =>
      upstreamOfLast(...runs, input(`\`Anndata\` (output of **${name}** ${ICON})`));
    expect(cite("pp.knn")).toEqual([1]);
    expect(cite("log1p")).toEqual([2]);
    expect(cite("gr.centrality_scores")).toEqual([3]);
    expect(cite("pp.harmony")).toEqual([]);
    expect(upstreamOfLast(...runs, input("output of `pp.knn`"))).toEqual([1]);
    // Two modules have a "umap", so the short name alone does not settle it.
    const umaps = [method("Compute Umap, using 'tl.umap'"), method("Plot, using 'pl.umap'")];
    const citeUmap = (name: string) => upstreamOfLast(...umaps, input(`output of **${name}**`));
    expect(citeUmap("umap")).toEqual([]);
    expect(citeUmap("tl.umap")).toEqual([1]);
  });

  it("follows a step number within the same box", () => {
    const box = (numbers: number[], text: string) => [
      `${numbers[0]}. ${FASTP} on the reads`,
      `${numbers[1]}. Rename the output to \`trimmed\``,
      `${numbers[2]}. ${KRAKEN2} on the reads`,
      `${numbers[3]}. ${MULTIQC} with:`,
      `   - ${FILE} *"Data"*: ${text}`,
    ];
    expect(upstreamOfLast(box([1, 2, 3, 4], "the report generated in step 1"))).toEqual([1]);
    expect(upstreamOfLast(box([1, 1, 1, 1], "`output from step 3` (no header)"))).toEqual([2]);
    expect(upstreamOfLast(box([1, 2, 3, 4], "output of the first step"))).toEqual([1]);
    // Not a tool, the step itself, and numbers that do not match what the reader sees.
    expect(upstreamOfLast(box([1, 2, 3, 4], "the file from step 2"))).toEqual([]);
    expect(upstreamOfLast(box([1, 2, 3, 4], "the file from step 4"))).toEqual([]);
    expect(upstreamOfLast(box([1, 2, 2, 3], "the file from step 3"))).toEqual([]);
    // Another box has its own numbers.
    expect(upstreamOfLast([`1. ${FASTP} on the reads`], input("output of step 1"))).toEqual([]);
  });

  it("reads tool tags that have no link, or a stray parenthesis", () => {
    const run = [`1. ${FASTP} on the reads`];
    expect(upstreamOfLast(run, input("output of {% tool fastp %} (red arrow)"))).toEqual([1]);
    const stray = FASTP.replace(") %}", ")) %}");
    expect(upstreamOfLast(run, input(`output of ${stray}`))).toEqual([1]);
  });

  it("reads a dataset that is said to come from a tool, or is quoted as a file", () => {
    const run = [`1. ${FASTP} on the reads`, "2. Rename the output to `trimmed_reads`"];
    for (const text of [
      "`mapping.sqlite` from fastp",
      "`Report from fastp tool`",
      "The outpot of `tool fastp`.",
      "`trimmed_reads.fastq.gz` file",
      "`fastp on sample_A` (the output)",
    ]) {
      expect(upstreamOfLast(run, input(text)), text).toEqual([1]);
    }
    expect(upstreamOfLast(run, input("`mapping.sqlite` from your history"))).toEqual([]);
  });

  it("tells runs apart by the dataset in the output's name", () => {
    const filter = (data: string) => [
      `1. ${GENERIC_FILTER} with:`,
      `   - ${FILE} *"Data"*: \`${data}\``,
    ];
    const runs = [filter("MQ_Evidence"), filter("MQ_MSMS")];
    const cite = (data: string) => upstreamOfLast(...runs, input(`\`Generic Filter on ${data}\``));
    expect(cite("MQ_Evidence")).toEqual([1]);
    expect(cite("MQ_MSMS")).toEqual([2]);
    expect(cite("iRT")).toEqual([]);
    // A tool whose own name reads like "X on Y".
    const compute = [`1. {% tool [Compute on rows](Add_a_column1) %} on the table`];
    expect(upstreamOfLast(compute, input("output of `Compute on rows`"))).toEqual([1]);
  });

  it("credits a rename to the dataset that was renamed, not to the last tool", () => {
    const upload = ["1. Import the image", "2. Rename the dataset to `image`"];
    const smooth = [`1. ${FASTP} with:`, "2. Rename the output to `smooth`"];
    const run = (rename: string) => [`1. ${KRAKEN2} with:`, `2. ${rename}`];
    const upstream = (rename: string) =>
      upstreamOfLast(upload, smooth, run(rename), input("`channel`"));
    expect(upstream("Rename the `image` file to `channel`")).toEqual([]);
    expect(upstream("Rename `smooth` to `channel`")).toEqual([1]);
    expect(upstream("Rename `out_file1` to `channel`")).toEqual([2]);
  });
});

describe("upstream steps cited by box title, quoted name or editor connection", () => {
  const input = (value: string) => [`1. ${MULTIQC} with:`, `   - ${FILE} *"Data"*: ${value}`];
  const plainInput = (value: string) => [`1. ${MULTIQC} with:`, `   - *"Data"*: ${value}`];
  const run = [`1. ${GENERIC_FILTER} with:`, `   - *"Mode"*: \`a\``];

  it("follows the title of an earlier hands-on box", () => {
    const parse = (titles: string[], value: string) => {
      const boxes = titles.map((title) => [`> <hands-on-title>${title}</hands-on-title>`, ...run]);
      const text = [...boxes, ["> <hands-on-title>Use it</hands-on-title>", ...input(value)]]
        .map(([title, ...lines]) => [title, ...lines.map((l) => `> ${l}`), "{: .hands_on}"])
        .map((lines) => lines.join("\n"))
        .join("\n\n");
      const { steps } = parseGtnTutorialMarkdown(`# S\n\n${text}\n`, {
        topic: "t",
        tutorial: "u",
        gtnCommit: "abc",
      });
      return steps[steps.length - 1].upstreamStepIds.map((id) => Number(id.slice(5, 7)));
    };
    const titles = [
      "PepPointer for Assembly-derived peptides",
      "PepPointer for SAV-derived peptides",
    ];
    expect(parse(titles, `\`classified\` (output of **PepPointer - Assembly** ${ICON})`)).toEqual([
      1,
    ]);
    expect(parse(titles, `\`classified\` (output of **PepPointer - SAV** ${ICON})`)).toEqual([2]);
    // Two boxes fit, or only one word is given.
    expect(parse(titles, `output of **PepPointer peptides** ${ICON}`)).toEqual([]);
    expect(parse(titles, `output of **Assembly** ${ICON}`)).toEqual([]);
    expect(parse(["Run BioImage.IO model"], 'the output from "Run BioImage.IO model"')).toEqual([
      1,
    ]);
  });

  it("follows a name declared and used in single quotes", () => {
    const renamed = [...run, "2. Rename the output of the 'filter' step to **'Ligand SMILES'**."];
    expect(upstreamOfLast(renamed, run, input("'Ligand SMILES' file"))).toEqual([1]);
    expect(upstreamOfLast(renamed, run, input("the tool's file and the user's file"))).toEqual([]);
  });

  it("follows outputs that a tool names after one of its settings", () => {
    const value = "`Generic Filter on E-MTAB-6945 genes.tsv (Raw filtered counts)`";
    expect(upstreamOfLast(run, input(value))).toEqual([1]);
    expect(upstreamOfLast(run, plainInput(value))).toEqual([1]);
    // Nothing says which of two runs.
    expect(upstreamOfLast(run, run, plainInput(value))).toEqual([]);
    // Some other tool made this from the filter's output.
    expect(upstreamOfLast(run, plainInput("`Generic Filter on data 61 with matched ID`"))).toEqual(
      [],
    );
  });

  it("reads '<tool> data file' and a bold tool followed by its output's name", () => {
    expect(upstreamOfLast(run, run, input("`#Merged` Generic Filter data file"))).toEqual([2]);
    expect(upstreamOfLast(run, input("formatted biodiversity data file"))).toEqual([]);
    expect(upstreamOfLast(run, plainInput("Generic Filter data file"))).toEqual([]);
    expect(upstreamOfLast(run, plainInput("**Generic Filter** `Paired-end output`"))).toEqual([1]);
  });

  it("follows connections made in the workflow editor, by tool name only", () => {
    const links = (...connections: string[]) =>
      lesson([
        `1. Add ${GENERIC_FILTER}`,
        `2. Add ${FASTP}`,
        `3. Add ${KRAKEN2}`,
        "4. Connect the following inputs:",
        ...connections,
      ]).map((s) => s.upstreamStepIds.map((id) => Number(id.slice(5, 7))));
    expect(
      links(
        `    - Connect the output of ${FILE} **1: Raw reads** to the *"Data"*`,
        `    input of ${ICON} **4: Generic Filter**.`,
        `    - Connect the output of ${FILE} **4: Generic Filter** to the *"Input"*`,
        `    input of ${ICON} **5: fastp**.`,
        `    - Connect the output of ${FILE} **5: fastp** to the "Reads" input of **6: Kraken2**.`,
      ),
    ).toEqual([[], [1], [2]]);
    expect(
      links(
        `    - Connect the output of ${FILE} **6: Kraken2** to the input of **5: fastp**.`,
        `    - Connect the output of ${FILE} **4: Something else** to the input of **6: Kraken2**.`,
      ),
    ).toEqual([[], [], []]);
  });
});

describe("inputs named without a dataset icon", () => {
  const SED = `{% tool [Text transformation with sed](${TS}/bgruening/text_processing/tp_sed_tool/9.5+galaxy2) %}`;
  const named = (name: string) => [
    `1. ${FASTP} with:`,
    '   - *"Mode"*: `a`',
    `2. Rename it \`${name}\``,
  ];
  const input = (line: string) => [`1. ${MULTIQC} with:`, `   - ${line}`];

  it("follows a value that is the name an earlier output was given", () => {
    const box = named("sorted fragments");
    expect(upstreamOfLast(box, input('*"Treatment File"*: `sorted fragments`'))).toEqual([1]);
    expect(upstreamOfLast(box, input('*"of"*: `Sorted fragments` file'))).toEqual([1]);
    expect(upstreamOfLast(box, input('*"of"*: `sorted fragments` or `other`'))).toEqual([]);
    expect(upstreamOfLast(named("Gaps"), input('*"File A to intersect"*: `Gaps`'))).toEqual([1]);
  });

  it("does not take settings that hold a name or a plain word for a dataset", () => {
    const box = named("cell_type");
    expect(upstreamOfLast(box, input('*"Key to filter"*: `cell_type`'))).toEqual([]);
    expect(upstreamOfLast(box, input('*"Name for the table"*: `cell_type`'))).toEqual([]);
    expect(upstreamOfLast(box, input('*"Element identifier"*: `cell_type`'))).toEqual([]);
    const plain = named("treated");
    expect(upstreamOfLast(plain, input('*"Specify a factor"*: `treated`'))).toEqual([]);
  });

  it("does not read a setting about renaming as a rename", () => {
    const box = [`1. ${FASTP} with:`, '   - *"Rename sequence names in output file"*: `Yes`'];
    expect(upstreamOfLast(box, input('*"Compress output file"*: `Yes`'))).toEqual([]);
  });

  it("accepts Galaxy's shorter tool name in a default dataset name", () => {
    const box = [`1. ${SED} with:`, '   - *"SED Program"*: `s/GENE_//g`'];
    const value = '*"VCF"*: `Text transformation on data XX`';
    expect(upstreamOfLast(box, input(value))).toEqual([1]);
    const awk = [
      `1. {% tool [Text transformation with awk](${TS}/bgruening/text_processing/tp_awk_tool/9.5+galaxy2) %}`,
    ];
    expect(upstreamOfLast(box, awk, input(value))).toEqual([]);
  });

  it("follows '<file> by <tool>', '\"Label\" to `value`' and '<tool> images'", () => {
    const run = [`1. ${KRAKEN2} with:`, '   - *"Confidence"*: `0.1`'];
    expect(upstreamOfLast(run, input('*"Input"*: `Annotated file by Kraken2`'))).toEqual([1]);
    expect(upstreamOfLast(run, input('*"Input"*: `Annotated file by hand`'))).toEqual([]);
    expect(upstreamOfLast(run, input('"Track Data" to `Kraken2 on data XX`'))).toEqual([1]);
    expect(upstreamOfLast(run, input(`${FILE} *"Input Image"*: \`Kraken2 Images\``))).toEqual([1]);
  });
});

describe("inputs that name their tool loosely", () => {
  const tool = (name: string, id: string, ...more: string[]) => [
    `1. {% tool [${name}](${TS}/${id}/1.0) %} with:`,
    '   - *"Mode"*: `a`',
    ...more,
  ];
  const input = (line: string) => [`1. ${MULTIQC} with:`, `   - ${line}`];
  const from = (value: string) => input(`${FILE} *"Input"*: ${value}`);
  const SETUP = tool("GROMACS initial setup", "chemteam/gmx_setup/gmx_setup");
  const SOLVATE = tool("GROMACS solvation and adding ions", "chemteam/gmx_solvate/gmx_solvate");

  it("follows a misspelled tool name", () => {
    const list = ["1. {% tool [Build list](__BUILD_LIST__) %}"];
    expect(upstreamOfLast(list, from("the list from `Build lsit tool`."))).toEqual([1]);
    const links = tool("Circos: Alignemnts to Links", "iuc/circos/circos_aln_to_links");
    expect(
      upstreamOfLast(links, input('*"Source"*: output of the **Circos: Alignments to links**')),
    ).toEqual([1]);
  });

  it("does not take a similar name of another tool for a misspelling", () => {
    const fasta = tool("FASTA to Tabular converter", "devteam/fasta_to_tabular/fasta2tab");
    expect(upstreamOfLast(fasta, from("output of **FASTQ to Tabular converter**"))).toEqual([]);
    const unzip = tool("Convert compressed file to uncompressed", "iuc/unzip/unzip");
    expect(
      upstreamOfLast(unzip, from("output of **Convert uncompressed file to compressed**")),
    ).toEqual([]);
    const sort = tool("Samtools sort", "devteam/samtools_sort/samtools_sort");
    expect(upstreamOfLast(sort, from("output of **Samtools stats**"))).toEqual([]);
  });

  it("follows 'produced by the <part of the name> tool' when one tool fits", () => {
    const file = (by: string) => from(`GRO structure file produced by ${by}`);
    expect(upstreamOfLast(SETUP, SOLVATE, file("'Setup' tool."))).toEqual([1]);
    expect(upstreamOfLast(SETUP, SOLVATE, file("the solvation tool"))).toEqual([2]);
    expect(upstreamOfLast(SETUP, SOLVATE, file("GROMACS"))).toEqual([]);
  });

  it("reads which output of a tool is meant after its name", () => {
    const cut = [`1. ${CUTADAPT} with:`, '   - *"Mode"*: `a`'];
    expect(upstreamOfLast(cut, from("`Cutadapt Read 1 Output`"))).toEqual([1]);
    const maker = tool("Reaction maker", "bgruening/rxn_maker/rxn_maker");
    expect(upstreamOfLast(maker, from("`SDF output for Reaction maker`"))).toEqual([1]);
  });

  it("prefers a renamed output over a tool its name starts with", () => {
    const db = tool("CustomProDB", "galaxyp/custom_pro_db/custom_pro_db");
    const later = tool(
      "Tabular-to-FASTA",
      "devteam/tabular_to_fasta/tab2fasta",
      "   - Rename it as `CustomProDB Merged Fasta`",
    );
    expect(upstreamOfLast(db, later, from("`Custom ProDB Merged Fasta File output`"))).toEqual([2]);
  });

  it("follows a full tool name described as a file, but not an option of that name", () => {
    const run = tool("Single Cell Phenotyping", "goeckslab/scimap/scimap_phenotyping");
    const value = (text: string) =>
      input(`*"Select the info"*: \`Single Cell Phenotyping\`${text}`);
    expect(upstreamOfLast(run, value(", an anndata file that has the phenotypes."))).toEqual([1]);
    expect(upstreamOfLast(run, value(""))).toEqual([]);
  });
});

describe("parseRenames", () => {
  const targets = (line: string) => parseRenames(line).map((r) => r.to);

  it("returns only the new names", () => {
    expect(targets("2. Rename the collection `A` as `B`")).toEqual(["B"]);
    expect(targets("2. Rename the output `mask`")).toEqual(["mask"]);
    expect(targets("- Change it to 'mol' and rename the dataset **'Ligand'**.")).toEqual([
      "Ligand",
    ]);
    expect(targets("2. Rename the tool's output, the samples' table, to `x`")).toEqual(["x"]);
    expect(targets('   {% snippet faqs/galaxy/datasets_rename.md name="Gaps" %}')).toEqual([
      "Gaps",
    ]);
    expect(targets("1. **Rename** your history as `My analysis`")).toEqual([]);
    expect(targets("   {% snippet faqs/galaxy/datasets_rename.md %}")).toEqual([]);
  });
});
