import { describe, expect, it, vi } from "vitest";
import {
  buildCondensedHistory,
  buildParameterPaths,
  checkLessonStep,
  formatCondensedHistoryMarkdown,
  matchSetting,
  suggestStepLinks,
} from "./checker";
import { parseGtnTutorialMarkdown, parseToolId } from "./gtn-parser";
import {
  parseCutadaptReport,
  parseFastqcData,
  parseKraken2Report,
  summarizeMetrics,
} from "./parsers";
import type {
  GalaxyDatasetDetails,
  GalaxyHistoryItem,
  GalaxyJobParametersDisplay,
  GalaxyJobSummary,
  GalaxyReadClient,
  GalaxyToolInput,
  LessonSpec,
  StepLink,
} from "./types";

const SAMPLE_QC_TUTORIAL = `---
layout: tutorial_hands_on
title: Quality Control
level: Introductory
time_estimation: 1H30M
objectives:
- Assess short reads FASTQ quality using FastQC
- Perform quality correction with Cutadapt
key_points:
- Perform quality control on every dataset before running any other analysis
---

# Inspect a raw sequence file

> <hands-on-title>Data upload</hands-on-title>
>
> 1. Import \`female_oral2.fastq.gz\` from Zenodo
>    \`\`\`
>    https://zenodo.org/record/3977236/files/female_oral2.fastq.gz
>    \`\`\`
{: .hands_on}

# Assess quality with FastQC

> <hands-on-title>Quality check</hands-on-title>
>
> 1. {% tool [FASTQC](toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.73+galaxy0) %} with the following parameters
>    - {% icon param-files %} *"Raw read data from your current history"*: \`Reads\`
>
{: .hands_on}

> <question-title></question-title>
> Which Phred encoding is used?
> > <solution-title></solution-title>
> > Sanger / Illumina 1.9
> {: .solution}
{: .question}

# Trim and filter - short reads

> <hands-on-title>Improvement of sequence quality</hands-on-title>
>
> 1. {% tool [Cutadapt](toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1) %} with the following parameters
>    - *"Single-end or Paired-end reads?"*: \`Single-end\`
>       - {% icon param-file %} *"FASTQ/A file"*: \`Reads\` (Input dataset)
>    - In *"Read 1 Adapters"*:
>       - *"1: 3' (End) Adapters"*:
>          - *"Source"*: \`Enter custom sequence\`
>          - *"Custom 3' adapter sequence"*: \`CTGTCTCTTATACACATCT\`
>    - In *"Other Read Trimming Options"*
>       - *"Quality cutoff(s) (R1)"*: \`20\`
>    - In *"Read Filtering Options"*
>       - *"Minimum length (R1)"*: \`20\`
>    - {% icon param-select %} *"Additional outputs to generate"*: \`Report\`
>
> 2. Inspect the generated txt file (\`Report\`)
>
>    > <question-title></question-title>
>    > 1. What % reads contain adapter?
>    > > <solution-title></solution-title>
>    > > 56.8% reads contain adapter
>    > {: .solution}
>    {: .question}
{: .hands_on}
`;

const SAMPLE_FASTQC_DATA = `##FastQC\t0.11.9
>>Basic Statistics\tpass
#Measure\tValue
Filename\tfemale_oral2.fastq.gz
Encoding\tSanger / Illumina 1.9
Total Sequences\t41,430
Sequence length\t35-296
%GC\t52
>>END_MODULE
>>Per base sequence quality\tfail
>>END_MODULE
>>Adapter Content\twarn
>>END_MODULE
>>Per base N content\tpass
>>END_MODULE
`;

const SAMPLE_CUTADAPT_SINGLE = `This is cutadapt 4.9 with Python 3.11.9
=== Summary ===

Total reads processed:                  41,430
Reads with adapters:                    23,532 (56.8%)
Reads that were too short:                   0 (0.0%)
Reads written (passing filters):        41,430 (100.0%)

Total basepairs processed:    12,180,420 bp
Quality-trimmed:               4,275,327 bp (35.1%)
Total written (filtered):      7,120,000 bp (58.5%)
`;

const SAMPLE_CUTADAPT_PAIRED = `This is cutadapt 4.9 with Python 3.11.9
=== Summary ===

Total read pairs processed:            100,000
  Read 1 with adapter:                   5,400 (5.4%)
  Read 2 with adapter:                   6,100 (6.1%)
Pairs that were too short:               1,376 (1.4%)
Pairs written (passing filters):        98,624 (98.6%)

Total basepairs processed:    15,000,000 bp
Quality-trimmed:                 182,802 bp (1.2%)
`;

const SAMPLE_KRAKEN2_REPORT = [
  " 41.20\t41200\t41200\tU\t0\tunclassified",
  " 58.80\t58800\t1200\tR\t1\troot",
  " 57.50\t57500\t500\tR1\t131567\t  cellular organisms",
  " 52.10\t52100\t4100\tD\t2\t    Bacteria",
  "  4.80\t4800\t100\tD\t2759\t    Eukaryota",
  " 18.40\t18400\t1200\tG\t286\t          Pseudomonas",
  "  9.30\t9300\t900\tG\t1883\t          Streptomyces",
  "  6.20\t6200\t6200\tS\t303\t            Pseudomonas putida",
].join("\n");

const CUTADAPT_FORM: GalaxyToolInput[] = [
  {
    type: "conditional",
    name: "library",
    test_param: {
      type: "select",
      name: "type",
      label: "Single-end or Paired-end reads?",
      options: [
        ["Single-end", "single", true],
        ["Paired-end", "paired", false],
      ],
    },
    cases: [
      {
        value: "single",
        inputs: [
          { type: "data", name: "input_1", label: "FASTQ/A file" },
          {
            type: "section",
            name: "r1",
            title: "Read 1 Adapters",
            inputs: [
              {
                type: "repeat",
                name: "adapters",
                title: "3' (End) Adapters",
                inputs: [
                  {
                    type: "conditional",
                    name: "adapter_source",
                    test_param: {
                      type: "select",
                      name: "adapter_source_list",
                      label: "Source",
                      options: [
                        ["Enter custom sequence", "user", true],
                        ["Built-in adapters", "builtin", false],
                      ],
                    },
                    cases: [
                      {
                        value: "user",
                        inputs: [
                          { type: "text", name: "adapter", label: "Custom 3' adapter sequence" },
                        ],
                      },
                      { value: "builtin", inputs: [] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { value: "paired", inputs: [] },
    ],
  },
  {
    type: "section",
    name: "other_trimming_options",
    title: "Other Read Trimming Options",
    inputs: [{ type: "text", name: "quality_cutoff", label: "Quality cutoff(s) (R1)" }],
  },
  {
    type: "section",
    name: "filter_options",
    title: "Read Filtering Options",
    inputs: [{ type: "integer", name: "minimum_length", label: "Minimum length (R1)" }],
  },
  {
    type: "select",
    name: "output_selector",
    label: "Additional outputs to generate",
    options: [
      ["Report", "report", false],
      ["Info file", "info_file", false],
    ],
  },
];

function makeMockGalaxyClient(fixtures: {
  contents?: GalaxyHistoryItem[];
  datasets?: Record<string, GalaxyDatasetDetails>;
  texts?: Record<string, string>;
  jobs?: Record<string, GalaxyJobSummary>;
  params?: Record<string, GalaxyJobParametersDisplay>;
  form?: GalaxyToolInput[];
}): GalaxyReadClient {
  return {
    ...(fixtures.form
      ? { getTool: vi.fn(async (id: string) => ({ id, inputs: fixtures.form })) }
      : {}),
    getHistoryContents: vi.fn(async () => fixtures.contents ?? []),
    getDataset: vi.fn(async (id: string) => {
      const ds = fixtures.datasets?.[id];
      if (!ds) throw new Error(`Dataset not found: ${id}`);
      return ds;
    }),
    getDatasetText: vi.fn(async (id: string) => fixtures.texts?.[id] ?? ""),
    getProvenance: vi.fn(async () => null),
    listJobs: vi.fn(async () => Object.values(fixtures.jobs ?? {})),
    getJob: vi.fn(async (id: string) => {
      const job = fixtures.jobs?.[id];
      if (!job) throw new Error(`Job not found: ${id}`);
      return job;
    }),
    getJobParametersDisplay: vi.fn(async (id: string) => {
      const p = fixtures.params?.[id];
      if (!p) throw new Error(`Params not found: ${id}`);
      return p;
    }),
  };
}

describe("gtn-parser", () => {
  it("parses ToolShed and short tool IDs", () => {
    expect(
      parseToolId("toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1"),
    ).toEqual({
      raw: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
      owner: "lparsons",
      repo: "cutadapt",
      tool: "cutadapt",
      version: "4.9+galaxy1",
    });
    expect(parseToolId("__UNZIP_COLLECTION__")).toEqual({
      raw: "__UNZIP_COLLECTION__",
      repo: "__unzip_collection__",
      tool: "__unzip_collection__",
    });
  });

  it("extracts upload, tool steps, nested parameter paths, and questions from GTN markdown", () => {
    const spec = parseGtnTutorialMarkdown(SAMPLE_QC_TUTORIAL, {
      topic: "sequence-analysis",
      tutorial: "quality-control",
      gtnCommit: "d3c1b5f7fae71fbb000ba977b18b48fa6a488d40",
    });

    expect(spec.title).toBe("Quality Control");
    expect(spec.reviewed).toBe(false);
    expect(spec.source.gtnCommit).toBe("d3c1b5f7fae71fbb000ba977b18b48fa6a488d40");
    expect(spec.steps).toHaveLength(3);

    const [upload, fastqc, cutadapt] = spec.steps;
    expect(upload.kind).toBe("upload");
    expect(upload.expectedFormats).toContain("fastqsanger.gz");

    expect(fastqc.toolRepo).toBe("fastqc");
    expect(fastqc.outputParser).toBe("fastqc_data");
    expect(fastqc.questions).toHaveLength(1);
    expect(fastqc.questions[0].prompt).toContain("Phred encoding");
    expect(fastqc.questions[0].solution).toContain("Sanger / Illumina 1.9");

    expect(cutadapt.toolRepo).toBe("cutadapt");
    expect(cutadapt.toolVersion).toBe("4.9+galaxy1");
    expect(cutadapt.outputParser).toBe("cutadapt_report");
    expect(cutadapt.settings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          labelPath: ["Read 1 Adapters", "1: 3' (End) Adapters", "Custom 3' adapter sequence"],
          expectedValue: "CTGTCTCTTATACACATCT",
        }),
        expect.objectContaining({
          labelPath: ["Other Read Trimming Options", "Quality cutoff(s) (R1)"],
          expectedValue: "20",
        }),
        expect.objectContaining({
          labelPath: ["Read Filtering Options", "Minimum length (R1)"],
          expectedValue: "20",
        }),
      ]),
    );
    expect(cutadapt.questions).toHaveLength(1);
    expect(cutadapt.questions[0].solution).toContain("56.8%");
  });

  it("preserves underscores in form labels", () => {
    const md = `---
title: Test
---
# Step
> <hands-on-title>Run PycoQC</hands-on-title>
> 1. {% tool [PycoQC](toolshed.g2.bx.psu.edu/repos/iuc/pycoqc/pycoqc/2.5.2+galaxy0) %} with:
>    - {% icon param-files %} *"A sequencing_summary file"*: \`sequencing_summary.txt\`
{: .hands_on}
`;
    const spec = parseGtnTutorialMarkdown(md, { topic: "t", tutorial: "u", gtnCommit: "abc" });
    expect(spec.steps[0].inputs[0].labelPath).toEqual(["A sequencing_summary file"]);
  });

  it("parses multi-tool microbiome tutorials with Kraken2 confidence settings", () => {
    const md = `---
layout: tutorial_hands_on
title: Taxonomic Profiling
level: Introductory
---

## Classification

> <hands-on-title>Classify reads with Kraken2</hands-on-title>
>
> 1. {% tool [Kraken2](toolshed.g2.bx.psu.edu/repos/iuc/kraken2/kraken2/2.1.3+galaxy1) %} with the following parameters:
>    - {% icon param-file %} *"Single or paired reads"*: \`reads.fastq\`
>    - *"Confidence"*: \`0.1\`
>    - *"Select a Kraken2 database"*: \`PlusPF\`
> 2. {% tool [Bracken](toolshed.g2.bx.psu.edu/repos/iuc/bracken/est_abundance/3.0+galaxy0) %} with the following parameters:
>    - {% icon param-file %} *"Kraken report file"*: \`Kraken2 report\`
>
{: .hands_on}
`;
    const taxSpec = parseGtnTutorialMarkdown(md, {
      topic: "microbiome",
      tutorial: "taxonomic-profiling",
      gtnCommit: "fixture",
    });
    const kraken = taxSpec.steps.find((s) => s.toolRepo === "kraken2");
    expect(kraken).toBeDefined();
    expect(kraken!.outputParser).toBe("kraken2_report");
    expect(
      kraken!.settings.some((s) => s.labelPath.includes("Confidence") && s.expectedValue === "0.1"),
    ).toBe(true);
    expect(taxSpec.steps.some((s) => s.toolRepo === "bracken")).toBe(true);
  });
});

describe("parsers", () => {
  it("parses FastQC fastqc_data.txt", () => {
    const m = parseFastqcData(SAMPLE_FASTQC_DATA);
    expect(m).not.toBeNull();
    expect(m!.totalSequences).toBe(41430);
    expect(m!.sequenceLength).toBe("35-296");
    expect(m!.percentGc).toBe(52);
    expect(m!.encoding).toBe("Sanger / Illumina 1.9");
    expect(m!.modules["Per base sequence quality"]).toBe("fail");
    expect(m!.passCount).toBe(2);
    expect(m!.warnCount).toBe(1);
    expect(m!.failCount).toBe(1);
    expect(summarizeMetrics(m!)).toContain("2 PASS / 1 WARN / 1 FAIL");
  });

  it("parses single-end and paired-end Cutadapt reports", () => {
    const single = parseCutadaptReport(SAMPLE_CUTADAPT_SINGLE);
    expect(single).not.toBeNull();
    expect(single!.paired).toBe(false);
    expect(single!.totalReadsOrPairs).toBe(41430);
    expect(single!.readsWithAdaptersPercent).toBe(56.8);
    expect(single!.qualityTrimmedPercent).toBe(35.1);
    expect(single!.tooShortPercent).toBe(0);

    const paired = parseCutadaptReport(SAMPLE_CUTADAPT_PAIRED);
    expect(paired).not.toBeNull();
    expect(paired!.paired).toBe(true);
    expect(paired!.totalReadsOrPairs).toBe(100000);
    expect(paired!.read1WithAdapterPercent).toBe(5.4);
    expect(paired!.read2WithAdapterPercent).toBe(6.1);
    expect(paired!.tooShortPercent).toBe(1.4);
    expect(paired!.writtenPercent).toBe(98.6);
  });

  it("parses 6-column Kraken2/Bracken reports", () => {
    const m = parseKraken2Report(SAMPLE_KRAKEN2_REPORT);
    expect(m).not.toBeNull();
    expect(m!.unclassifiedPercent).toBe(41.2);
    expect(m!.classifiedPercent).toBe(58.8);
    expect(m!.topDomains[0]).toMatchObject({ name: "Bacteria", percent: 52.1 });
    expect(m!.topGenera[0]).toMatchObject({ name: "Pseudomonas", percent: 18.4 });
    expect(m!.topSpecies[0]).toMatchObject({ name: "Pseudomonas putida", percent: 6.2 });
    expect(summarizeMetrics(m!)).toContain("41.2% unclassified");
  });

  it("returns null on HTML or unrecognized text", () => {
    expect(parseFastqcData("<html><body>FastQC Report</body></html>")).toBeNull();
    expect(parseCutadaptReport("<html>not a report</html>")).toBeNull();
    expect(parseKraken2Report("plain text")).toBeNull();
  });
});

describe("checker", () => {
  const baseLesson: LessonSpec = {
    ...parseGtnTutorialMarkdown(SAMPLE_QC_TUTORIAL, {
      topic: "sequence-analysis",
      tutorial: "quality-control",
      gtnCommit: "d3c1b5f7fae7",
    }),
    reviewed: true,
    reviewedBy: "Frederick Tan",
  };
  baseLesson.steps[1].upstreamStepIds = [baseLesson.steps[0].id];
  baseLesson.steps[2].upstreamStepIds = [baseLesson.steps[0].id];
  baseLesson.steps[2].allowedAlternativeRepos = ["fastp"];

  it("reconstructs nested paths and handles Galaxy section.name + repeat prefixes", () => {
    const params: GalaxyJobParametersDisplay = {
      parameters: [
        { text: "Single-end or Paired-end reads?", depth: 1, value: "single" },
        { text: "adapter_options", depth: 1 },
        { text: "3' (End) Adapters", depth: 2 },
        { text: "Source", depth: 3, value: "user" },
        { text: "Custom 3' adapter sequence", depth: 3, value: "CTGTCTCTTATACACATCT" },
        { text: "filter_options", depth: 1 },
        { text: "Quality cutoff(s) (R1)", depth: 2, value: "20.0" },
        { text: "Minimum length (R1)", depth: 2, value: "20" },
        { text: "Additional outputs to generate", depth: 1, value: "Report" },
      ],
    };
    const flat = buildParameterPaths(params.parameters);

    const adapterVerdict = matchSetting(
      {
        labelPath: ["Read 1 Adapters", "1: 3' (End) Adapters", "Custom 3' adapter sequence"],
        expectedValue: "CTGTCTCTTATACACATCT",
        importance: "required",
      },
      flat,
    );
    expect(adapterVerdict.status).toBe("matched");

    const cutoffVerdict = matchSetting(
      {
        labelPath: ["Other Read Trimming Options", "Quality cutoff(s) (R1)"],
        expectedValue: "20",
        importance: "required",
      },
      flat,
    );
    expect(cutoffVerdict.status).toBe("matched");

    const drifted = matchSetting(
      {
        labelPath: ["Renamed Option That Does Not Exist"],
        expectedValue: "Yes",
        importance: "required",
      },
      flat,
    );
    expect(drifted.status).toBe("not_checkable");
  });

  it("checks a matching Cutadapt step, version drift note, lineage, and report metrics", async () => {
    const client = makeMockGalaxyClient({
      datasets: {
        ds_cut: {
          id: "ds_cut",
          hid: 4,
          name: "Cutadapt Read 1 Output",
          state: "ok",
          extension: "fastqsanger.gz",
          creating_job: "job_cut",
        },
      },
      jobs: {
        job_cut: {
          id: "job_cut",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.10+galaxy0",
          state: "ok",
          inputs: { input_1: { id: "ds_reads", src: "hda" } },
          outputs: {
            out1: { id: "ds_cut", src: "hda" },
            report: { id: "ds_cut_report", src: "hda" },
          },
        },
      },
      params: {
        job_cut: {
          parameters: [
            { text: "Single-end or Paired-end reads?", depth: 1, value: "single" },
            { text: "r1", depth: 2 },
            { text: "Source", depth: 4, value: "user" },
            { text: "Custom 3' adapter sequence", depth: 5, value: "CTGTCTCTTATACACATCT" },
            { text: "other_trimming_options", depth: 1 },
            { text: "Quality cutoff(s) (R1)", depth: 2, value: "20" },
            { text: "filter_options", depth: 1 },
            { text: "Minimum length (R1)", depth: 2, value: "20" },
            { text: "Additional outputs to generate", depth: 1, value: "Report" },
          ],
        },
      },
      texts: { ds_cut_report: SAMPLE_CUTADAPT_SINGLE },
      form: CUTADAPT_FORM,
    });

    const verdict = await checkLessonStep(client, baseLesson, baseLesson.steps[2].id, "ds_cut", {
      [baseLesson.steps[0].id]: "ds_reads",
    });

    expect(verdict.status).toBe("matched");
    expect(verdict.notes.some((n) => n.includes("4.9+galaxy1") && n.includes("4.10+galaxy0"))).toBe(
      true,
    );
    expect(verdict.outputMetrics).toMatchObject({
      kind: "cutadapt_report",
      readsWithAdaptersPercent: 56.8,
      qualityTrimmedPercent: 35.1,
    });
    expect(verdict.questions).toHaveLength(1);
  });

  it("flags parameter differences cleanly without blaming unrelated settings", async () => {
    const client = makeMockGalaxyClient({
      datasets: {
        ds_cut: {
          id: "ds_cut",
          hid: 4,
          name: "Cutadapt Read 1 Output",
          state: "ok",
          creating_job: "job_cut",
        },
      },
      jobs: {
        job_cut: {
          id: "job_cut",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
          state: "ok",
        },
      },
      params: {
        job_cut: {
          parameters: [
            { text: "Single-end or Paired-end reads?", depth: 1, value: "single" },
            { text: "r1", depth: 2 },
            { text: "Source", depth: 4, value: "user" },
            { text: "Custom 3' adapter sequence", depth: 5, value: "CTGTCTCTTATACACATCT" },
            { text: "other_trimming_options", depth: 1 },
            { text: "Quality cutoff(s) (R1)", depth: 2, value: "30" },
            { text: "filter_options", depth: 1 },
            { text: "Minimum length (R1)", depth: 2, value: "20" },
            { text: "Additional outputs to generate", depth: 1, value: "Report" },
          ],
        },
      },
    });

    const verdict = await checkLessonStep(client, baseLesson, baseLesson.steps[2].id, "ds_cut");
    expect(verdict.status).toBe("differs");
    const diff = verdict.criteria.find((c) => c.status === "differs");
    expect(diff).toMatchObject({
      kind: "setting",
      expected: "20",
      actual: "30",
    });
  });

  describe("reading the tool form", () => {
    const cutadaptParams = (layout: string, cutoff = "20") => ({
      parameters: [
        { text: "Single-end or Paired-end reads?", depth: 1, value: layout },
        { text: "other_trimming_options", depth: 1 },
        { text: "Quality cutoff(s) (R1)", depth: 2, value: cutoff },
      ],
    });
    const check = (layout: string, form?: GalaxyToolInput[], getTool?: () => Promise<never>) => {
      const client = makeMockGalaxyClient({
        datasets: { ds: { id: "ds", name: "Trimmed", state: "ok", creating_job: "job" } },
        jobs: {
          job: { id: "job", tool_id: baseLesson.steps[2].toolId!, state: "ok" },
        },
        params: { job: cutadaptParams(layout) },
        form,
      });
      if (getTool) client.getTool = getTool;
      return checkLessonStep(client, baseLesson, baseLesson.steps[2].id, "ds");
    };

    it("matches a conditional's case value to the label the tutorial quotes", async () => {
      expect((await check("single", CUTADAPT_FORM)).status).toBe("matched");
      const wrong = await check("paired", CUTADAPT_FORM);
      expect(wrong.status).toBe("differs");
      expect(wrong.criteria.find((c) => c.status === "differs")).toMatchObject({
        expected: "Single-end",
        actual: "paired",
      });
    });

    it("neither passes nor fails an unexplained value when the form is missing or throws", async () => {
      const boom = async () => {
        throw new Error("403");
      };
      for (const layout of ["single", "paired"]) {
        expect((await check(layout)).status).toBe("not_checkable");
        expect((await check(layout, undefined, boom)).status).toBe("not_checkable");
      }
    });
  });

  describe("two settings with one label when the form is missing", () => {
    const check = async (first: string, second: string) => {
      const step: LessonSpec["steps"][number] = {
        ...baseLesson.steps[2],
        upstreamStepIds: [],
        settings: [
          { labelPath: ["Minimum length"], expectedValue: "20", importance: "notable" },
          ...["Plot 1", "Plot 2"].map((plot) => ({
            labelPath: [plot, "Line style"],
            expectedValue: "dashed",
            importance: "notable" as const,
          })),
        ],
      };
      const client = makeMockGalaxyClient({
        datasets: { ds: { id: "ds", name: "Trimmed", state: "ok", creating_job: "job" } },
        jobs: { job: { id: "job", tool_id: step.toolId!, state: "ok" } },
        params: {
          job: {
            parameters: [
              { text: "Minimum length", depth: 1, value: "20" },
              { text: "Line style", depth: 2, value: first },
              { text: "Line style", depth: 2, value: second },
            ],
          },
        },
      });
      return checkLessonStep(client, { ...baseLesson, steps: [step] }, step.id, "ds");
    };

    it("does not pass a step when only one of them has its value", async () => {
      for (const values of [
        ["dashed", "dotted"],
        ["dotted", "dashed"],
      ]) {
        const verdict = await check(values[0], values[1]);
        expect(verdict.status).toBe("not_checkable");
        expect(verdict.criteria.some((c) => c.status === "differs")).toBe(false);
      }
    });

    it("still passes a step when both have it", async () => {
      expect((await check("dashed", "dashed")).status).toBe("matched");
    });
  });

  it("finds FastQC sibling text output when learner links the HTML dataset", async () => {
    const client = makeMockGalaxyClient({
      datasets: {
        ds_fqc_html: {
          id: "ds_fqc_html",
          hid: 2,
          name: "FastQC on data 1: Webpage",
          state: "ok",
          extension: "html",
          creating_job: "job_fqc",
        },
      },
      jobs: {
        job_fqc: {
          id: "job_fqc",
          tool_id: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.73+galaxy0",
          state: "ok",
          outputs: {
            html_file: { id: "ds_fqc_html", src: "hda" },
            text_file: { id: "ds_fqc_txt", src: "hda" },
          },
        },
      },
      texts: { ds_fqc_txt: SAMPLE_FASTQC_DATA },
    });

    const verdict = await checkLessonStep(
      client,
      baseLesson,
      baseLesson.steps[1].id,
      "ds_fqc_html",
    );
    expect(verdict.status).toBe("matched");
    expect(verdict.outputMetrics).toMatchObject({
      kind: "fastqc_data",
      totalSequences: 41430,
      failCount: 1,
    });
  });

  it("reports failed_job when the linked dataset or creating job errored", async () => {
    const client = makeMockGalaxyClient({
      datasets: {
        ds_err: {
          id: "ds_err",
          hid: 5,
          name: "Failed Cutadapt",
          state: "error",
          creating_job: "job_err",
        },
      },
    });
    const verdict = await checkLessonStep(client, baseLesson, baseLesson.steps[2].id, "ds_err");
    expect(verdict.status).toBe("failed_job");
    expect(verdict.jobId).toBe("job_err");
  });

  it("suggests step links on a messy history with retries and detours, and builds condensed Markdown", async () => {
    const client = makeMockGalaxyClient({
      contents: [
        {
          id: "ds_1",
          hid: 1,
          name: "Reads.fastq.gz",
          state: "ok",
          extension: "fastqsanger.gz",
          creating_job: "j_up",
        },
        {
          id: "ds_2",
          hid: 2,
          name: "FastQC old",
          state: "ok",
          extension: "txt",
          deleted: true,
          creating_job: "j_f1",
        },
        {
          id: "ds_3",
          hid: 3,
          name: "Random detour",
          state: "ok",
          extension: "tabular",
          creating_job: "j_detour",
        },
        {
          id: "ds_4",
          hid: 4,
          name: "FastQC webpage",
          state: "ok",
          extension: "html",
          creating_job: "j_f2",
        },
        {
          id: "ds_5",
          hid: 5,
          name: "FastQC raw",
          state: "ok",
          extension: "txt",
          creating_job: "j_f2",
        },
        {
          id: "ds_6",
          hid: 6,
          name: "Cutadapt failed",
          state: "error",
          extension: "fastqsanger.gz",
          creating_job: "j_c1",
        },
        {
          id: "ds_7",
          hid: 7,
          name: "Cutadapt trimmed",
          state: "ok",
          extension: "fastqsanger.gz",
          creating_job: "j_c2",
        },
      ],
      jobs: {
        j_up: { id: "j_up", tool_id: "__DATA_FETCH__", state: "ok" },
        j_f1: {
          id: "j_f1",
          tool_id: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.73+galaxy0",
          state: "ok",
        },
        j_detour: { id: "j_detour", tool_id: "Filter1", state: "ok" },
        j_f2: {
          id: "j_f2",
          tool_id: "toolshed.g2.bx.psu.edu/repos/devteam/fastqc/fastqc/0.73+galaxy0",
          state: "ok",
          inputs: { input_file: { id: "ds_1", src: "hda" } },
        },
        j_c1: {
          id: "j_c1",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
          state: "error",
        },
        j_c2: {
          id: "j_c2",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
          state: "ok",
          inputs: { input_1: { id: "ds_1", src: "hda" } },
        },
      },
    });

    const suggestions = await suggestStepLinks(client, baseLesson, "hist_1", {
      [baseLesson.steps[0].id]: "ds_1",
    });

    expect(suggestions).toHaveLength(2);
    expect(suggestions[0]).toMatchObject({
      stepId: baseLesson.steps[1].id,
      datasetId: "ds_5",
      confidence: "high",
    });
    expect(suggestions[1]).toMatchObject({
      stepId: baseLesson.steps[2].id,
      datasetId: "ds_7",
      confidence: "high",
    });

    const links: Record<string, StepLink> = {
      [baseLesson.steps[0].id]: {
        stepId: baseLesson.steps[0].id,
        datasetId: "ds_1",
        datasetHid: 1,
        datasetName: "Reads.fastq.gz",
        linkedAt: "2026-12-05T00:00:00Z",
      },
    };
    const rows = buildCondensedHistory(baseLesson, links, {});
    const md = formatCondensedHistoryMarkdown(baseLesson, rows);
    expect(md).toContain("## Lesson Progress: Quality Control");
    expect(md).toContain("HID 1: Reads.fastq.gz");
    expect(md).toContain("| unlinked |");
  });

  describe("suggesting links when one tool is used in several steps", () => {
    const FILTER = "toolshed.g2.bx.psu.edu/repos/iuc/scanpy_filter/scanpy_filter/1.10.2+galaxy3";
    const filterForm: GalaxyToolInput[] = [
      { type: "data", name: "adata", label: "Annotated data matrix" },
      {
        type: "conditional",
        name: "method",
        test_param: {
          type: "select",
          name: "method",
          label: "Method used for filtering",
          options: [
            ["Filter cell outliers", "pp.filter_cells", true],
            ["Filter genes", "pp.filter_genes", false],
          ],
        },
        cases: [
          {
            value: "pp.filter_cells",
            inputs: [{ type: "integer", name: "min", label: "Minimum number" }],
          },
          {
            value: "pp.filter_genes",
            inputs: [{ type: "integer", name: "min", label: "Minimum number" }],
          },
        ],
      },
    ];

    const step = (
      index: number,
      settings: [string[], string][],
      upstreamStepIds: string[] = [],
    ): LessonSpec["steps"][number] => ({
      id: `step-${index}`,
      index,
      section: "Filtering",
      title: `Filter ${index}`,
      kind: "tool",
      toolName: "Scanpy filter",
      toolId: FILTER,
      toolRepo: "scanpy_filter",
      inputs: [],
      settings: settings.map(([labelPath, expectedValue]) => ({
        labelPath,
        expectedValue,
        importance: "notable",
      })),
      upstreamStepIds,
      outputParser: "generic",
      questions: [],
    });
    const lessonOf = (...steps: LessonSpec["steps"]): LessonSpec => ({ ...baseLesson, steps });

    const METHOD = ["Method used for filtering"];
    const MINIMUM = ["Method used for filtering", "Minimum number"];
    const cells = (min: string): [string[], string][] => [
      [METHOD, "Filter cell outliers"],
      [MINIMUM, min],
    ];
    const genes = (min: string): [string[], string][] => [
      [METHOD, "Filter genes"],
      [MINIMUM, min],
    ];

    /** One output per run, in history order; `from` is the dataset the run used. */
    const historyOf = (
      runs: { id: string; method: string; min: string; from?: string; tool?: string }[],
      withParams = true,
    ) =>
      makeMockGalaxyClient({
        form: filterForm,
        contents: runs.map((r, i) => ({
          id: `ds_${r.id}`,
          hid: i + 2,
          name: `Scanpy filter on data ${i + 1}`,
          state: "ok",
          extension: "h5ad",
          creating_job: r.id,
        })),
        jobs: Object.fromEntries(
          runs.map((r) => [
            r.id,
            {
              id: r.id,
              tool_id: r.tool ?? FILTER,
              state: "ok",
              inputs: { adata: { id: r.from ?? "ds_raw", src: "hda" } },
            },
          ]),
        ),
        params: withParams
          ? Object.fromEntries(
              runs.map((r) => [
                r.id,
                {
                  parameters: [
                    { text: "Annotated data matrix", depth: 1, value: "1: pbmc3k.h5ad" },
                    { text: "Method used for filtering", depth: 1, value: r.method },
                    { text: "Minimum number", depth: 2, value: r.min },
                  ],
                },
              ]),
            )
          : {},
      });

    const linksFor = async (
      client: GalaxyReadClient,
      lesson: LessonSpec,
      existing?: Record<string, string>,
    ) =>
      Object.fromEntries(
        (await suggestStepLinks(client, lesson, "hist_1", existing)).map((s) => [
          s.stepId,
          s.datasetId,
        ]),
      );

    it("tells runs apart by their settings, even when they were run out of order", async () => {
      const client = historyOf([
        { id: "g", method: "pp.filter_genes", min: "3" },
        { id: "c", method: "pp.filter_cells", min: "200" },
      ]);
      expect(await linksFor(client, lessonOf(step(1, cells("200")), step(2, genes("3"))))).toEqual({
        "step-1": "ds_c",
        "step-2": "ds_g",
      });
    });

    it("links a run with a wrong setting to the step nothing else fits, and says so", async () => {
      const client = historyOf([
        { id: "wrong", method: "pp.filter_cells", min: "999" },
        { id: "g", method: "pp.filter_genes", min: "3" },
      ]);
      const suggestions = await suggestStepLinks(
        client,
        lessonOf(step(1, cells("200")), step(2, genes("3"))),
        "hist_1",
      );
      expect(suggestions.map((s) => [s.stepId, s.datasetId])).toEqual([
        ["step-1", "ds_wrong"],
        ["step-2", "ds_g"],
      ]);
      expect(suggestions[0].reason).toContain("settings that differ: 1");
      expect(suggestions[1].reason).not.toContain("differ");
    });

    it("prefers the retry that fixed a mistake, and the newest of equal retries", async () => {
      const lesson = lessonOf(step(1, cells("200")));
      const fixedThenBroken = historyOf([
        { id: "good", method: "pp.filter_cells", min: "200" },
        { id: "bad", method: "pp.filter_cells", min: "20" },
      ]);
      expect(await linksFor(fixedThenBroken, lesson)).toEqual({ "step-1": "ds_good" });
      const same = historyOf([
        { id: "old", method: "pp.filter_cells", min: "200" },
        { id: "new", method: "pp.filter_cells", min: "200" },
      ]);
      expect(await linksFor(same, lesson)).toEqual({ "step-1": "ds_new" });
    });

    it("does not offer a spare attempt at one step to a step that was never run", async () => {
      const lesson = lessonOf(step(1, cells("200")), step(2, genes("3")));
      const attempts = [
        { id: "bad", method: "pp.filter_cells", min: "20" },
        { id: "good", method: "pp.filter_cells", min: "200" },
      ];
      expect(await linksFor(historyOf(attempts), lesson)).toEqual({ "step-1": "ds_good" });
      expect(await linksFor(historyOf([...attempts].reverse()), lesson)).toEqual({
        "step-1": "ds_good",
      });
    });

    it("gives a step its own flawed run instead of a spare attempt at another step", async () => {
      const lesson = lessonOf(step(1, cells("200")), step(2, genes("3")));
      const client = historyOf([
        { id: "bad", method: "pp.filter_cells", min: "20" },
        { id: "good", method: "pp.filter_cells", min: "200" },
        { id: "wrong_genes", method: "pp.filter_genes", min: "30" },
      ]);
      expect(await linksFor(client, lesson)).toEqual({
        "step-1": "ds_good",
        "step-2": "ds_wrong_genes",
      });
    });

    it.each([
      ["fewer settings", [[METHOD, "Filter cell outliers"]] as [string[], string][]],
      ["no settings", []],
    ])("keeps a lone flawed run when another step lists %s", async (_, settings) => {
      const lesson = lessonOf(step(1, settings), step(2, cells("200")));
      const client = historyOf([
        { id: "first", method: "pp.filter_cells", min: "5" },
        { id: "second", method: "pp.filter_cells", min: "20" },
      ]);
      expect(await linksFor(client, lesson)).toEqual({
        "step-1": "ds_first",
        "step-2": "ds_second",
      });
    });

    it("still offers a spare run when nothing shows it contradicts the step", async () => {
      const attempts = [
        { id: "bad", method: "pp.filter_cells", min: "20" },
        { id: "good", method: "pp.filter_cells", min: "200" },
      ];
      const withoutSettings = lessonOf(step(1, cells("200")), step(2, []));
      expect(await linksFor(historyOf(attempts), withoutSettings)).toEqual({
        "step-1": "ds_good",
        "step-2": "ds_bad",
      });
      const unreadable = lessonOf(step(1, cells("200")), step(2, genes("3")));
      expect(await linksFor(historyOf(attempts, false), unreadable)).toEqual({
        "step-1": "ds_bad",
        "step-2": "ds_good",
      });
    });

    it("uses history order only when settings are identical or unreadable", async () => {
      const lesson = lessonOf(step(1, cells("200")), step(2, cells("200")));
      const runs = [
        { id: "first", method: "pp.filter_cells", min: "200" },
        { id: "second", method: "pp.filter_cells", min: "200" },
      ];
      const inOrder = { "step-1": "ds_first", "step-2": "ds_second" };
      expect(await linksFor(historyOf(runs), lesson)).toEqual(inOrder);
      expect(await linksFor(historyOf(runs, false), lesson)).toEqual(inOrder);
    });

    it("follows lineage from an upstream step suggested in the same pass", async () => {
      // Steps 2 and 3 have the same settings; only what they were run on differs.
      const lesson = lessonOf(
        step(1, genes("3")),
        step(2, cells("200"), ["step-1"]),
        step(3, cells("200")),
      );
      const client = historyOf([
        { id: "g", method: "pp.filter_genes", min: "3" },
        { id: "onRaw", method: "pp.filter_cells", min: "200" },
        { id: "onGenes", method: "pp.filter_cells", min: "200", from: "ds_g" },
      ]);
      expect(await linksFor(client, lesson)).toEqual({
        "step-1": "ds_g",
        "step-2": "ds_onGenes",
        "step-3": "ds_onRaw",
      });
    });

    it.each([
      { producer: FILTER, confidence: "high", what: "another output of the linked run" },
      { producer: "__DATA_FETCH__", confidence: "medium", what: "another file of one upload" },
    ])("treats $what as $confidence confidence", async ({ producer, confidence }) => {
      const client = historyOf([
        { id: "c", method: "pp.filter_cells", min: "200", from: "ds_sibling" },
      ]);
      const contents = await client.getHistoryContents("hist_1");
      const jobs = await client.listJobs("hist_1");
      const output = { state: "ok", extension: "h5ad", creating_job: "j_up" };
      client.getHistoryContents = async () => [
        { id: "ds_linked", hid: 0, name: "pbmc3k.h5ad", ...output },
        { id: "ds_sibling", hid: 1, name: "pbmc10k.h5ad", ...output },
        ...contents,
      ];
      client.listJobs = async () => [{ id: "j_up", tool_id: producer, state: "ok" }, ...jobs];

      const suggestions = await suggestStepLinks(
        client,
        lessonOf(step(1, genes("3")), step(2, cells("200"), ["step-1"])),
        "hist_1",
        { "step-1": "ds_linked" },
      );
      expect(suggestions).toMatchObject([{ stepId: "step-2", datasetId: "ds_c", confidence }]);
    });

    describe("placing equal runs by the steps around them", () => {
      const plotStep = (index: number): LessonSpec["steps"][number] => ({
        ...step(index, []),
        title: `Plot ${index}`,
        toolName: "Scanpy plot",
        toolId: "toolshed.g2.bx.psu.edu/repos/iuc/scanpy_plot/scanpy_plot/1.10.2+galaxy3",
        toolRepo: "scanpy_plot",
      });
      const plot = {
        id: "plot",
        method: "",
        min: "",
        tool: "toolshed.g2.bx.psu.edu/repos/iuc/scanpy_plot/scanpy_plot/1.10.2+galaxy3",
      };
      const filter = (id: string, min = "200") => ({ id, method: "pp.filter_cells", min });
      const lesson = lessonOf(step(1, cells("200")), plotStep(2), step(3, cells("200")));

      it("leaves out the step that was skipped, whichever it is", async () => {
        expect(await linksFor(historyOf([plot, filter("a")]), lesson)).toEqual({
          "step-2": "ds_plot",
          "step-3": "ds_a",
        });
        expect(await linksFor(historyOf([filter("a"), plot]), lesson)).toEqual({
          "step-1": "ds_a",
          "step-2": "ds_plot",
        });
      });

      it("goes by a link the learner made", async () => {
        expect(
          await linksFor(historyOf([plot, filter("a")]), lesson, { "step-2": "ds_plot" }),
        ).toEqual({ "step-3": "ds_a" });
      });

      it("goes by a run that only its settings tell apart", async () => {
        const client = historyOf([{ id: "g", method: "pp.filter_genes", min: "3" }, filter("a")]);
        const oneTool = lessonOf(step(1, cells("200")), step(2, genes("3")), step(3, cells("200")));
        expect(await linksFor(client, oneTool)).toEqual({ "step-2": "ds_g", "step-3": "ds_a" });
      });

      describe("a flawed run that fits two steps equally badly", () => {
        const twoFilters = lessonOf(
          step(1, [[MINIMUM, "200"]]),
          plotStep(2),
          step(3, [[MINIMUM, "3"]]),
        );

        it("is a spare attempt when it was made around the step that has a better run", async () => {
          const expected = { "step-1": "ds_good", "step-2": "ds_plot" };
          const [typo, good] = [filter("typo", "20"), filter("good")];
          expect(await linksFor(historyOf([typo, good, plot]), twoFilters)).toEqual(expected);
          expect(await linksFor(historyOf([good, typo, plot]), twoFilters)).toEqual(expected);
        });

        it("is still offered when it was made where the other step belongs", async () => {
          const client = historyOf([filter("good"), plot, filter("typo", "20")]);
          expect(await linksFor(client, twoFilters)).toEqual({
            "step-1": "ds_good",
            "step-2": "ds_plot",
            "step-3": "ds_typo",
          });
        });

        it("is still offered when no other step's run shows where it was made", async () => {
          const client = historyOf([filter("good"), filter("typo", "20")]);
          expect(await linksFor(client, twoFilters)).toEqual({
            "step-1": "ds_good",
            "step-3": "ds_typo",
          });
        });

        it("is still offered when the other step has no better run", async () => {
          const client = historyOf([filter("first", "20"), filter("second", "30"), plot]);
          expect(await linksFor(client, twoFilters)).toEqual({
            "step-1": "ds_first",
            "step-2": "ds_plot",
            "step-3": "ds_second",
          });
        });
      });

      describe("a failed attempt and a step whose settings say nothing about it", () => {
        const silent = lessonOf(step(1, []), plotStep(2), step(3, cells("200")));
        const [typo, good] = [filter("typo", "20"), filter("good")];

        it.each([
          ["typo first", [typo, good]],
          ["good run first", [good, typo]],
        ])("is a spare attempt when made around the good run: %s", async (_, attempts) => {
          expect(await linksFor(historyOf([plot, ...attempts]), silent)).toEqual({
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
        });

        it("is still offered when it was made where that step belongs", async () => {
          expect(await linksFor(historyOf([typo, plot, good]), silent)).toEqual({
            "step-1": "ds_typo",
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
        });

        it("is still offered when it is no failed attempt at the other step", async () => {
          expect(await linksFor(historyOf([plot, filter("again"), good]), silent)).toEqual({
            "step-1": "ds_again",
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
        });

        it("is still offered when its settings cannot be read", async () => {
          const client = historyOf([plot, typo, good]);
          const read = client.getJobParametersDisplay;
          client.getJobParametersDisplay = async (id) => {
            if (id === "typo") throw new Error("403");
            return read(id);
          };
          expect(await linksFor(client, silent)).toEqual({
            "step-1": "ds_typo",
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
        });
      });

      describe("a good run and a failed attempt when two steps have the same settings", () => {
        const [typo, good] = [filter("typo", "20"), filter("good")];

        it.each([
          ["typo first", [typo, good]],
          ["good run first", [good, typo]],
        ])("gives the good run to the step done at that point: %s", async (_, attempts) => {
          expect(await linksFor(historyOf([plot, ...attempts]), lesson)).toEqual({
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
          expect(await linksFor(historyOf([...attempts, plot]), lesson)).toEqual({
            "step-1": "ds_good",
            "step-2": "ds_plot",
          });
        });

        it("still offers the flawed run when it is that step's only one", async () => {
          expect(await linksFor(historyOf([typo, plot, good]), lesson)).toEqual({
            "step-1": "ds_typo",
            "step-2": "ds_plot",
            "step-3": "ds_good",
          });
          expect(await linksFor(historyOf([good, plot, typo]), lesson)).toEqual({
            "step-1": "ds_good",
            "step-2": "ds_plot",
            "step-3": "ds_typo",
          });
        });
      });

      it("lets settings and inputs outweigh the order", async () => {
        const redone = historyOf([filter("typo", "20"), plot, filter("fixed")]);
        expect(await linksFor(redone, lessonOf(step(1, cells("200")), plotStep(2)))).toEqual({
          "step-1": "ds_fixed",
          "step-2": "ds_plot",
        });
        const late = historyOf([plot, { ...filter("a"), from: "ds_raw" }]);
        const fromUpload = lessonOf(
          { ...step(1, []), id: "upload", kind: "upload" },
          step(2, cells("200"), ["upload"]),
          plotStep(3),
          step(4, cells("200")),
        );
        expect(await linksFor(late, fromUpload, { upload: "ds_raw" })).toEqual({
          "step-2": "ds_a",
          "step-3": "ds_plot",
        });
      });
    });

    describe("when one repo holds several tools", () => {
      const inSuite = (tool: string, version = "9.5+galaxy0") =>
        `toolshed.g2.bx.psu.edu/repos/bgruening/text_processing/${tool}/${version}`;
      const suiteStep = (index: number, tool: string): LessonSpec["steps"][number] => ({
        ...step(index, []),
        toolName: "Text processing",
        toolId: inSuite(tool),
        toolRepo: "text_processing",
      });
      const run = (id: string, tool: string) => ({ id, method: "", min: "", tool });
      const lesson = lessonOf(suiteStep(1, "tp_sed_tool"), suiteStep(2, "tp_awk_tool"));

      it("does not offer a run of another step's tool", async () => {
        const client = historyOf([
          run("first", inSuite("tp_awk_tool")),
          run("retry", inSuite("tp_awk_tool")),
        ]);
        expect(await linksFor(client, lesson)).toEqual({ "step-2": "ds_retry" });
      });

      it("still goes by the repo for another version or a tool the lesson never names", async () => {
        const client = historyOf([
          run("renamed", inSuite("tp_replace_in_line", "1.1.2")),
          run("awk", inSuite("tp_awk_tool", "1.1.2")),
        ]);
        expect(await linksFor(client, lesson)).toEqual({
          "step-1": "ds_renamed",
          "step-2": "ds_awk",
        });
      });

      it("accepts any tool of a repo the instructor allows", async () => {
        const sed = {
          ...suiteStep(1, "tp_sed_tool"),
          allowedAlternativeRepos: ["text_processing"],
        };
        const client = historyOf([run("awk", inSuite("tp_awk_tool"))]);
        expect(
          await linksFor(client, lessonOf(sed, suiteStep(2, "tp_awk_tool")), {
            "step-2": "ds_elsewhere",
          }),
        ).toEqual({ "step-1": "ds_awk" });
      });
    });

    describe("when settings and order leave two steps open", () => {
      const at = (version: string) => FILTER.replace("1.10.2+galaxy3", version);
      const pinned = (index: number, version: string) => ({
        ...step(index, cells("200")),
        toolId: at(version),
        toolVersion: version,
      });
      const reading = (index: number, description: string) => ({
        ...step(index, cells("200")),
        inputs: [{ labelPath: ["Annotated data matrix"], description, isCollection: false }],
      });
      const cellsRun = (id: string, tool = FILTER) => ({
        id,
        method: "pp.filter_cells",
        min: "200",
        tool,
      });
      const twoVersions = lessonOf(pinned(1, "1.9.6+galaxy1"), pinned(2, "1.10.2+galaxy3"));

      it("goes by the pinned tool version when the learner ran more than one", async () => {
        const typo = { ...cellsRun("typo", at("1.9.6+galaxy1")), min: "20" };
        for (const runs of [
          [typo, cellsRun("good")],
          [cellsRun("good"), typo],
        ]) {
          expect(await linksFor(historyOf(runs), twoVersions)).toMatchObject({
            "step-2": "ds_good",
          });
        }
      });

      it("ignores the version when the learner ran the same one throughout", async () => {
        expect(await linksFor(historyOf([cellsRun("a")]), twoVersions)).toEqual({
          "step-1": "ds_a",
        });
      });

      it("goes by the dataset the tutorial names for an input", async () => {
        const lesson = lessonOf(
          reading(1, "`pbmc3k` (Input dataset)"),
          reading(2, "`pbmc3k.h5ad` (output of **Import Anndata**)"),
        );
        expect(await linksFor(historyOf([cellsRun("a")]), lesson)).toEqual({ "step-2": "ds_a" });
      });

      it("gives the good run, not the failed attempt, to the step the clues point at", async () => {
        const lesson = lessonOf(reading(1, "`raw counts`"), reading(2, "`pbmc3k.h5ad`"));
        const typo = { ...cellsRun("typo"), min: "20" };
        for (const runs of [
          [typo, cellsRun("good")],
          [cellsRun("good"), typo],
        ]) {
          expect(await linksFor(historyOf(runs), lesson)).toMatchObject({ "step-2": "ds_good" });
        }
      });

      it("puts order first, as learners may use another dataset", async () => {
        const genesStep = step(2, genes("3"));
        const lesson = lessonOf(reading(1, "`raw counts`"), genesStep, reading(3, "`pbmc3k.h5ad`"));
        const client = historyOf([cellsRun("a"), { id: "g", method: "pp.filter_genes", min: "3" }]);
        expect(await linksFor(client, lesson)).toEqual({ "step-1": "ds_a", "step-2": "ds_g" });
      });

      it("keeps two good runs in order when neither clue tells them apart", async () => {
        const client = historyOf([cellsRun("a"), cellsRun("b")]);
        expect(await linksFor(client, twoVersions)).toEqual({
          "step-1": "ds_a",
          "step-2": "ds_b",
        });
      });
    });

    it("never offers one run for two steps, or a run the learner already linked", async () => {
      const lesson = lessonOf(step(1, cells("200")), step(2, genes("3")));
      const client = historyOf([{ id: "g", method: "pp.filter_genes", min: "3" }]);
      expect(await linksFor(client, lesson)).toEqual({ "step-2": "ds_g" });
      expect(await linksFor(client, lesson, { "step-2": "ds_g" })).toEqual({});
    });

    it("does not read parameters when only one run could be meant", async () => {
      const client = historyOf([{ id: "c", method: "pp.filter_cells", min: "200" }]);
      expect(await linksFor(client, lessonOf(step(1, cells("200"))))).toEqual({ "step-1": "ds_c" });
      expect(client.getJobParametersDisplay).not.toHaveBeenCalled();
    });
  });

  it("rejects unfinished jobs, ambiguous R1/R2 leaves, substring traps, and uncheckable required settings", async () => {
    const cutadaptStep = baseLesson.steps.find((s) => s.toolRepo === "cutadapt")!;
    const strictLesson: LessonSpec = {
      ...baseLesson,
      steps: baseLesson.steps.map((s) =>
        s.id === cutadaptStep.id
          ? {
              ...s,
              settings: [
                {
                  labelPath: ["Filter Options", "Layout"],
                  expectedValue: "paired",
                  importance: "required",
                },
              ],
            }
          : s,
      ),
    };

    // 1. Unfinished job (queued/running) must be not_checkable, never matched.
    const runningClient = makeMockGalaxyClient({
      datasets: {
        ds_run: {
          id: "ds_run",
          hid: 2,
          name: "Running",
          state: "running",
          creating_job: "job_run",
        },
      },
      jobs: {
        job_run: {
          id: "job_run",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
          state: "running",
        },
      },
    });
    const runningVerdict = await checkLessonStep(
      runningClient,
      strictLesson,
      cutadaptStep.id,
      "ds_run",
    );
    expect(runningVerdict.status).toBe("not_checkable");

    // 2. Substring trap: "paired" must NOT match "unpaired".
    const flatUnpaired = buildParameterPaths([{ text: "Layout", depth: 1, value: "unpaired" }]);
    const subVerdict = matchSetting(
      { labelPath: ["Filter Options", "Layout"], expectedValue: "paired", importance: "required" },
      flatUnpaired,
    );
    expect(subVerdict.status).toBe("differs");

    // 3. Ambiguous R1/R2 leaves must return not_checkable instead of cherry-picking R2.
    const flatAmbiguous = buildParameterPaths([
      { text: "r1", depth: 1, value: null },
      { text: "Adapter", depth: 2, value: "WRONG_R1" },
      { text: "r2", depth: 1, value: null },
      { text: "Adapter", depth: 2, value: "EXPECTED_SEQ" },
    ]);
    const ambigVerdict = matchSetting(
      { labelPath: ["Read 1", "Adapter"], expectedValue: "EXPECTED_SEQ", importance: "required" },
      flatAmbiguous,
    );
    expect(ambigVerdict.status).toBe("not_checkable");

    // 4. Required setting missing from job parameters must roll up to not_checkable, not matched.
    const driftedClient = makeMockGalaxyClient({
      datasets: {
        ds_ok: { id: "ds_ok", hid: 3, name: "Trimmed", state: "ok", creating_job: "job_ok" },
      },
      jobs: {
        job_ok: {
          id: "job_ok",
          tool_id: "toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1",
          state: "ok",
        },
      },
      params: { job_ok: { parameters: [] } },
    });
    const driftedVerdict = await checkLessonStep(
      driftedClient,
      strictLesson,
      cutadaptStep.id,
      "ds_ok",
    );
    expect(driftedVerdict.status).toBe("not_checkable");
  });
});
