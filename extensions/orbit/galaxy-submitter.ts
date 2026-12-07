/**
 * Orbit's Galaxy Submitter adapter implementing `Submitter` from
 * `registry-submitter.ts` over galaxy-ops' authenticated `GalaxyContext`.
 *
 * Design note: galaxy-ops 0.3.1's `runTool` / `invokeWorkflow` / `runUserTool`
 * do not yet expose exact wire-body digests or workflow/UDT version pinning.
 * Using `ctx.client.POST` on the same `GalaxyContext` reuses galaxy-ops' auth,
 * baseUrl, and same-origin fetch guard while guaranteeing exact `tool_version`,
 * `input_format: "legacy"`, and zero transport retries. Swap to galaxy-ops'
 * helpers directly once upstream exposes exact version pinning.
 */

import type { GalaxyContext } from "@galaxyproject/galaxy-ops";
import { GalaxyApiError, galaxyOpsContext } from "./galaxy-api";
import { normalizeServerUrl, type Spec } from "./registry";
import { buildWireRequest, isValidRunIdToken } from "./registry-submit";
import type { SubmitOutcome, Submitter, TemplateSnapshot } from "./registry-submitter";
import { fetchTemplateWith, type TemplateFetcher } from "./registry-templates";

/** HTTP statuses that prove Galaxy rejected the request before starting work. */
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 409, 422]);

type PostVerb = (
  path: string,
  init: { body: unknown },
) => Promise<{
  data?: unknown;
  error?: unknown;
  response?: { status: number; statusText?: string };
}>;

export interface GalaxySubmitterDeps {
  context?: (signal?: AbortSignal) => GalaxyContext | null;
  fetchTemplate?: TemplateFetcher;
  signal?: AbortSignal;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function stringifyError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (isRecord(err)) {
    const msg = err.err_msg ?? err.message ?? err.detail;
    if (typeof msg === "string" && msg) return msg;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

function classifyHttpStatus(
  status: number,
  message: string,
): { kind: "refused"; reason: string } | { kind: "unknown"; detail: string } {
  if (REFUSAL_STATUSES.has(status)) {
    return { kind: "refused", reason: `Galaxy HTTP ${status}: ${message}` };
  }
  return { kind: "unknown", detail: `Galaxy HTTP ${status}: ${message}` };
}

/**
 * Classify a submission error. Only explicit pre-execution 4xx rejections count
 * as `refused`; 429, 5xx, network drops, timeouts, and unknown shapes fail
 * closed to `unknown` so a potentially-accepted run is never blindly retried.
 */
export function classifySubmitError(
  err: unknown,
): { kind: "refused"; reason: string } | { kind: "unknown"; detail: string } {
  if (err instanceof GalaxyApiError) {
    return classifyHttpStatus(err.status, err.message);
  }
  if (isRecord(err) && typeof err.status === "number") {
    return classifyHttpStatus(err.status, stringifyError(err.body ?? err.message ?? err));
  }
  return { kind: "unknown", detail: stringifyError(err) };
}

function extractPartialErrors(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((e) => stringifyError(e).trim()).filter(Boolean);
  }
  if (isRecord(raw) && Object.keys(raw).length > 0) {
    return [stringifyError(raw)];
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    return [raw.trim()];
  }
  return [];
}

function resolveToolRanVersion(jobs: unknown[], expected: string): string | null {
  if (jobs.length === 0) return null;
  let firstMismatch: string | null = null;
  let sawMissing = false;
  for (const job of jobs) {
    const v =
      isRecord(job) && typeof job.tool_version === "string" && job.tool_version !== ""
        ? job.tool_version
        : null;
    if (v === null) {
      sawMissing = true;
      continue;
    }
    if (v !== expected) {
      firstMismatch ??= v;
    }
  }
  if (firstMismatch !== null) return firstMismatch;
  return sawMissing ? null : expected;
}

function parseAcceptedResponse(
  kind: "tool" | "workflow" | "udt",
  data: unknown,
  expectedVersion: string,
  requestDigest: string,
): SubmitOutcome {
  if (!isRecord(data)) {
    return { kind: "unknown", detail: "Galaxy returned a non-object 2xx submission body." };
  }

  if (kind === "workflow") {
    const id = isValidRunIdToken(data.id) ? data.id : undefined;
    if (!id) {
      return {
        kind: "unknown",
        detail: "Galaxy 2xx workflow invocation response did not contain a valid invocation id.",
      };
    }
    // Galaxy's POST /api/workflows/{id}/invocations reply does not report the
    // workflow version that ran, so report null (explicitly unverified).
    return {
      kind: "accepted",
      invocation_id: id,
      job_ids: [],
      output_ids: [],
      ran_version: null,
      request_digest: requestDigest,
    };
  }

  const rawJobs = Array.isArray(data.jobs) ? data.jobs : [];
  const jobIds: string[] = [];
  let malformedJobs = 0;
  for (const j of rawJobs) {
    if (isRecord(j) && isValidRunIdToken(j.id)) {
      jobIds.push(j.id);
    } else {
      malformedJobs++;
    }
  }
  if (jobIds.length === 0) {
    return {
      kind: "unknown",
      detail:
        malformedJobs > 0
          ? "Galaxy 2xx tool response contained only malformed job ids."
          : "Galaxy 2xx tool response contained no job ids.",
    };
  }
  const rawOutputs = Array.isArray(data.outputs) ? data.outputs : [];
  const outputIds = rawOutputs
    .map((o) => (isRecord(o) && isValidRunIdToken(o.id) ? o.id : null))
    .filter((id): id is string => id !== null);

  const partialErrors = extractPartialErrors(data.errors);
  if (malformedJobs > 0) {
    partialErrors.push(`${malformedJobs} job entry(s) in Galaxy response lacked a valid job id`);
  }

  return {
    kind: "accepted",
    job_ids: jobIds,
    output_ids: outputIds,
    ran_version: resolveToolRanVersion(rawJobs, expectedVersion),
    request_digest: requestDigest,
    ...(partialErrors.length > 0 ? { partial_errors: partialErrors } : {}),
  };
}

export function createGalaxySubmitter(deps: GalaxySubmitterDeps = {}): Submitter {
  const getCtx = deps.context ?? ((signal?: AbortSignal) => galaxyOpsContext(signal));

  return {
    async fetchTemplate(target: Spec["target"], historyId?: string): Promise<TemplateSnapshot> {
      if (deps.fetchTemplate) {
        return deps.fetchTemplate(target, historyId ?? "", deps.signal);
      }
      const ctx = getCtx(deps.signal);
      if (!ctx) {
        throw new Error("Galaxy credentials are not configured in this session.");
      }
      return fetchTemplateWith(ctx, target, historyId ?? "");
    },

    async submit(spec: Spec, template: unknown): Promise<SubmitOutcome> {
      const ctx = getCtx(deps.signal);
      if (!ctx) {
        return {
          kind: "refused",
          reason: "Galaxy credentials are not configured in this session.",
        };
      }

      if (!ctx.baseUrl || normalizeServerUrl(ctx.baseUrl) !== normalizeServerUrl(spec.server_url)) {
        return {
          kind: "refused",
          reason: `Configured Galaxy server (${ctx.baseUrl ?? "unset"}) does not match approved Spec server (${spec.server_url}).`,
        };
      }

      let wire;
      try {
        wire = buildWireRequest(spec, template);
      } catch (err) {
        return {
          kind: "refused",
          reason: `Could not build Galaxy request: ${stringifyError(err)}`,
        };
      }

      try {
        const post = ctx.client.POST as unknown as PostVerb;
        const { data, error, response } = await post(wire.endpoint, { body: wire.body });
        if (!response) {
          return { kind: "unknown", detail: "No HTTP response received from Galaxy." };
        }
        if (response.status < 200 || response.status >= 300) {
          return classifySubmitError({
            status: response.status,
            body: error ?? response.statusText,
          });
        }
        return parseAcceptedResponse(wire.kind, data, spec.target.version, wire.requestDigest);
      } catch (err) {
        return classifySubmitError(err);
      }
    },
  };
}
