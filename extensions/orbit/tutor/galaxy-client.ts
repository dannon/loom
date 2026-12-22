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
  GalaxyToolForm,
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

    async getTool(toolId: string, toolVersion?: string): Promise<GalaxyToolForm> {
      const segments = toolId.split("/");
      if (segments.some((s) => !s || s === "." || s === "..")) {
        throw new Error(`Invalid Galaxy tool_id: "${toolId}"`);
      }
      // ToolShed IDs contain slashes that Galaxy routes on, so encode each segment separately.
      const path = segments.map(encodeURIComponent).join("/");
      const version = toolVersion ? `&tool_version=${encodeURIComponent(toolVersion)}` : "";
      const url = `${base}/api/tools/${path}?io_details=true${version}`;
      return fetchJson<GalaxyToolForm>(fetchImpl, url, headers);
    },
  };
}

export interface GtnSearchResponsePayload {
  available: boolean;
  results: TutorGtnResult[];
  gtnCommit?: string;
}

export interface GalaxyDocsSearchOptions {
  baseUrl: string;
  apiKey?: string;
  collections?: string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GalaxyDocsSearchHit {
  text?: string;
  score?: number;
  collection?: string;
  source_url?: string | null;
  metadata?: Record<string, unknown>;
}

const GTN_PUBLIC_PREFIX = "https://training.galaxyproject.org/training-material/";

function fnv1aHex(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Deterministic 12-char citation ID matching `[[tutorial:ID]]` (`[a-zA-Z0-9_-]{4,64}`). */
export function makeGtnCitationId(canonicalUrl: string): string {
  const normalized = canonicalUrl.trim().toLowerCase();
  return (fnv1aHex(normalized, 0x811c9dc5) + fnv1aHex(normalized + "|gtn", 0x9e3779b9)).slice(
    0,
    12,
  );
}

function canonicalizeGtnSourceUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const normalized = `https://${parsed.host.toLowerCase()}${parsed.pathname}`;
    if (!normalized.startsWith(GTN_PUBLIC_PREFIX)) return null;
    return normalized;
  } catch {
    return null;
  }
}

function stringField(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function deriveTitleFromUrl(url: string): string {
  const rel = url.slice(GTN_PUBLIC_PREFIX.length).replace(/\.html$/i, "");
  const parts = rel.split("/").filter(Boolean);
  const slug =
    parts[parts.length - 1] === "tutorial" && parts.length >= 2
      ? parts[parts.length - 2]
      : (parts[parts.length - 1] ?? "GTN Resource");
  return slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function deriveTopicFromUrl(url: string): string | undefined {
  const rel = url.slice(GTN_PUBLIC_PREFIX.length);
  const parts = rel.split("/").filter(Boolean);
  if (parts[0] === "topics" && parts.length >= 2) return parts[1];
  if (parts[0] === "faqs" && parts.length >= 2) return parts[1];
  return undefined;
}

function buildAboutFromMetadata(meta: Record<string, unknown>): string | undefined {
  const explicit = stringField(meta, "about");
  if (explicit) return explicit;
  const parts: string[] = [];
  const objectives = stringField(meta, "objectives");
  const questions = stringField(meta, "questions");
  const keyPoints = stringField(meta, "key_points");
  if (objectives) parts.push(`Objectives: ${objectives}`);
  if (questions) parts.push(`Questions: ${questions}`);
  if (keyPoints) parts.push(`Key points: ${keyPoints}`);
  if (parts.length > 0) return parts.join(" | ");
  const faqQuestion = stringField(meta, "question");
  if (faqQuestion) return faqQuestion;
  return undefined;
}

/**
 * Search the external `galaxy-docs-search` service (`POST /v1/search`) over
 * GTN tutorials and FAQs, deduplicating chunks by canonical GTN `source_url`
 * and mapping hits onto `TutorGtnResult` for the citation gate.
 */
export async function searchGalaxyDocsGtn(
  options: GalaxyDocsSearchOptions,
  query: string,
  limit = 5,
): Promise<GtnSearchResponsePayload> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return { available: true, results: [] };
  }
  let base: string;
  try {
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Unsupported galaxy-docs-search protocol: ${parsed.protocol}`);
    }
    base = options.baseUrl.replace(/\/+$/, "");
  } catch {
    return { available: false, results: [] };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit) || 5));
  // Request extra chunks so per-document deduplication still yields up to `safeLimit` results.
  const k = Math.min(20, Math.max(safeLimit * 3, safeLimit));
  const collections =
    options.collections && options.collections.length > 0
      ? options.collections
      : ["tutorials", "faqs"];

  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const timer =
    controller && timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;

  try {
    const res = await fetchImpl(`${base}/v1/search`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query: trimmedQuery, collections, k }),
      signal: controller?.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `galaxy-docs-search POST /v1/search failed (${res.status}): ${body.slice(0, 200)}`,
      );
    }
    const raw = (await res.json()) as {
      index_version?: string | null;
      gtn_commit?: string | null;
      hits?: GalaxyDocsSearchHit[];
    };

    const byUrl = new Map<string, { score: number; result: TutorGtnResult }>();
    for (const hit of Array.isArray(raw.hits) ? raw.hits : []) {
      const canonicalUrl = canonicalizeGtnSourceUrl(hit.source_url);
      if (!canonicalUrl) continue;
      const score = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;
      const existing = byUrl.get(canonicalUrl);
      if (existing && existing.score >= score) continue;

      const meta =
        hit.metadata && typeof hit.metadata === "object"
          ? (hit.metadata as Record<string, unknown>)
          : {};
      const title =
        stringField(meta, "title") ??
        stringField(meta, "question") ??
        deriveTitleFromUrl(canonicalUrl);
      const topic = stringField(meta, "topic") ?? deriveTopicFromUrl(canonicalUrl);
      const about = buildAboutFromMetadata(meta);
      const rawText = typeof hit.text === "string" ? hit.text.replace(/\s+/g, " ").trim() : "";
      const excerpt = rawText.length > 400 ? `${rawText.slice(0, 397).trimEnd()}...` : rawText;

      byUrl.set(canonicalUrl, {
        score,
        result: {
          id: makeGtnCitationId(canonicalUrl),
          title,
          url: canonicalUrl,
          excerpt,
          ...(about ? { about } : {}),
          ...(topic ? { topic } : {}),
        },
      });
    }

    const results = [...byUrl.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit)
      .map((entry) => entry.result);

    const version =
      (typeof raw.gtn_commit === "string" && raw.gtn_commit.trim()) ||
      (typeof raw.index_version === "string" && raw.index_version.trim()) ||
      undefined;

    return {
      available: true,
      results,
      gtnCommit: version,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
