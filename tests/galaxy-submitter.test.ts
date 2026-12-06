import { createGalaxyContext } from "@galaxyproject/galaxy-ops";
import { describe, expect, it, vi } from "vitest";
import {
  classifySubmitError,
  createGalaxySubmitter,
} from "../extensions/orbit/galaxy-submitter";
import { GalaxyApiError } from "../extensions/orbit/galaxy-api";
import type { Spec } from "../extensions/orbit/registry";

const SERVER = "https://usegalaxy.org";
const HISTORY = "0123456789abcdef";
const NOW = "2026-12-05T22:00:00.000Z";

const TOOL_TEMPLATE = {
  id: "toolshed.g2.bx.psu.edu/repos/iuc/fastp/fastp/0.23.4+galaxy0",
  version: "0.23.4+galaxy0",
  inputs: [{ name: "reads", type: "data", format: ["fastqsanger"], optional: false }],
};

const WORKFLOW_TEMPLATE = {
  workflow: { id: "wf1234567890abcd", version: 3, name: "RNA-seq" },
  slots: [
    { step_index: 0, label: "Reads", input_type: "data_collection", optional: false },
    { step_index: 1, label: "MinQual", input_type: "parameter", optional: false },
  ],
};

const UDT_TEMPLATE = {
  id: "udt-1",
  uuid: "11111111-2222-3333-4444-555555555555",
  tool_id: "my_custom_tool",
  representation: {
    class: "GalaxyUserTool",
    version: "1.0.0",
    inputs: [{ name: "infile", type: "data", format: ["tabular"], optional: false }],
  },
};

function toolSpec(overrides: Partial<Spec> = {}): Spec {
  return {
    target: { kind: "tool", tool_id: TOOL_TEMPLATE.id, version: TOOL_TEMPLATE.version },
    server_url: SERVER,
    history_id: HISTORY,
    inputs: [{ slot: "reads", src: "hda", id: "aaaaaaaaaaaaaaaa", required: true }],
    overrides: [],
    template_ref: { digest: "a".repeat(64), fetched_at: NOW, version: TOOL_TEMPLATE.version },
    predicate: { kind: "manual" },
    assertions: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readFetchRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<{ url: string; method: string; body: Record<string, unknown> }> {
  if (input instanceof Request) {
    return {
      url: input.url,
      method: input.method,
      body: (await input.clone().json()) as Record<string, unknown>,
    };
  }
  return {
    url: typeof input === "string" ? input : input.href,
    method: init?.method ?? "GET",
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  };
}

describe("classifySubmitError", () => {
  it("classifies explicit pre-execution 4xx rejections as refused", () => {
    for (const status of [400, 401, 403, 404, 409, 422]) {
      const res = classifySubmitError(new GalaxyApiError(status, "rejected", "Bad"));
      expect(res.kind).toBe("refused");
    }
  });

  it("fails closed to unknown on 429, 5xx, network errors, aborts, and unknown errors", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      const res = classifySubmitError(new GalaxyApiError(status, "gateway", "Err"));
      expect(res.kind).toBe("unknown");
    }
    expect(classifySubmitError(new TypeError("fetch failed")).kind).toBe("unknown");
    expect(classifySubmitError(new DOMException("aborted", "AbortError")).kind).toBe("unknown");
    expect(classifySubmitError(new Error("mystery")).kind).toBe("unknown");
  });
});

describe("createGalaxySubmitter", () => {
  it("submits a tool once over POST /api/tools with exact tool_version and checks every job version", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = await readFetchRequest(input, init);
      expect(req.url).toBe(`${SERVER}/api/tools`);
      expect(req.method).toBe("POST");
      expect(req.body.tool_version).toBe(TOOL_TEMPLATE.version);
      expect(req.body.input_format).toBe("legacy");
      return jsonResponse({
        jobs: [
          { id: "job1", tool_version: TOOL_TEMPLATE.version },
          { id: "job2", tool_version: TOOL_TEMPLATE.version },
        ],
        outputs: [{ id: "out1" }, { id: "out2" }],
      });
    });

    const submitter = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "test-key",
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
    });

    const outcome = await submitter.submit(toolSpec(), TOOL_TEMPLATE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      kind: "accepted",
      job_ids: ["job1", "job2"],
      output_ids: ["out1", "out2"],
      ran_version: TOOL_TEMPLATE.version,
    });
  });

  it("never masks a version mismatch on a later mapped job or absent version", async () => {
    const fetchMismatch = vi.fn(async () =>
      jsonResponse({
        jobs: [
          { id: "job1", tool_version: TOOL_TEMPLATE.version },
          { id: "job2", tool_version: "0.24.0+galaxy0" },
        ],
        outputs: [{ id: "out1" }],
      }),
    );
    const s1 = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMismatch as unknown as typeof fetch,
        }),
    });
    const out1 = await s1.submit(toolSpec(), TOOL_TEMPLATE);
    expect(out1.kind).toBe("accepted");
    if (out1.kind === "accepted") {
      expect(out1.ran_version).toBe("0.24.0+galaxy0");
    }

    const fetchMissing = vi.fn(async () =>
      jsonResponse({
        jobs: [{ id: "job1", tool_version: TOOL_TEMPLATE.version }, { id: "job2" }],
        outputs: [{ id: "out1" }],
      }),
    );
    const s2 = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMissing as unknown as typeof fetch,
        }),
    });
    const out2 = await s2.submit(toolSpec(), TOOL_TEMPLATE);
    expect(out2.kind).toBe("accepted");
    if (out2.kind === "accepted") {
      expect(out2.ran_version).toBeNull();
    }
  });

  it("submits a workflow invocation and reports ran_version: null (unverified)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = await readFetchRequest(input, init);
      expect(req.url).toBe(`${SERVER}/api/workflows/wf1234567890abcd/invocations`);
      expect(req.method).toBe("POST");
      expect(req.body.history).toBe(`hist_id=${HISTORY}`);
      expect(req.body.inputs_by).toBe("step_index");
      expect(req.body.version).toBe(3);
      return jsonResponse({ id: "inv-abc123", state: "new" });
    });

    const submitter = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
    });
    const spec: Spec = {
      target: { kind: "workflow", workflow_id: "wf1234567890abcd", version: "3" },
      server_url: SERVER,
      history_id: HISTORY,
      inputs: [{ slot: "0", src: "hdca", id: "bbbbbbbbbbbbbbbb", required: true }],
      overrides: [{ param: "1", value: 20, rationale: "min qual" }],
      template_ref: { digest: "a".repeat(64), fetched_at: NOW, version: "3" },
      predicate: { kind: "manual" },
      assertions: [],
    };
    const outcome = await submitter.submit(spec, WORKFLOW_TEMPLATE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      kind: "accepted",
      invocation_id: "inv-abc123",
      job_ids: [],
      output_ids: [],
      ran_version: null,
    });
  });

  it("submits a UDT via POST /api/tools carrying tool_uuid", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = await readFetchRequest(input, init);
      expect(req.url).toBe(`${SERVER}/api/tools`);
      expect(req.method).toBe("POST");
      expect(req.body.tool_uuid).toBe(UDT_TEMPLATE.uuid);
      return jsonResponse({
        jobs: [{ id: "job-udt-1", tool_version: "1.0.0" }],
        outputs: [{ id: "out-udt-1" }],
      });
    });

    const submitter = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
    });
    const spec: Spec = {
      target: {
        kind: "udt",
        tool_uuid: UDT_TEMPLATE.uuid,
        version: "1.0.0",
        definition_digest: "c".repeat(64),
      },
      server_url: SERVER,
      history_id: HISTORY,
      inputs: [{ slot: "infile", src: "hda", id: "aaaaaaaaaaaaaaaa", required: true }],
      overrides: [],
      template_ref: { digest: "a".repeat(64), fetched_at: NOW, version: "1.0.0" },
      predicate: { kind: "manual" },
      assertions: [],
    };
    const outcome = await submitter.submit(spec, UDT_TEMPLATE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      kind: "accepted",
      job_ids: ["job-udt-1"],
      output_ids: ["out-udt-1"],
      ran_version: "1.0.0",
    });
  });

  it("never retries on 502, 503, or network drop, and treats malformed 2xx as unknown", async () => {
    for (const handler of [
      () => Promise.resolve(jsonResponse({ err_msg: "bad gateway" }, 502)),
      () => Promise.resolve(jsonResponse({ err_msg: "unavailable" }, 503)),
      () => Promise.reject(new TypeError("network down")),
      () => Promise.resolve(jsonResponse({ unexpected: true }, 200)),
    ]) {
      const fetchMock = vi.fn(handler);
      const submitter = createGalaxySubmitter({
        context: () =>
          createGalaxyContext({
            baseUrl: SERVER,
            apiKey: "k",
            fetchImpl: fetchMock as unknown as typeof fetch,
          }),
      });
      const out = await submitter.submit(toolSpec(), TOOL_TEMPLATE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(out.kind).toBe("unknown");
    }
  });

  it("refuses before POST when configured Galaxy server disagrees with spec.server_url", async () => {
    const fetchMock = vi.fn();
    const submitter = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: "https://usegalaxy.eu",
          apiKey: "k",
          fetchImpl: fetchMock as unknown as typeof fetch,
        }),
    });
    const out = await submitter.submit(toolSpec(), TOOL_TEMPLATE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.kind).toBe("refused");
  });

  it("classifies HTTP 400/403/404/422 responses from real createGalaxyContext as refused with single call", async () => {
    for (const status of [400, 403, 404, 422]) {
      const fetchMock = vi.fn(async () => jsonResponse({ err_msg: `bad ${status}` }, status));
      const submitter = createGalaxySubmitter({
        context: () =>
          createGalaxyContext({
            baseUrl: SERVER,
            apiKey: "k",
            fetchImpl: fetchMock as unknown as typeof fetch,
          }),
      });
      const out = await submitter.submit(toolSpec(), TOOL_TEMPLATE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(out.kind).toBe("refused");
      if (out.kind === "refused") expect(out.reason).toContain(`HTTP ${status}`);
    }
  });

  it("surfaces partial_errors on HTTP 200 with data.errors or malformed jobs, and rejects control-char IDs", async () => {
    const fetchPartial = vi.fn(async () =>
      jsonResponse({
        jobs: [{ id: "job-ok-1", tool_version: TOOL_TEMPLATE.version }],
        outputs: [{ id: "out-1" }],
        errors: ["element 2 failed"],
      }),
    );
    const sPartial = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchPartial as unknown as typeof fetch,
        }),
    });
    const outPartial = await sPartial.submit(toolSpec(), TOOL_TEMPLATE);
    expect(outPartial.kind).toBe("accepted");
    if (outPartial.kind === "accepted") {
      expect(outPartial.job_ids).toEqual(["job-ok-1"]);
      expect(outPartial.partial_errors).toEqual(["element 2 failed"]);
    }

    const fetchMalformed = vi.fn(async () =>
      jsonResponse({
        jobs: [{ id: "job-ok-1", tool_version: TOOL_TEMPLATE.version }, { state: "error" }],
        outputs: [],
      }),
    );
    const sMalformed = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchMalformed as unknown as typeof fetch,
        }),
    });
    const outMalformed = await sMalformed.submit(toolSpec(), TOOL_TEMPLATE);
    expect(outMalformed.kind).toBe("accepted");
    if (outMalformed.kind === "accepted") {
      expect(outMalformed.partial_errors?.length).toBeGreaterThan(0);
    }

    const fetchBadId = vi.fn(async () =>
      jsonResponse({
        jobs: [{ id: "bad\nid", tool_version: TOOL_TEMPLATE.version }],
        outputs: [],
      }),
    );
    const sBadId = createGalaxySubmitter({
      context: () =>
        createGalaxyContext({
          baseUrl: SERVER,
          apiKey: "k",
          fetchImpl: fetchBadId as unknown as typeof fetch,
        }),
    });
    expect((await sBadId.submit(toolSpec(), TOOL_TEMPLATE)).kind).toBe("unknown");
  });
});
