import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { galaxyGetDatasetHead, setGalaxyTransport } from "../extensions/orbit/galaxy-api";
import { assembleWakeUpDossierBatch } from "../extensions/orbit/galaxy-dossier-fetch";
import {
  pollerIdle,
  pollGalaxyNow,
  startGalaxyPoller,
  stopGalaxyPoller,
} from "../extensions/orbit/galaxy-poller";
import { renderJobYaml } from "../extensions/orbit/galaxy-job-block";
import { resetState, setNotebookPath } from "../extensions/orbit/state";
import { setSubmissionLedger, submissionLedger } from "../extensions/orbit/submission-ledger";
import { profileFromEnv, setCapabilityProfile } from "../shared/capability-profile.js";

const SAMPLE_MULTIQC_TSV = [
  "Sample\tpercent_gc\ttotal_sequences",
  "s1\t46.5\t1200000",
  "s2\t49.2\t1500000",
].join("\n");

const SAMPLE_FASTQC_DATA = [
  "##FastQC\t0.12.1",
  ">>Basic Statistics\tpass",
  "Total Sequences\t1000000",
  "%GC\t47",
  ">>END_MODULE",
  ">>Adapter Content\tfail",
  ">>END_MODULE",
].join("\n");

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("galaxyGetDatasetHead", () => {
  afterEach(() => {
    setGalaxyTransport(null);
  });

  it("slices oversized streaming chunks, cancels the reader, and flags truncation accurately", async () => {
    let cancelCalled = false;
    let pullCount = 0;
    let seenRange: string | null = null;
    const chunkBytes = new TextEncoder().encode("A".repeat(4096));

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (_url, init) => {
        const headers = new Headers(init.headers);
        seenRange = headers.get("range");
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pullCount++;
            controller.enqueue(chunkBytes);
          },
          cancel() {
            cancelCalled = true;
          },
        });
        // Server ignores Range and streams 200 unboundedly
        return new Response(stream, { status: 200 });
      },
    });

    const head = await galaxyGetDatasetHead("ds-huge", 1024);
    expect(seenRange).toBe("bytes=0-1024");
    expect(head.truncated).toBe(true);
    expect(head.bytesRead).toBe(1024);
    expect(head.text.length).toBe(1024);
    expect(cancelCalled).toBe(true);
    expect(pullCount).toBeLessThanOrEqual(2);
  });

  it("distinguishes exact-maxBytes EOF from exact-boundary truncation via maxBytes + 1 range and Content-Range", async () => {
    const exactPayload = "B".repeat(100);
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (_url, init) => {
        const headers = new Headers(init.headers);
        expect(headers.get("range")).toBe("bytes=0-100");
        return new Response(exactPayload, {
          status: 206,
          headers: { "content-range": "bytes 0-99/100" },
        });
      },
    });
    const exact = await galaxyGetDatasetHead("ds-exact", 100);
    expect(exact.truncated).toBe(false);
    expect(exact.bytesRead).toBe(100);
    expect(exact.totalBytes).toBe(100);

    // Now server reports 101 total bytes (or returns 101 bytes) for maxBytes = 100
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () =>
        new Response("B".repeat(101), {
          status: 206,
          headers: { "content-range": "bytes 0-100/101" },
        }),
    });
    const oneOver = await galaxyGetDatasetHead("ds-over", 100);
    expect(oneOver.truncated).toBe(true);
    expect(oneOver.bytesRead).toBe(100);
    expect(oneOver.totalBytes).toBe(101);
  });

  it("falls back cleanly when a mock response has no body.getReader()", async () => {
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers(),
          body: null,
          text: async () => "0123456789ABCDEF",
        }) as unknown as Response,
    });
    const res = await galaxyGetDatasetHead("ds-mock", 10);
    expect(res.text).toBe("0123456789");
    expect(res.bytesRead).toBe(10);
    expect(res.truncated).toBe(true);
  });

  it("treats HTTP 416 with Content-Range bytes */0 as an empty non-truncated dataset", async () => {
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () =>
        new Response(null, {
          status: 416,
          headers: { "content-range": "bytes */0" },
        }),
    });
    const res = await galaxyGetDatasetHead("ds-zero", 1024);
    expect(res).toEqual({ text: "", truncated: false, bytesRead: 0, totalBytes: 0 });
  });

  it("detects exact-boundary EOF vs overflow on headerless streams without Content-Range or Content-Length", async () => {
    const streamOf = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
          controller.close();
        },
      });

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () => new Response(streamOf(["A".repeat(60), "B".repeat(40)]), { status: 200 }),
    });
    const exact = await galaxyGetDatasetHead("ds-hdrless-exact", 100);
    expect(exact.truncated).toBe(false);
    expect(exact.bytesRead).toBe(100);
    expect(exact.totalBytes).toBeNull();

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () =>
        new Response(streamOf(["A".repeat(60), "B".repeat(40), "C"]), { status: 200 }),
    });
    const oneOver = await galaxyGetDatasetHead("ds-hdrless-over", 100);
    expect(oneOver.truncated).toBe(true);
    expect(oneOver.bytesRead).toBe(100);
    expect(oneOver.totalBytes).toBeNull();
  });
});

describe("assembleWakeUpDossierBatch", () => {
  afterEach(() => {
    setGalaxyTransport(null);
  });

  it("prioritizes MultiQC ahead of 10 FastQC outputs under the 4-fetch cap and coalesces remaining QC omissions", async () => {
    const headFetched: string[] = [];
    const INV_ID = "a000000000000001";
    const MQC_ID = "b000000000000099";
    const fqcId = (i: number) => `b0000000000000${String(i).padStart(2, "0")}`;
    const outputs: Record<string, { id: string; src: string }> = {};
    for (let i = 0; i < 10; i++) {
      outputs[`fastqc_${i}`] = { id: fqcId(i), src: "hda" };
    }
    outputs.multiqc_stats = { id: MQC_ID, src: "hda" };

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c000000000000001",
            history_id: "d000000000000001",
            outputs,
            steps: [],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          return jsonResp({ id: INV_ID, model: "WorkflowInvocation", states: { ok: 11 } });
        }
        if (path === `/api/datasets/${MQC_ID}`) {
          return jsonResp({
            id: MQC_ID,
            name: "MultiQC on collection 1: Stats",
            extension: "tabular",
            state: "ok",
            file_size: SAMPLE_MULTIQC_TSV.length,
          });
        }
        const fqcMeta = path.match(/^\/api\/datasets\/(b0000000000000\d\d)$/);
        if (fqcMeta) {
          return jsonResp({
            id: fqcMeta[1],
            name: `FastQC on data ${fqcMeta[1]}: RawData`,
            extension: "txt",
            state: "ok",
            file_size: SAMPLE_FASTQC_DATA.length,
          });
        }
        const disp = path.match(/^\/api\/datasets\/([^/]+)\/display$/);
        if (disp) {
          headFetched.push(disp[1]);
          const body = disp[1] === MQC_ID ? SAMPLE_MULTIQC_TSV : SAMPLE_FASTQC_DATA;
          return new Response(body, { status: 200 });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch, authError } = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "QC workflow", outcome: "completed" },
    ]);
    expect(authError).toBeUndefined();
    expect(headFetched).toHaveLength(4);
    expect(headFetched[0]).toBe(MQC_ID);
    expect(batch.runs[0].qcResults.some((q) => q.parserId === "multiqc-v1")).toBe(true);
    expect(batch.omissions).toContainEqual(
      expect.objectContaining({
        scope: "qc",
        reason: "qc_fetch_cap_exceeded",
        count: 7,
      }),
    );
  });

  it("enforces the batch timeout even when a slow transport ignores AbortSignal", async () => {
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: () => new Promise<Response>(() => {}),
    });

    const res = await assembleWakeUpDossierBatch(
      [{ kind: "job", id: "e000000000000001", label: "slow_tool", outcome: "completed" }],
      { timeoutMs: 25 },
    );
    expect(res.authError).toBeUndefined();
    expect(res.batch.omissions).toContainEqual(
      expect.objectContaining({ scope: "budget", reason: "batch_timeout", count: 1 }),
    );
  });

  it("reads galaxy-ops job_states to separate totalFailedJobs from sampledFailedJobs", async () => {
    const INV_ID = "a100000000000001";
    const JOB_1 = "a100000000000011";
    const JOB_2 = "a100000000000012";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c100000000000001",
            history_id: "d100000000000001",
            steps: [
              {
                id: "s1",
                order_index: 0,
                jobs: [
                  { id: JOB_1, state: "error", tool_id: "hisat2" },
                  { id: JOB_2, state: "error", tool_id: "hisat2" },
                ],
              },
            ],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          // galaxy-ops attaches this as `job_states` on InvocationDetail.
          return jsonResp({
            id: INV_ID,
            model: "WorkflowInvocation",
            states: { error: 40, ok: 10 },
          });
        }
        if (path === `/api/jobs/${JOB_1}` || path === `/api/jobs/${JOB_2}`) {
          return jsonResp({
            id: path.endsWith(JOB_1) ? JOB_1 : JOB_2,
            state: "error",
            tool_id: "hisat2",
            exit_code: 1,
            tool_stderr: "Fatal error: missing index",
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch, authError } = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "wf", outcome: "failed" },
    ]);
    expect(authError).toBeUndefined();
    expect(batch.totalFailedAcrossBatch).toBe(40);
    expect(batch.sampledFailedAcrossBatch).toBe(2);
    expect(batch.runs[0].totalFailedJobs).toBe(40);
    expect(batch.omissions).toContainEqual(
      expect.objectContaining({ scope: "job", reason: "failed_job_sample_cap", count: 38 }),
    );
  });

  it("caps standalone failed job fetches to 6 before calling galaxyGetJobDetails on a 100-job batch", async () => {
    let jobDetailsCalls = 0;
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        const m = path.match(/^\/api\/jobs\/([0-9a-f]+)$/);
        if (m) {
          jobDetailsCalls++;
          return jsonResp({
            id: m[1],
            state: "error",
            tool_id: "hisat2",
            exit_code: 137,
            tool_stderr: "Killed (OOM)",
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const followUps = Array.from({ length: 100 }, (_, i) => ({
      kind: "job" as const,
      id: `aa0000000000${String(i).padStart(4, "0")}`,
      label: `job-${i}`,
      outcome: "failed" as const,
    }));

    const { batch, authError } = await assembleWakeUpDossierBatch(followUps);
    expect(authError).toBeUndefined();
    expect(jobDetailsCalls).toBe(6);
    expect(batch.totalFailedAcrossBatch).toBe(100);
    expect(batch.sampledFailedAcrossBatch).toBe(6);
    expect(batch.omissions).toContainEqual(
      expect.objectContaining({ scope: "job", reason: "failed_job_sample_cap", count: 94 }),
    );
  });

  it("selects MultiQC at output index 25 ahead of 25 preceding FastQC outputs before the 20-output cap", async () => {
    const headFetched: string[] = [];
    const INV_ID = "a200000000000001";
    const MQC_ID = "b200000000000099";
    const fqcId = (i: number) => `b2000000000000${String(i).padStart(2, "0")}`;
    const outputs: Record<string, { id: string; src: string }> = {};
    for (let i = 0; i < 25; i++) {
      outputs[`fastqc_${i}`] = { id: fqcId(i), src: "hda" };
    }
    outputs.multiqc_stats = { id: MQC_ID, src: "hda" };

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c200000000000001",
            history_id: "d200000000000001",
            outputs,
            steps: [],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          return jsonResp({ id: INV_ID, model: "WorkflowInvocation", states: { ok: 26 } });
        }
        if (path === `/api/datasets/${MQC_ID}`) {
          return jsonResp({
            id: MQC_ID,
            name: "MultiQC on collection 1: Stats",
            extension: "tabular",
            state: "ok",
            file_size: SAMPLE_MULTIQC_TSV.length,
          });
        }
        const fqcMeta = path.match(/^\/api\/datasets\/(b2000000000000\d\d)$/);
        if (fqcMeta) {
          return jsonResp({
            id: fqcMeta[1],
            name: `FastQC on data ${fqcMeta[1]}: RawData`,
            extension: "txt",
            state: "ok",
            file_size: SAMPLE_FASTQC_DATA.length,
          });
        }
        const disp = path.match(/^\/api\/datasets\/([^/]+)\/display$/);
        if (disp) {
          headFetched.push(disp[1]);
          return new Response(disp[1] === MQC_ID ? SAMPLE_MULTIQC_TSV : SAMPLE_FASTQC_DATA, {
            status: 200,
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch, authError } = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "Big QC wf", outcome: "completed" },
    ]);
    expect(authError).toBeUndefined();
    expect(headFetched).toHaveLength(4);
    expect(headFetched[0]).toBe(MQC_ID);
    expect(batch.runs[0].qcResults.some((q) => q.parserId === "multiqc-v1")).toBe(true);
    expect(batch.omissions).toContainEqual(
      expect.objectContaining({ scope: "output", reason: "output_inventory_cap", count: 6 }),
    );
  });

  it("surfaces HTTP 401/403 isolated to invocation jobs_summary instead of swallowing it", async () => {
    const INV_ID = "a300000000000001";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "expired-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c300000000000001",
            history_id: "d300000000000001",
            steps: [],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          return jsonResp({ err_msg: "API key expired" }, 401);
        }
        return jsonResp({ err_msg: "not found" }, 404);
      },
    });

    const res = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "wf", outcome: "completed" },
    ]);
    expect(res.authError).toMatchObject({ status: 401 });
  });

  it("inspects HDCA elements_states for nested errors and records collections with empty elements in emptyOutputIds", async () => {
    const JOB_ID = "a400000000000001";
    const HDCA_ID = "b400000000000001";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/jobs/${JOB_ID}`) {
          return jsonResp({
            id: JOB_ID,
            state: "ok",
            tool_id: "bwa",
            output_collections: { aligned_list: { id: HDCA_ID, src: "hdca" } },
          });
        }
        if (path === `/api/dataset_collections/${HDCA_ID}`) {
          return jsonResp({
            id: HDCA_ID,
            name: "Aligned pairs",
            collection_type: "list:paired",
            element_count: 5,
            elements_states: { ok: 3, error: 2 },
            elements: [
              {
                object: {
                  elements: [
                    { object: { state: "ok", file_size: 0 } },
                    { object: { state: "ok", file_size: 1024 } },
                  ],
                },
              },
            ],
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch, authError } = await assembleWakeUpDossierBatch([
      { kind: "job", id: JOB_ID, label: "bwa", outcome: "completed" },
    ]);
    expect(authError).toBeUndefined();
    const run = batch.runs[0];
    expect(run.outputs[0]).toMatchObject({
      id: HDCA_ID,
      src: "hdca",
      elementCount: 5,
      elementErrorCount: 2,
      elementEmptyCount: 1,
      empty: true,
    });
    expect(run.emptyOutputIds).toContain(HDCA_ID);
    expect(run.nonOkOutputIds).toContain(HDCA_ID);
  });

  it("does not abort sibling fetches on per-resource HTTP 403 and records http_403 omission", async () => {
    const JOB_ID = "a500000000000001";
    const DS_FORBIDDEN = "b500000000000001";
    const DS_OK = "b500000000000002";
    const DS_QC = "b500000000000003";

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/jobs/${JOB_ID}`) {
          return jsonResp({
            id: JOB_ID,
            state: "ok",
            tool_id: "fastqc",
            outputs: {
              secret_out: { id: DS_FORBIDDEN, src: "hda" },
              normal_out: { id: DS_OK, src: "hda" },
              text_file: { id: DS_QC, src: "hda" },
            },
          });
        }
        if (path === `/api/datasets/${DS_FORBIDDEN}`) {
          return jsonResp({ err_msg: "Dataset access denied" }, 403);
        }
        if (path === `/api/datasets/${DS_OK}`) {
          await new Promise((r) => setTimeout(r, 15));
          return jsonResp({
            id: DS_OK,
            name: "reads.txt",
            extension: "txt",
            state: "ok",
            file_size: 2048,
          });
        }
        if (path === `/api/datasets/${DS_QC}`) {
          await new Promise((r) => setTimeout(r, 15));
          return jsonResp({
            id: DS_QC,
            name: "FastQC on data 1: RawData",
            extension: "txt",
            state: "ok",
            file_size: SAMPLE_FASTQC_DATA.length,
          });
        }
        if (path === `/api/datasets/${DS_QC}/display`) {
          return new Response(SAMPLE_FASTQC_DATA, { status: 200 });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch, authError } = await assembleWakeUpDossierBatch([
      { kind: "job", id: JOB_ID, label: "fastqc", outcome: "completed" },
    ]);
    expect(authError).toMatchObject({ status: 403 });
    expect(batch.runs[0].outputs.map((o) => o.id)).toEqual(expect.arrayContaining([DS_OK, DS_QC]));
    expect(batch.runs[0].qcResults).toHaveLength(1);
    expect(batch.omissions).toContainEqual(
      expect.objectContaining({
        scope: "output",
        reason: "http_403",
        count: 1,
        sampleIds: [DS_FORBIDDEN],
      }),
    );
  });

  it("does not let html_report or html_file steal prioritized QC slots from general_stats or raw_data", async () => {
    const INV_ID = "a600000000000001";
    const MQC_STATS = "b600000000000099";
    const FQC_RAW = "b600000000000098";
    const headFetched: string[] = [];

    const outputs: Record<string, { id: string; src: string }> = {};
    for (let i = 0; i < 20; i++) {
      outputs[`multiqc_html_report_${i}`] = {
        id: `b6000000000000${String(i).padStart(2, "0")}`,
        src: "hda",
      };
    }
    outputs.fastqc_html_file = { id: "b600000000000050", src: "hda" };
    outputs.multiqc_general_stats = { id: MQC_STATS, src: "hda" };
    outputs.fastqc_raw_data = { id: FQC_RAW, src: "hda" };

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c600000000000001",
            history_id: "d600000000000001",
            outputs,
            steps: [],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          return jsonResp({ id: INV_ID, model: "WorkflowInvocation", states: { ok: 23 } });
        }
        if (path === `/api/datasets/${MQC_STATS}`) {
          return jsonResp({
            id: MQC_STATS,
            name: "MultiQC on data: Stats",
            extension: "tabular",
            state: "ok",
            file_size: SAMPLE_MULTIQC_TSV.length,
          });
        }
        if (path === `/api/datasets/${FQC_RAW}`) {
          return jsonResp({
            id: FQC_RAW,
            name: "FastQC on data: RawData",
            extension: "txt",
            state: "ok",
            file_size: SAMPLE_FASTQC_DATA.length,
          });
        }
        const m = path.match(/^\/api\/datasets\/(b6000000000000\d\d)$/);
        if (m) {
          return jsonResp({
            id: m[1],
            name: "MultiQC Webpage",
            extension: "html",
            state: "ok",
            file_size: 5000,
          });
        }
        const disp = path.match(/^\/api\/datasets\/([^/]+)\/display$/);
        if (disp) {
          headFetched.push(disp[1]);
          return new Response(disp[1] === MQC_STATS ? SAMPLE_MULTIQC_TSV : SAMPLE_FASTQC_DATA, {
            status: 200,
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch } = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "wf", outcome: "completed" },
    ]);
    expect(headFetched).toEqual([MQC_STATS, FQC_RAW]);
    expect(batch.runs[0].qcResults.map((q) => q.datasetId)).toEqual([MQC_STATS, FQC_RAW]);
  });

  it("preserves step-level toolId and slotName on labelled workflow outputs past index 20", async () => {
    const INV_ID = "a700000000000001";
    const MQC_ID = "b700000000000099";
    const headFetched: string[] = [];

    const invOutputs: Record<string, { id: string; src: string }> = {};
    for (let i = 0; i < 22; i++) {
      invOutputs[`sample_bam_${i}`] = {
        id: `b7000000000000${String(i).padStart(2, "0")}`,
        src: "hda",
      };
    }
    // Generic workflow output label that doesn't mention multiqc!
    invOutputs.qc_summary = { id: MQC_ID, src: "hda" };

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/invocations/${INV_ID}`) {
          return jsonResp({
            id: INV_ID,
            state: "scheduled",
            workflow_id: "c700000000000001",
            history_id: "d700000000000001",
            outputs: invOutputs,
            steps: [
              {
                id: "s-mqc",
                order_index: 1,
                jobs: [
                  {
                    id: "e700000000000001",
                    state: "ok",
                    tool_id: "toolshed.g2.bx.psu.edu/repos/iuc/multiqc/multiqc/1.24",
                  },
                ],
                outputs: { general_stats: { id: MQC_ID, src: "hda" } },
              },
            ],
          });
        }
        if (path === `/api/invocations/${INV_ID}/jobs_summary`) {
          return jsonResp({ id: INV_ID, model: "WorkflowInvocation", states: { ok: 23 } });
        }
        if (path === `/api/datasets/${MQC_ID}`) {
          return jsonResp({
            id: MQC_ID,
            name: "Cohort QC table",
            extension: "tabular",
            state: "ok",
            file_size: SAMPLE_MULTIQC_TSV.length,
          });
        }
        const m = path.match(/^\/api\/datasets\/(b7000000000000\d\d)$/);
        if (m) {
          return jsonResp({
            id: m[1],
            name: `aligned_${m[1]}.bam`,
            extension: "bam",
            state: "ok",
            file_size: 4096,
          });
        }
        if (path === `/api/datasets/${MQC_ID}/display`) {
          headFetched.push(MQC_ID);
          return new Response(SAMPLE_MULTIQC_TSV, { status: 200 });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch } = await assembleWakeUpDossierBatch([
      { kind: "invocation", id: INV_ID, label: "wf", outcome: "completed" },
    ]);
    expect(headFetched).toEqual([MQC_ID]);
    expect(batch.runs[0].qcResults.map((q) => q.datasetId)).toEqual([MQC_ID]);
  });

  it("ignores active non-terminal HDCA states and avoids double-counting deleted errored elements", async () => {
    const JOB_ID = "a800000000000001";
    const HDCA_ID = "b800000000000001";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/jobs/${JOB_ID}`) {
          return jsonResp({
            id: JOB_ID,
            state: "ok",
            tool_id: "bwa",
            output_collections: { out_col: { id: HDCA_ID, src: "hdca" } },
          });
        }
        if (path === `/api/dataset_collections/${HDCA_ID}`) {
          return jsonResp({
            id: HDCA_ID,
            name: "Mid-flight collection",
            collection_type: "list",
            element_count: 6,
            elements_states: { ok: 2, running: 2, queued: 1, error: 1 },
            elements_deleted: 1,
            elements: [
              { object: { state: "ok", file_size: 100 } },
              { object: { state: "running", file_size: 0 } },
              { object: { state: "queued", file_size: 0 } },
              { object: { state: "error", deleted: true, file_size: 0 } },
            ],
          });
        }
        return jsonResp({ err_msg: `unexpected ${path}` }, 404);
      },
    });

    const { batch } = await assembleWakeUpDossierBatch([
      { kind: "job", id: JOB_ID, label: "bwa", outcome: "completed" },
    ]);
    // Running and queued elements are NOT errors, and the single deleted errored element is counted once (1, not 2).
    expect(batch.runs[0].outputs[0].elementErrorCount).toBe(1);
    expect(batch.runs[0].outputs[0].elementEmptyCount).toBeUndefined();
    expect(batch.runs[0].nonOkOutputIds).toContain(HDCA_ID);
    expect(batch.runs[0].emptyOutputIds).not.toContain(HDCA_ID);
  });

  it("does not mutate the returned batch after timeout and releases failed-job budget on fetch error", async () => {
    // M3: Late straggler after batch timeout must not mutate the returned batch.
    let releaseLate!: () => void;
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async () => {
        await new Promise<void>((r) => {
          releaseLate = r;
        });
        return jsonResp({
          id: "a900000000000001",
          state: "error",
          tool_id: "hisat2",
          exit_code: 1,
          tool_stderr: "late error",
        });
      },
    });
    const timedOutRes = await assembleWakeUpDossierBatch(
      [{ kind: "job", id: "a900000000000001", label: "late", outcome: "failed" }],
      { timeoutMs: 20 },
    );
    expect(timedOutRes.batch.runs[0].sampledFailedJobs).toBe(0);
    releaseLate();
    await new Promise((r) => setTimeout(r, 20));
    expect(timedOutRes.batch.runs[0].sampledFailedJobs).toBe(0);

    // M5: If one standalone failed-job fetch throws 500, its slot is released so 6 healthy failed jobs still sample.
    const FAIL_500 = "aa10000000000000";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === `/api/jobs/${FAIL_500}`) {
          return jsonResp({ err_msg: "server error" }, 500);
        }
        const m = path.match(/^\/api\/jobs\/([0-9a-f]+)$/);
        if (m) {
          return jsonResp({
            id: m[1],
            state: "error",
            tool_id: "hisat2",
            exit_code: 1,
            tool_stderr: "real failure",
          });
        }
        return jsonResp({ err_msg: "not found" }, 404);
      },
    });
    const batchFollowUps = [
      { kind: "job" as const, id: FAIL_500, label: "flaky", outcome: "failed" as const },
      ...Array.from({ length: 6 }, (_, i) => ({
        kind: "job" as const,
        id: `aa1000000000000${i + 1}`,
        label: `j-${i + 1}`,
        outcome: "failed" as const,
      })),
    ];
    const m5Res = await assembleWakeUpDossierBatch(batchFollowUps);
    expect(m5Res.batch.sampledFailedAcrossBatch).toBe(6);
    expect(m5Res.batch.omissions).toContainEqual(
      expect.objectContaining({ scope: "job", reason: "fetch_failed", sampleIds: [FAIL_500] }),
    );
  });

  it("propagates HTTP 401 in authError instead of hiding it as an anonymous http omission", async () => {
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "expired-key" }),
      fetch: async () => jsonResp({ err_msg: "Invalid API key" }, 401),
    });

    const res = await assembleWakeUpDossierBatch([
      { kind: "job", id: "job-auth-1", label: "fastqc", outcome: "failed" },
    ]);
    expect(res.authError).toMatchObject({ status: 401 });
    expect(res.batch.omissions.some((o) => o.reason.includes("401"))).toBe(false);
  });
});

describe("poller single shared dossier assembly (Desktop + Browser)", () => {
  let dir: string;
  let nb: string;

  beforeEach(() => {
    setSubmissionLedger(null);
    setCapabilityProfile(null);
    dir = mkdtempSync(join(tmpdir(), "loom-dossier-int-"));
    nb = join(dir, "notebook.md");
    setNotebookPath(nb);
  });

  afterEach(async () => {
    stopGalaxyPoller();
    await pollerIdle();
    setGalaxyTransport(null);
    setCapabilityProfile(null);
    setSubmissionLedger(null);
    resetState();
    rmSync(dir, { recursive: true, force: true });
  });

  function installJobFixture(counts: { fullJobGets: number; datasetGets: number }) {
    const JOB_ID = "f000000000000001";
    const DS_ID = "f000000000000002";
    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const u = new URL(url);
        if (u.pathname === `/api/jobs/${JOB_ID}`) {
          const isFull = u.searchParams.get("full") === "true";
          if (isFull) counts.fullJobGets++;
          return jsonResp({
            id: JOB_ID,
            state: "error",
            tool_id: "hisat2",
            exit_code: 1,
            command_line: "hisat2 --api-key=TOPSECRET12345 -x hg38",
            tool_stderr: "Fatal error: reference index hg38 not found",
            outputs: { out_bam: { id: DS_ID, src: "hda" } },
          });
        }
        if (u.pathname === `/api/datasets/${DS_ID}`) {
          counts.datasetGets++;
          return jsonResp({
            id: DS_ID,
            name: "aligned.bam",
            extension: "bam",
            state: "ok",
            file_size: 0,
          });
        }
        return jsonResp({ err_msg: "not found" }, 404);
      },
    });
    return { JOB_ID, DS_ID };
  }

  it("assembles the dossier exactly once on Desktop and shares the immutable resumePrompt with TickResult", async () => {
    const counts = { fullJobGets: 0, datasetGets: 0 };
    const { JOB_ID, DS_ID } = installJobFixture(counts);
    writeFileSync(
      nb,
      renderJobYaml({
        jobId: JOB_ID,
        galaxyServerUrl: "https://galaxy.test",
        notebookAnchor: "step-align",
        label: "hisat2",
        submittedAt: "2026-12-07T00:00:00Z",
        status: "in_progress",
      }),
    );

    const resume = vi.fn();
    startGalaxyPoller(vi.fn(), resume);
    const tick = await pollGalaxyNow();
    expect(resume).toHaveBeenCalledOnce();
    expect(tick.resumePrompt).toBe(resume.mock.calls[0][0]);
    expect(tick.resumePrompt).toContain("[Wake-Up Dossier]");
    expect(tick.resumePrompt).toContain("reference index hg38 not found");
    expect(tick.resumePrompt).not.toContain("TOPSECRET12345");
    expect(tick.resumePrompt).toContain(DS_ID);
    expect(counts.fullJobGets).toBe(1);
    expect(counts.datasetGets).toBe(1);
  });

  it("assembles the dossier exactly once under Browser worker mode on TickResult", async () => {
    setCapabilityProfile({ ...profileFromEnv({}), ui: "worker" });
    const counts = { fullJobGets: 0, datasetGets: 0 };
    const { JOB_ID } = installJobFixture(counts);
    writeFileSync(
      nb,
      renderJobYaml({
        jobId: JOB_ID,
        galaxyServerUrl: "https://galaxy.test",
        notebookAnchor: "step-align",
        label: "hisat2",
        submittedAt: "2026-12-07T00:00:00Z",
        status: "in_progress",
      }),
    );

    const resume = vi.fn();
    startGalaxyPoller(vi.fn(), resume);
    const tick = await pollGalaxyNow();
    expect(resume).not.toHaveBeenCalled();
    expect(tick.resumePrompt).toContain("[Wake-Up Dossier]");
    expect(tick.resumePrompt).toContain("reference index hg38 not found");
    expect(counts.fullJobGets).toBe(1);
    expect(counts.datasetGets).toBe(1);
  });

  it("keeps events undelivered when the session switches during async dossier assembly", async () => {
    const JOB_ID = "f100000000000001";
    let releaseDossierFetch!: () => void;
    let dossierFetchStarted = false;

    setGalaxyTransport({
      credentials: () => ({ url: "https://galaxy.test", apiKey: "test-key" }),
      fetch: async (url) => {
        const u = new URL(url);
        if (u.pathname === `/api/jobs/${JOB_ID}`) {
          if (u.searchParams.get("full") === "true") {
            if (!dossierFetchStarted) {
              dossierFetchStarted = true;
              await new Promise<void>((resolve) => {
                releaseDossierFetch = resolve;
              });
            }
          }
          return jsonResp({
            id: JOB_ID,
            state: "error",
            tool_id: "hisat2",
            exit_code: 1,
            tool_stderr: "Fatal error: bad reference",
          });
        }
        return jsonResp({ err_msg: "not found" }, 404);
      },
    });

    writeFileSync(
      nb,
      renderJobYaml({
        jobId: JOB_ID,
        galaxyServerUrl: "https://galaxy.test",
        notebookAnchor: "step-align",
        label: "hisat2",
        submittedAt: "2026-12-07T00:00:00Z",
        status: "in_progress",
      }),
    );

    const resumeA = vi.fn();
    startGalaxyPoller(vi.fn(), resumeA);
    const firstTick = pollGalaxyNow();
    await vi.waitFor(() => expect(dossierFetchStarted).toBe(true));

    // Switch session to notebook B while dossier assembly for notebook A is in flight.
    const nbB = join(dir, "other.md");
    writeFileSync(nbB, "# Other analysis\n");
    setNotebookPath(nbB);
    const resumeB = vi.fn();
    startGalaxyPoller(vi.fn(), resumeB);

    releaseDossierFetch();
    const firstResult = await firstTick;
    expect(firstResult.transitions).toEqual([]);
    expect(firstResult.resumePrompt).toBeUndefined();
    expect(resumeA).not.toHaveBeenCalled();
    expect(resumeB).not.toHaveBeenCalled();
    expect((await submissionLedger().undelivered(nb)).length).toBe(1);

    // Returning to notebook A delivers the preserved follow-up on the next tick.
    setNotebookPath(nb);
    const resumeA2 = vi.fn();
    startGalaxyPoller(vi.fn(), resumeA2);
    await pollGalaxyNow();
    expect(resumeA2).toHaveBeenCalledOnce();
    expect(resumeA2.mock.calls[0][0]).toContain("bad reference");
    expect(await submissionLedger().undelivered(nb)).toEqual([]);
  });
});
