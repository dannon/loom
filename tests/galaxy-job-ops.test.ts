import { afterEach, describe, expect, it } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
  describeOperation,
  getJobDetailsOp,
  getJobLogsOp,
  runWithEnvelope,
  spellParamNames,
} from "@galaxyproject/galaxy-ops";
import { galaxyOpsContext, setGalaxyTransport } from "../extensions/orbit/galaxy-api";
import { galaxyOutputStore } from "../extensions/orbit/galaxy-output-store";
import { renderOperation, snake } from "../extensions/orbit/galaxy-ops-tools";
import { json, opsTool, recordGalaxy, runOp, type SeenRequest } from "./galaxy-test-helpers";

const JOB = "1cd8e2f6b131e891";
const DATASET = "f2db41e1fa331b3e";

const JOB_RECORD = {
  id: JOB,
  state: "error",
  tool_id: "wc_gnu",
  exit_code: 1,
  stdout: "",
  stderr: "wc: input: No such file",
  tool_stdout: "",
  tool_stderr: "wc: input: No such file",
  job_stdout: "",
};

afterEach(() => {
  setGalaxyTransport(null);
});

describe("get_job_details", () => {
  it("reads a job by its own id, in the dataset route's shape", async () => {
    const seen = recordGalaxy(() => json(JOB_RECORD));
    const result = await runOp("get_job_details", { job_id: JOB });
    expect(seen.map((s) => s.path)).toEqual([`/api/jobs/${JOB}`]);
    expect(seen[0].query.has("full")).toBe(false);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toEqual({
      data: { job: JOB_RECORD, dataset_id: null, job_id: JOB },
      success: true,
      message: `Retrieved job details for job '${JOB}'`,
      count: null,
      pagination: null,
    });
    expect(result.details.galaxy).toMatchObject({ tool: "get_job_details" });
  });

  // galaxy-ops 0.5.0 reads a job by id itself, so Orbit's bridge is gone and these pin its op.
  it.each([".", "../histories", "not-hex!", "g".repeat(16)])(
    "refuses job_id %j before asking Galaxy",
    async (jobId) => {
      const seen = recordGalaxy(() => json(JOB_RECORD));
      const result = await runOp("get_job_details", { job_id: jobId });
      expect(seen).toEqual([]);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ success: false, errorKind: "not_found" });
      expect(result.structuredContent.message).toContain("that is not a Galaxy id");
      expect(result.structuredContent.message).toContain("Nothing was sent to Galaxy");
    },
  );

  it("still finds the job behind a dataset exactly as galaxy-ops does", async () => {
    const reply = (req: SeenRequest) =>
      req.path === `/api/datasets/${DATASET}`
        ? json({ id: DATASET, creating_job: JOB })
        : json(JOB_RECORD);
    const seen = recordGalaxy(reply);
    const result = await runOp("get_job_details", { dataset_id: DATASET });
    expect(seen.map((s) => s.path)).toEqual([`/api/datasets/${DATASET}`, `/api/jobs/${JOB}`]);
    recordGalaxy(reply);
    const base = await runWithEnvelope(
      getJobDetailsOp,
      { datasetId: DATASET },
      galaxyOpsContext()!,
    );
    expect(result.structuredContent).toEqual(base);
    expect(base.message).toBe(`Retrieved job details for dataset '${DATASET}'`);
  });

  it("answers neither id, or an empty one, with a validation envelope", async () => {
    const seen = recordGalaxy(() => json(JOB_RECORD));
    for (const args of [{}, { job_id: "" }]) {
      const result = await runOp("get_job_details", args);
      expect(result.structuredContent).toMatchObject({
        success: false,
        errorKind: "validation",
        message: "get_job_details needs a dataset_id or a job_id; neither was given.",
      });
    }
    expect(seen).toEqual([]);
  });

  it("refuses both ids rather than picking one", async () => {
    const seen = recordGalaxy(() => json(JOB_RECORD));
    const result = await runOp("get_job_details", { job_id: JOB, dataset_id: DATASET });
    expect(seen).toEqual([]);
    expect(result.structuredContent).toMatchObject({ success: false, errorKind: "validation" });
    expect(result.structuredContent.message).toContain("not both");
  });

  it("words a failure on the job route by the job, and on the dataset route as before", async () => {
    recordGalaxy(() => json({ err_msg: "nope" }, 404));
    const byJob = await runOp("get_job_details", { job_id: JOB });
    expect(byJob.structuredContent.errorKind).toBe("not_found");
    expect(byJob.structuredContent.message).toBe(
      `Job ID '${JOB}' not found or not accessible. Make sure the job exists and you have permission to view it.`,
    );

    const byDataset = await runOp("get_job_details", { dataset_id: DATASET });
    expect(byDataset.structuredContent.message).toBe(
      `Dataset ID '${DATASET}' not found or job not accessible. Make sure the dataset exists and you have permission to view it.`,
    );
  });

  it("is galaxy-ops' own tool: its schema and its words", () => {
    const t = opsTool("get_job_details");
    const base = renderOperation(getJobDetailsOp).parameters;
    expect(t.parameters).toEqual(base);
    expect(base.required).toBeUndefined();
    expect(Object.keys(base.properties)).toEqual(["dataset_id", "history_id", "job_id"]);
    expect(t.description).toBe(
      spellParamNames(describeOperation(getJobDetailsOp), getJobDetailsOp.input, snake),
    );
  });
});

describe("list_jobs", () => {
  it("asks for one page of a history's jobs, newest first", async () => {
    const rows = [{ id: JOB, state: "ok", tool_id: "wc_gnu", create_time: "2026-10-17T10:00:00" }];
    const seen = recordGalaxy(() => json(rows));
    const result = await runOp("list_jobs", {
      history_id: "abcdef0123456789",
      limit: 5,
      offset: 10,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].path).toBe("/api/jobs");
    expect(Object.fromEntries(seen[0].query)).toEqual({
      history_id: "abcdef0123456789",
      view: "collection",
      order_by: "create_time",
      // One row past the page, so whether another page exists is known, not guessed.
      limit: "6",
      offset: "10",
    });
    expect(result.structuredContent).toMatchObject({ success: true, data: rows, count: 1 });
  });

  it("reports where the next page starts, as the namespace tells the model to read it", async () => {
    const rows = Array.from({ length: 6 }, (_, n) => ({ id: `${JOB.slice(0, 15)}${n}` }));
    const seen = recordGalaxy(() => json(rows));
    const result = await runOp("list_jobs", {
      history_id: "abcdef0123456789",
      limit: 5,
      offset: 10,
    });
    expect(seen[0].query.get("limit")).toBe("6");
    expect(result.structuredContent).toMatchObject({
      success: true,
      count: 5,
      pagination: { has_next: true, next_offset: 15, offset: 10, limit: 5, returned_items: 5 },
    });
    expect(result.structuredContent.data).toEqual(rows.slice(0, 5));
    expect(result.structuredContent.pagination?.helper_text).toContain("offset=15");
  });

  it("says the last page is the last", async () => {
    recordGalaxy(() => json([{ id: JOB }, { id: JOB }, { id: JOB }]));
    const result = await runOp("list_jobs", {
      history_id: "abcdef0123456789",
      limit: 5,
      offset: 10,
    });
    expect(result.structuredContent).toMatchObject({
      count: 3,
      pagination: { has_next: false, next_offset: null, has_previous: true, previous_offset: 5 },
    });
  });

  it("defaults to fifty jobs from the start", async () => {
    const seen = recordGalaxy(() => json([]));
    await runOp("list_jobs", { history_id: "abcdef0123456789" });
    expect(seen[0].query.get("limit")).toBe("51");
    expect(seen[0].query.get("offset")).toBe("0");
  });

  it("refuses a reply that is not a list", async () => {
    recordGalaxy(() => json({ jobs: [] }));
    const result = await runOp("list_jobs", { history_id: "abcdef0123456789" });
    expect(result.structuredContent).toMatchObject({
      success: false,
      errorKind: "connection",
      message: "the job index did not return a list",
    });
  });

  it("takes integers spelled as strings, as every Galaxy tool does", () => {
    const t = opsTool("list_jobs");
    const prepared = t.prepareArguments!({ history_id: "abc", limit: "5", offset: "0" });
    const validated = validateToolArguments(
      { name: t.name, description: t.description, parameters: t.parameters },
      { type: "toolCall", id: "c1", name: t.name, arguments: prepared },
    );
    expect(validated).toMatchObject({ limit: 5, offset: 0 });
  });

  it("is a read-only tool named in Galaxy's namespace", () => {
    const t = opsTool("list_jobs");
    expect(t.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(t.exposure).toBe("direct");
    expect(t.namespace?.name).toBe("galaxy");
    expect((t.parameters as { required: string[] }).required).toEqual(["history_id"]);
  });
});

// galaxy-ops 0.5.0 reads a job's logs itself, so Orbit's bridge is gone and these pin its op as
// Orbit's tool offers it: the six log fields only (state and exit code are get_job_details'), each
// cut to log_bytes head and tail, with Orbit's spill still under it.
describe("get_job_logs", () => {
  it("reads the job in full and returns only the log fields the server sent", async () => {
    const seen = recordGalaxy(() => json({ ...JOB_RECORD, params: { input: "x" } }));
    const result = await runOp("get_job_logs", { job_id: JOB });
    expect(seen.map((s) => s.path)).toEqual([`/api/jobs/${JOB}`]);
    expect(seen[0].query.get("full")).toBe("true");
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      success: true,
      message: `Retrieved job logs for job '${JOB}'`,
    });
    // No state, exit code or job id: get_job_details answers those. job_stderr is absent from
    // the reply, so it is absent here rather than empty.
    expect(result.structuredContent.data).toEqual({
      stdout: "",
      stderr: "wc: input: No such file",
      tool_stdout: "",
      tool_stderr: "wc: input: No such file",
      job_stdout: "",
    });
  });

  it("drops a log the job has not written yet", async () => {
    recordGalaxy(() => json({ ...JOB_RECORD, tool_stderr: null, job_stdout: null }));
    const result = await runOp("get_job_logs", { job_id: JOB });
    expect(Object.keys(result.structuredContent.data as object).sort()).toEqual([
      "stderr",
      "stdout",
      "tool_stdout",
    ]);
  });

  it("keeps a long log's head and tail within log_bytes, and all of it at 0", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    recordGalaxy(() => json({ ...JOB_RECORD, tool_stderr: lines }));
    const cut = (await runOp("get_job_logs", { job_id: JOB, log_bytes: 1024 })).structuredContent
      .data as Record<string, string>;
    expect(cut.tool_stderr.startsWith("line 0\n")).toBe(true);
    expect(cut.tool_stderr.endsWith("line 1999")).toBe(true);
    expect(cut.tool_stderr).toMatch(/\[\.\.\. \d+ of \d+ bytes omitted \.\.\.\]/);
    expect(new TextEncoder().encode(cut.tool_stderr).length).toBeLessThan(1024 + 64);
    const whole = (await runOp("get_job_logs", { job_id: JOB, log_bytes: 0 })).structuredContent
      .data as Record<string, string>;
    expect(whole.tool_stderr).toBe(lines);
  });

  // The cut itself is galaxy-ops'; Orbit's part is getting the model's spelling of log_bytes to it.
  it("takes log_bytes as the model may send it, a string included", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    recordGalaxy(() => json({ ...JOB_RECORD, tool_stderr: lines }));
    const tool = opsTool("get_job_logs");
    const args = tool.prepareArguments!({ job_id: JOB, log_bytes: "0" }) as object;
    const result = await tool.execute("call-1", args, undefined, undefined, {} as never);
    expect((result.structuredContent.data as Record<string, string>).tool_stderr).toBe(lines);
  });

  it("spills an uncut answer too large to show whole", async () => {
    const big = "x".repeat(30 * 1024);
    recordGalaxy(() => json({ ...JOB_RECORD, tool_stderr: big }));
    const result = await runOp("get_job_logs", { job_id: JOB, log_bytes: 0 });
    const outputId = result.details.galaxy.outputId;
    expect(typeof outputId).toBe("string");
    expect(galaxyOutputStore().get(outputId!)).toContain(big);
    expect(result.content[0].text).toContain("galaxy_read_output");
  });

  it.each([".", "../histories", "not-hex!"])(
    "refuses job_id %j before asking Galaxy",
    async (jobId) => {
      const seen = recordGalaxy(() => json(JOB_RECORD));
      const result = await runOp("get_job_logs", { job_id: jobId });
      expect(seen).toEqual([]);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ success: false, errorKind: "not_found" });
      expect(result.structuredContent.message).toContain("Nothing was sent to Galaxy");
    },
  );

  it("is galaxy-ops' read-only tool, described and shaped as galaxy-ops renders it", () => {
    const t = opsTool("get_job_logs");
    expect(t.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
    expect(t.description).toBe(
      spellParamNames(describeOperation(getJobLogsOp), getJobLogsOp.input, snake),
    );
    expect(t.parameters).toEqual(renderOperation(getJobLogsOp).parameters);
    expect(Object.keys((t.parameters as { properties: object }).properties)).toEqual([
      "job_id",
      "log_bytes",
    ]);
  });
});
