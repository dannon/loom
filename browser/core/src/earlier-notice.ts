/**
 * What the page tells a user upgrading from the flavor's previous version, which kept its
 * conversations in a database of its own and its records in a form Orbit's brain doesn't read:
 * that those conversations are kept, not lost, and where the previous version's records are.
 */
import { galaxyArtifactUrl } from "../../../shared/galaxy-artifact-links.js";
import type { Brand } from "./agent/brand";
import type { WorkerMessage } from "./agent/worker";
import { localTime } from "./galaxy-time";

/** What the worker said the previous version left. */
export type Earlier = Omit<Extract<WorkerMessage, { type: "earlier" }>, "type">;

type Preferences = Pick<globalThis.Storage, "getItem" | "setItem">;

const dismissedKey = (brand: Brand, store: string) => `${brand.id}:earlier-dismissed:${store}`;

/** A blocked store only costs the preference: the notice shows again next time. */
function dismissed(preferences: Preferences | undefined, key: string): boolean {
  try {
    return preferences?.getItem(key) === "1";
  } catch {
    return false;
  }
}

function dismiss(preferences: Preferences | undefined, key: string): void {
  try {
    preferences?.setItem(key, "1");
  } catch {
    // Nothing to do: it shows again on the next launch.
  }
}

function paragraph(text: string): HTMLElement {
  const p = document.createElement("div");
  p.className = "earlier-notice-text";
  p.textContent = text;
  return p;
}

function link(text: string, href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.textContent = text;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

/**
 * Fill `line` with what `earlier` says, or leave it empty (and return false) when there is nothing
 * to say: no records on this history, and no database or one the user has said not to mention again.
 */
export function renderEarlier(
  line: HTMLElement,
  earlier: Earlier,
  options: { brand: Brand; galaxyRoot: string; preferences?: Preferences },
): boolean {
  const { brand, galaxyRoot, preferences } = options;
  const key = earlier.store ? dismissedKey(brand, earlier.store) : undefined;
  // The key to dismiss the conversations part by, while it shows.
  const conversations = key !== undefined && !dismissed(preferences, key) ? key : undefined;
  if (!conversations && !earlier.records.length) return false;
  line.classList.add("earlier-notice");

  if (conversations) {
    const about = document.createElement("div");
    about.append(
      paragraph(
        `Your conversations from the previous version of ${brand.name} are still kept in this ` +
          "browser, not lost, but this version starts its own and doesn't show them. Galaxy jobs " +
          "they started still finish in your histories; this version won't follow them up.",
      ),
    );
    const where = paragraph(
      earlier.records.length
        ? "Its notebooks on this history are listed below and open read-only in Galaxy."
        : "Its notebooks are still in Galaxy, under ",
    );
    if (!earlier.records.length) {
      const pages = new URL("pages/list", `${galaxyRoot.replace(/\/+$/, "")}/`).href;
      where.append(link("Pages", pages), ".");
    }
    about.append(where);
    const hide = document.createElement("button");
    hide.className = "plan-btn";
    hide.textContent = "Don't show this again";
    hide.addEventListener("click", () => {
      dismiss(preferences, conversations);
      about.remove();
      if (!line.childElementCount) line.remove();
    });
    about.append(hide);
    line.append(about);
  }

  if (earlier.records.length) {
    const list = document.createElement("div");
    list.className = "earlier-records";
    list.append(
      paragraph(
        `Notebooks from the previous version of ${brand.name} on this history (read-only; this ` +
          "version doesn't add to them):",
      ),
    );
    const items = document.createElement("ul");
    for (const record of earlier.records) {
      const item = document.createElement("li");
      const label = `${record.title} (updated ${localTime(record.updated)})`;
      const url = galaxyArtifactUrl(galaxyRoot, "page", record.pageId);
      item.append(url ? link(label, url) : label);
      items.append(item);
    }
    list.append(items);
    line.append(list);
  }
  return true;
}
