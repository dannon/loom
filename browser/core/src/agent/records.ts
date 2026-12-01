/**
 * The records a brand keeps attached to a history: Galaxy pages named after the session that owns
 * each, so a session the browser no longer holds can be found again through its history.
 */
import { query, type Galaxy } from "./galaxy";
import { DEFAULT_BRAND, type Brand } from "./brand";

type Page = Record<string, any>;

/** The slug of a session's record page: the brand's, then the session's id. */
export const slugForSession = (sessionId: string, brand: Brand = DEFAULT_BRAND) =>
  `${brand.id}-${sessionId}`;

/**
 * A record of this brand's attached to a history: the session that owns it, found again through the
 * history it was started on once the browser holds nothing of that session.
 */
export interface RecordSummary {
  pageId: string;
  sessionId: string;
  title: string;
  created: string;
  updated: string;
}

/**
 * A record the flavor's previous version wrote (Brand.previousRecords), in a form Orbit doesn't
 * read: to read in Galaxy, never to continue, so it has no session to continue.
 */
export interface PreviousRecord {
  pageId: string;
  title: string;
  updated: string;
}

/**
 * The brand's records Galaxy keeps attached to `historyId`, and apart from them its previous
 * version's, each most recently updated first.
 */
export async function recordsOn(
  galaxy: Galaxy,
  historyId: string,
  brand: Brand = DEFAULT_BRAND,
): Promise<{ records: RecordSummary[]; previous: PreviousRecord[] }> {
  const prefix = slugForSession("", brand);
  const pages: unknown = await galaxy.get(`api/pages${query({ history_id: historyId })}`);
  const records: RecordSummary[] = [];
  const previous: PreviousRecord[] = [];
  for (const page of Array.isArray(pages) ? (pages as Page[]) : []) {
    if (page.deleted) continue;
    const slug = typeof page.slug === "string" ? page.slug : "";
    const own = slug.startsWith(prefix) ? slug.slice(prefix.length) : "";
    const kept = {
      pageId: String(page.id),
      title: String(page.title ?? page.slug),
      updated: String(page.update_time ?? ""),
    };
    if (own) {
      records.push({ ...kept, sessionId: own, created: String(page.create_time ?? "") });
    } else if (brand.previousRecords?.some((pattern) => pattern.test(slug))) {
      previous.push(kept);
    }
  }
  const newest = (a: { updated: string }, b: { updated: string }) =>
    b.updated.localeCompare(a.updated);
  return { records: records.sort(newest), previous: previous.sort(newest) };
}
