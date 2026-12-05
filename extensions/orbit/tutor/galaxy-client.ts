/**
 * Thin Galaxy REST adapter implementing `GalaxyReadClient` over Galaxy's
 * PROPOSE-tier read routes. Works in both Node runners and browser contexts
 * because it only depends on `fetch`.
 */

import { isGalaxyEncodedId } from "../galaxy-api";
import type {
  GalaxyDatasetDetails,
  GalaxyHistoryItem,
  GalaxyJobParametersDisplay,
  GalaxyJobSummary,
  GalaxyProvenance,
  GalaxyReadClient,
  TutorGtnResult,
} from "./types";

export interface GalaxyHttpOptions {
  baseUrl: string;
  /** Either an Authorization Bearer turn token or an x-api-key header. */
  headers: Record<string, string>;
  fetchImpl?: typeof fetch;
}

function assertEncodedId(label: string, id: string): string {
  if (!isGalaxyEncodedId(id)) {
    throw new Error(`Invalid Galaxy ${label}: "${id}"`);
  }
  return id;
}

async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<T> {
  const res = await fetchImpl(url, { method: "GET", headers });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Galaxy GET ${url} failed (${res.status}): ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export function createGalaxyReadClient(options: GalaxyHttpOptions): GalaxyReadClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { Accept: "application/json", ...options.headers };

  return {
    async getHistoryContents(historyId: string): Promise<GalaxyHistoryItem[]> {
      const hid = assertEncodedId("history_id", historyId);
      const url = `${base}/api/histories/${hid}/contents?details=all`;
      return fetchJson<GalaxyHistoryItem[]>(fetchImpl, url, headers);
    },

    async getDataset(datasetId: string): Promise<GalaxyDatasetDetails> {
      const did = assertEncodedId("dataset_id", datasetId);
      return fetchJson<GalaxyDatasetDetails>(fetchImpl, `${base}/api/datasets/${did}`, headers);
    },

    async getDatasetText(datasetId: string): Promise<string> {
      const did = assertEncodedId("dataset_id", datasetId);
      const url = `${base}/api/datasets/${did}/get_content_as_text`;
      const data = await fetchJson<{ item_data?: string } | string>(fetchImpl, url, headers);
      if (typeof data === "string") return data;
      return data?.item_data ?? "";
    },

    async getProvenance(historyId: string, datasetId: string): Promise<GalaxyProvenance | null> {
      const hid = assertEncodedId("history_id", historyId);
      const did = assertEncodedId("dataset_id", datasetId);
      const url = `${base}/api/histories/${hid}/contents/${did}/provenance`;
      try {
        return await fetchJson<GalaxyProvenance>(fetchImpl, url, headers);
      } catch {
        return null;
      }
    },

    async listJobs(historyId: string): Promise<GalaxyJobSummary[]> {
      const hid = assertEncodedId("history_id", historyId);
      // view=element includes inputs/outputs required for upstream lineage scoring.
      const url = `${base}/api/jobs?history_id=${encodeURIComponent(hid)}&view=element&order_by=create_time&limit=200`;
      return fetchJson<GalaxyJobSummary[]>(fetchImpl, url, headers);
    },

    async getJob(jobId: string): Promise<GalaxyJobSummary> {
      const jid = assertEncodedId("job_id", jobId);
      return fetchJson<GalaxyJobSummary>(fetchImpl, `${base}/api/jobs/${jid}?full=true`, headers);
    },

    async getJobParametersDisplay(jobId: string): Promise<GalaxyJobParametersDisplay> {
      const jid = assertEncodedId("job_id", jobId);
      return fetchJson<GalaxyJobParametersDisplay>(
        fetchImpl,
        `${base}/api/jobs/${jid}/parameters_display`,
        headers,
      );
    },
  };
}

export interface GtnSearchResponsePayload {
  available: boolean;
  results: TutorGtnResult[];
  gtnCommit?: string;
}

/**
 * Search Galaxy's commit-pinned SQLite GTN index via the PROPOSE-tier API route
 * (`GET /api/gtn/search`). Keeps sandboxed turns egress-free and deterministic.
 */
export async function searchGalaxyGtnIndex(
  options: GalaxyHttpOptions,
  query: string,
  limit = 5,
  endpointPath = "/api/gtn/search",
): Promise<GtnSearchResponsePayload> {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = { Accept: "application/json", ...options.headers };
  const safePath =
    endpointPath.startsWith("/api/") && !endpointPath.includes("..")
      ? endpointPath.split("?")[0]
      : "/api/gtn/search";
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const raw = await fetchJson<{
    available?: boolean;
    results?: TutorGtnResult[];
    gtnCommit?: string;
    gtn_commit?: string;
  }>(fetchImpl, `${base}${safePath}?${params.toString()}`, headers);
  return {
    available: raw.available !== false,
    results: Array.isArray(raw.results) ? raw.results : [],
    gtnCommit: raw.gtnCommit ?? raw.gtn_commit ?? undefined,
  };
}
