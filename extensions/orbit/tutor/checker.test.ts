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
