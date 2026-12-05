import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildTutorSystemPrompt,
  createGalaxyReadClient,
  htmlToMarkdown,
  parseGtnTutorialMarkdown,
  registerTutorExtension,
  searchGalaxyGtnIndex,
  validateAndRenderTutorCitations,
  validateTutorReply,
  type GalaxyDatasetDetails,
  type GalaxyJobParametersDisplay,
  type GalaxyJobSummary,
  type GalaxyReadClient,
  type TutorGtnResult,
} from "./index";

const SAMPLE_TUTORIAL = `---
title: Quality Control
---
# Upload
> <hands-on-title>Data upload</hands-on-title>
> 1. Import \`reads.fastq.gz\` from Zenodo
>    https://zenodo.org/record/1/files/reads.fastq.gz
{: .hands_on}

# Trim
> <hands-on-title>Trim reads</hands-on-title>
> 1. {% tool [Cutadapt](toolshed.g2.bx.psu.edu/repos/lparsons/cutadapt/cutadapt/4.9+galaxy1) %} with:
>    - *"Quality cutoff(s) (R1)"*: \`20\`
{: .hands_on}
`;

function makeMockGalaxyClient(fixtures: {
  datasets?: Record<string, GalaxyDatasetDetails>;
  jobs?: Record<string, GalaxyJobSummary>;
  params?: Record<string, GalaxyJobParametersDisplay>;
}): GalaxyReadClient {
  return {
    getHistoryContents: vi.fn(async () => []),
    getDataset: vi.fn(async (id: string) => {
      const ds = fixtures.datasets?.[id];
      if (!ds) throw new Error(`Dataset not found: ${id}`);
      return ds;
    }),
    getDatasetText: vi.fn(async () => ""),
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

describe("citations", () => {
  const sources = new Map<string, TutorGtnResult>([
    [
      "abc123def456",
      {
        id: "abc123def456",
        title: "Quality Control",
        url: "https://training.galaxyproject.org/training-material/topics/sequence-analysis/tutorials/quality-control/tutorial.html",
        excerpt: "Check FASTQ read quality with FastQC and trim adapters with Cutadapt.",
        about: "Quality Control FastQC Cutadapt",
      },
    ],
    [
      "999888777666",
      {
        id: "999888777666",
        title: "MaxQuant and MSstats",
        url: "https://training.galaxyproject.org/training-material/topics/proteomics/tutorials/maxquant-msstats/tutorial.html",
        excerpt: "Filter proteomics tables.",
        about: "MaxQuant and MSstats proteomics",
      },
    ],
  ]);

  it("renders valid citations and converts inline HTML outside code spans", () => {
    const reply =
      "Click the <i>i</i> icon (not `<i>literal</i>`).\n\n[[tutorial:abc123def456]]\n\nWhat do you see?";
    const res = validateAndRenderTutorCitations(reply, sources);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.citedIds).toEqual(["abc123def456"]);
      expect(res.rendered).toContain("*i*");
      expect(res.rendered).toContain("`<i>literal</i>`");
      expect(res.rendered).toContain("[Quality Control](<https://training.galaxyproject.org/");
    }
    expect(htmlToMarkdown("<b>Bold</b><br/>Next")).toBe("**Bold**\nNext");
  });

  it("rejects authored GTN URLs, unknown IDs, and inline markers", () => {
    expect(
      validateAndRenderTutorCitations(
        "See https://training.galaxyproject.org/training-material/topics/sequence-analysis/tutorials/qc/tutorial.html",
        sources,
      ).ok,
    ).toBe(false);

    expect(validateAndRenderTutorCitations("[[tutorial:deadbeef0000]]", sources).ok).toBe(false);

    expect(
      validateAndRenderTutorCitations("Check [[tutorial:abc123def456]] inline.", sources).ok,
    ).toBe(false);
  });

  it("rejects off-topic tutorial citations on failed jobs", () => {
    const offTopic = validateAndRenderTutorCitations("[[tutorial:999888777666]]", sources, [
      "Filter1",
      "Filter",
    ]);
    expect(offTopic.ok).toBe(false);
    if (!offTopic.ok) {
      expect(offTopic.reason).toBe("off_topic_job_citation");
      expect(offTopic.offTopicTitles).toEqual(["MaxQuant and MSstats"]);
    }

    const onTopic = validateAndRenderTutorCitations("[[tutorial:abc123def456]]", sources, [
      "cutadapt",
    ]);
    expect(onTopic.ok).toBe(true);
  });
});

describe("tutor extension & prompt", () => {
  it("builds a concise prompt with scaffolding, lesson state, and unavailable-GTN guidance", () => {
    const lesson = parseGtnTutorialMarkdown(SAMPLE_TUTORIAL, {
      topic: "sequence-analysis",
      tutorial: "quality-control",
      gtnCommit: "d3c1b5f7fae7",
    });
    const prompt = buildTutorSystemPrompt({
      scaffoldingLevel: 2,
      lesson,
      gtnSearchAvailable: false,
    });
    expect(prompt).toContain("Level 2 (Guided)");
    expect(prompt).toContain("Code does the checking; you do the talking.");
    expect(prompt).toContain("GTN tutorial search is unavailable right now.");
    expect(prompt).toContain("Active Lesson: Quality Control");
  });

  it("registers lean tutor tools on ExtensionAPI and tracks per-turn citation/verdict state", async () => {
    const tools = new Map<
      string,
      { execute: (id: string, params: Record<string, unknown>) => Promise<unknown> }
    >();
    const handlers = new Map<string, () => Promise<unknown>>();

    const stubPi = {
      on: vi.fn((event: string, fn: () => Promise<unknown>) => handlers.set(event, fn)),
      registerTool: vi.fn(
        (def: {
          name: string;
          execute: (id: string, params: Record<string, unknown>) => Promise<unknown>;
        }) => tools.set(def.name, def),
      ),
    } as unknown as ExtensionAPI;

    const lesson = parseGtnTutorialMarkdown(SAMPLE_TUTORIAL, {
      topic: "sequence-analysis",
      tutorial: "quality-control",
      gtnCommit: "d3c1b5f7fae7",
    });

    const galaxyClient = makeMockGalaxyClient({
      datasets: {
        ds_cut: { id: "ds_cut", hid: 4, name: "Trimmed", state: "ok", creating_job: "job_cut" },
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
          parameters: [{ text: "Quality cutoff(s) (R1)", depth: 1, value: "20" }],
        },
      },
    });

    const state = registerTutorExtension(stubPi, {
      galaxyClient,
      historyId: "hist_1",
      lesson,
      searchGtn: async () => ({
        gtnCommit: "d3c1b5f7fae7",
        results: [
          {
            id: "abc123def456",
            title: "Quality Control",
            url: "https://training.galaxyproject.org/training-material/topics/sequence-analysis/tutorials/quality-control/tutorial.html",
            excerpt: "Trim reads with Cutadapt.",
            about: "Quality Control Cutadapt",
          },
        ],
      }),
    });

    expect([...tools.keys()].sort()).toEqual([
      "tutor_check_lesson_step",
      "tutor_condensed_summary",
      "tutor_get_job_parameters",
      "tutor_search_gtn",
      "tutor_suggest_step_links",
    ]);

    const before = (await handlers.get("before_agent_start")!()) as { systemPrompt: string };
    expect(before.systemPrompt).toContain("Galaxy AI Tutor");

    await tools.get("tutor_search_gtn")!.execute("call-1", { query: "cutadapt" });
    const valid = validateTutorReply("Check this:\n\n[[tutorial:abc123def456]]", state);
    expect(valid.ok).toBe(true);

    const checkRes = (await tools.get("tutor_check_lesson_step")!.execute("call-2", {
      step_id: lesson.steps[1].id,
      dataset_id: "ds_cut",
    })) as { details: { tutorVerdict: { status: string } } };
    expect(checkRes.details.tutorVerdict.status).toBe("matched");
    expect(state.verdicts[lesson.steps[1].id]).toBeDefined();

    await handlers.get("before_agent_start")!();
    expect(validateTutorReply("[[tutorial:abc123def456]]", state).ok).toBe(false);
  });

  it("galaxy-client calls exact PROPOSE-tier routes and rejects malformed IDs", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/parameters_display")) {
        return new Response(
          JSON.stringify({ parameters: [{ text: "Cutoff", depth: 1, value: "20" }] }),
          { status: 200 },
        );
      }
      if (u.includes("/api/gtn/search")) {
        return new Response(JSON.stringify({ results: [], gtnCommit: "d3c1b5f7fae7" }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ item_data: "hello" }), { status: 200 });
    });

    const opts = {
      baseUrl: "https://usegalaxy.org/",
      headers: { Authorization: "Bearer gxat1.1.1.999.sig" },
      fetchImpl: fetchMock as unknown as typeof fetch,
    };
    const client = createGalaxyReadClient(opts);

    const params = await client.getJobParametersDisplay("abcdef0123456789");
    expect(params.parameters[0].text).toBe("Cutoff");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://usegalaxy.org/api/jobs/abcdef0123456789/parameters_display",
      expect.objectContaining({ method: "GET" }),
    );

    const gtn = await searchGalaxyGtnIndex(opts, "fastqc", 3);
    expect(gtn.gtnCommit).toBe("d3c1b5f7fae7");

    await expect(client.getJob("../users/current")).rejects.toThrow(/Invalid Galaxy job_id/);
  });
});
