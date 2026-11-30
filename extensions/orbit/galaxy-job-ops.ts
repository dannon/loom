/**
 * Orbit's job reads where galaxy-ops' own operation answers a different question than the model
 * has been asking, kept under galaxy-ops' names so they run through the same wrapper as every
 * other Galaxy tool: one envelope, the same failure kinds and deadline.
 *
 * galaxy-ops 0.5.0 ships get_job_details by job id, list_jobs and get_job_logs. Its
 * get_job_details is Orbit's old bridge, so that bridge is gone. The other two stay, each
 * replacing galaxy-ops' operation of the same name:
 *
 * - list_jobs keeps Orbit's tool: one history's jobs, newest first by create_time, a page capped at
 *   500 with the `pagination` block the namespace tells the model to read. It asks Galaxy through
 *   galaxy-ops' own list_jobs, which has no history requirement, cap or pagination.
 * - get_job_logs keeps answering the job's state and exit code beside every log, uncut (an
 *   oversized answer is spilled to galaxy_read_output like any other). galaxy-ops' answers only
 *   the six log fields, each cut to a byte budget.
 */
import {
  GalaxyValidationError,
  httpError,
  listJobsOp as galaxyListJobsOp,
  type AnyOperation,
  type GalaxyContext,
} from "@galaxyproject/galaxy-ops";
import { isGalaxyEncodedId } from "./galaxy-api";
import type { GalaxyOpArgs } from "./galaxy-op-policy";
import type { GalaxyBridge } from "./galaxy-ops-tools";

/** A job id is a URL path segment; anything else could walk the URL to another endpoint. */
function encodedJobId(jobId: string): string {
  if (!isGalaxyEncodedId(jobId)) {
    throw new GalaxyValidationError(
      `job_id '${jobId}' is not a Galaxy job id. Job ids are the hexadecimal strings run_tool and list_jobs return; pass one back exactly.`,
    );
  }
  return jobId;
}

async function fetchJob(
  ctx: GalaxyContext,
  jobId: string,
  full: boolean,
): Promise<Record<string, unknown>> {
  const { data, error, response } = await ctx.client.GET("/api/jobs/{job_id}", {
    params: { path: { job_id: jobId }, ...(full ? { query: { full: true } } : {}) },
  });
  if (error || !data) throw httpError(response, error);
  return data as Record<string, unknown>;
}

/** The model's snake_case keys under these operations' camelCase ones. */
const renamed =
  (names: Record<string, string>) =>
  (args: GalaxyOpArgs): GalaxyOpArgs =>
    Object.fromEntries(Object.entries(args).map(([k, v]) => [names[k] ?? k, v]));

const JOB_ID_PARAMETER = {
  type: "string",
  description: "Galaxy job id, as run_tool or list_jobs returns it.",
} as const;

const LIST_JOBS_LIMIT = { default: 50, max: 500 } as const;

function wholeNumber(name: string, value: unknown, fallback: number, max?: number): number {
  if (value === undefined || value === null) return fallback;
  const ok =
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= (max === undefined ? 0 : 1) &&
    (max === undefined || value <= max);
  if (!ok) {
    const range = max === undefined ? "0 or greater" : `from 1 to ${max}`;
    throw new GalaxyValidationError(`${name} must be a whole number ${range} (got ${value}).`);
  }
  return value;
}

interface ListJobsInput {
  historyId?: unknown;
  limit?: unknown;
  offset?: unknown;
}

const listJobsOp = {
  name: "list_jobs",
  domain: "jobs",
  summary:
    "List the jobs in a history, newest first: each row's id, tool_id, state and create_time. Use it to find the job behind a step or to see what is still running; get_job_details and get_job_logs take a row's id.",
  input: {},
  readOnly: true,
  async run(i: ListJobsInput, ctx: GalaxyContext): Promise<unknown[]> {
    if (typeof i.historyId !== "string" || i.historyId === "") {
      throw new GalaxyValidationError("list_jobs needs history_id.");
    }
    const limit = wholeNumber("limit", i.limit, LIST_JOBS_LIMIT.default, LIST_JOBS_LIMIT.max);
    const offset = wholeNumber("offset", i.offset, 0);
    // galaxy-ops' own read, which refuses a reply that is not a list.
    return galaxyListJobsOp.run(
      {
        historyId: i.historyId,
        view: "collection",
        orderBy: "create_time",
        // Galaxy sends no total, so one row past the page is how project knows another exists.
        limit: limit + 1,
        offset,
      },
      ctx,
    );
  },
  project: (rows: unknown[], i: ListJobsInput) => {
    // run already refused anything these would throw on.
    const limit = wholeNumber("limit", i.limit, LIST_JOBS_LIMIT.default, LIST_JOBS_LIMIT.max);
    const offset = wholeNumber("offset", i.offset, 0);
    const page = rows.slice(0, limit);
    const hasNext = rows.length > limit;
    const next = offset + page.length;
    return {
      data: page,
      message: `Retrieved ${page.length} jobs for history '${String(i.historyId)}'`,
      count: page.length,
      pagination: {
        // A lower bound: Galaxy's job index does not count the rest.
        total_items: offset + rows.length,
        returned_items: page.length,
        limit,
        offset,
        has_next: hasNext,
        has_previous: offset > 0,
        next_offset: hasNext ? next : null,
        previous_offset: offset > 0 ? Math.max(0, offset - limit) : null,
        helper_text:
          `Showing ${page.length} jobs from offset ${offset}. ` +
          (hasNext ? `Use offset=${next} for the next page.` : "This is the last page."),
      },
    };
  },
  failure: {
    shape: "raise-for-status",
    action: "List jobs",
    context: (i: ListJobsInput) => ({ history_id: i.historyId }),
  },
};

export const listJobsBridge: GalaxyBridge = {
  op: listJobsOp as unknown as AnyOperation,
  parameters: {
    type: "object",
    properties: {
      history_id: { type: "string", description: "Encoded id of the history whose jobs to list." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: LIST_JOBS_LIMIT.max,
        default: LIST_JOBS_LIMIT.default,
        description: `Most jobs to return (default ${LIST_JOBS_LIMIT.default}, at most ${LIST_JOBS_LIMIT.max}).`,
      },
      offset: {
        type: "integer",
        minimum: 0,
        default: 0,
        description: "Jobs to skip from the newest, for the next page (default 0).",
      },
    },
    required: ["history_id"],
    additionalProperties: false,
  },
  inputOf: renamed({ history_id: "historyId" }),
};

/** Every log a job can carry, as `GET /api/jobs/{id}?full=true` names them. */
const LOG_FIELDS = [
  "state",
  "exit_code",
  "stdout",
  "stderr",
  "job_stdout",
  "job_stderr",
  "tool_stdout",
  "tool_stderr",
] as const;

interface JobLogsInput {
  jobId?: unknown;
}

const getJobLogsOp = {
  name: "get_job_logs",
  domain: "jobs",
  summary:
    "Get a job's state, exit code and logs: stdout and stderr as the tool and as Galaxy's job runner wrote them. Read these to see why a job failed.",
  input: {},
  readOnly: true,
  async run(i: JobLogsInput, ctx: GalaxyContext): Promise<Record<string, unknown>> {
    if (typeof i.jobId !== "string") throw new GalaxyValidationError("get_job_logs needs job_id.");
    const jobId = encodedJobId(i.jobId);
    const job = await fetchJob(ctx, jobId, true);
    // Only what the server sent: an absent log is not an empty one.
    const out: Record<string, unknown> = { job_id: jobId };
    for (const key of LOG_FIELDS) if (key in job) out[key] = job[key];
    return out;
  },
  project: (_out: unknown, i: JobLogsInput) => ({
    message: `Retrieved logs for job '${String(i.jobId)}'`,
  }),
  failure: {
    shape: "raise-for-status",
    action: "Get job logs",
    context: (i: JobLogsInput) => ({ job_id: i.jobId }),
  },
};

export const getJobLogsBridge: GalaxyBridge = {
  op: getJobLogsOp as unknown as AnyOperation,
  parameters: {
    type: "object",
    properties: { job_id: JOB_ID_PARAMETER },
    required: ["job_id"],
    additionalProperties: false,
  },
  inputOf: renamed({ job_id: "jobId" }),
};
