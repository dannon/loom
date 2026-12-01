import { describe, expect, it } from "vitest";

import { renderEarlier } from "./earlier-notice";

const BRAND = { id: "olit", name: "Olit" };
const ROOT = "https://galaxy.test/";
const OLD = {
  pageId: "f2a9c1b07d3e4a21",
  sessionId: "olit-0d4c0a3e-5f1b-4c2d-9e8f-112233445566",
  title: "Olit Notebook (RNA-seq)",
  created: "2026-10-01T10:00:00",
  updated: "2026-10-02T10:00:00",
  previous: true as const,
};

function memory(seed: Record<string, string> = {}) {
  const kept = new Map(Object.entries(seed));
  return {
    kept,
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
}

function rendered(earlier: Parameters<typeof renderEarlier>[1], preferences = memory()) {
  const line = document.createElement("div");
  document.body.append(line);
  const shown = renderEarlier(line, earlier, { brand: BRAND, galaxyRoot: ROOT, preferences });
  return { line, shown, preferences };
}

describe("the notice about the previous version", () => {
  it("says the previous version's conversations are kept, and where its notebooks are", () => {
    const { line, shown } = rendered({ store: "olit-u1", records: [] });
    expect(shown).toBe(true);
    expect(line.textContent).toContain("conversations from the previous version of Olit");
    expect(line.textContent).toContain("not lost");
    expect(line.textContent).toContain("won't follow them up");
    expect(line.querySelector("a")?.getAttribute("href")).toBe("https://galaxy.test/pages/list");
  });

  it("lists the previous version's notebooks on this history as read-only Galaxy links", () => {
    const { line } = rendered({ store: "olit-u1", records: [OLD] });
    expect(line.textContent).toContain("listed below and open read-only");
    const links = Array.from(line.querySelectorAll<HTMLAnchorElement>(".earlier-records a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      `https://galaxy.test/published/page?id=${OLD.pageId}`,
    ]);
    expect(links[0].textContent).toContain("Olit Notebook (RNA-seq)");
    expect(links[0].target).toBe("_blank");
    // No button to continue one: they're not this version's to add to.
    expect(line.querySelector(".earlier-records button")).toBeNull();
  });

  it("stops mentioning the conversations once dismissed, for that database", () => {
    const { line, preferences } = rendered({ store: "olit-u1", records: [] });
    (line.querySelector("button") as HTMLButtonElement).click();
    expect(preferences.kept.get("olit:earlier-dismissed:olit-u1")).toBe("1");
    expect(line.isConnected).toBe(false);
    expect(rendered({ store: "olit-u1", records: [] }, preferences).shown).toBe(false);
    expect(rendered({ store: "olit-u2", records: [] }, preferences).shown).toBe(true);
  });

  it("still lists the notebooks after the conversations were dismissed", () => {
    const preferences = memory({ "olit:earlier-dismissed:olit-u1": "1" });
    const { line, shown } = rendered({ store: "olit-u1", records: [OLD] }, preferences);
    expect(shown).toBe(true);
    expect(line.textContent).not.toContain("conversations from the previous version");
    expect(line.querySelectorAll(".earlier-records li")).toHaveLength(1);
  });

  it("shows a notebook without a link when its id isn't one Galaxy links", () => {
    const { line } = rendered({ records: [{ ...OLD, pageId: "p1" }] });
    expect(line.querySelector(".earlier-records a")).toBeNull();
    expect(line.querySelector(".earlier-records li")?.textContent).toContain("Olit Notebook");
  });

  it("says nothing when there is nothing to say", () => {
    expect(rendered({ records: [] }).shown).toBe(false);
  });

  it("shows anyway when the browser refuses to keep the preference", () => {
    const refusing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const line = document.createElement("div");
    expect(
      renderEarlier(
        line,
        { store: "olit-u1", records: [] },
        {
          brand: BRAND,
          galaxyRoot: ROOT,
          preferences: refusing,
        },
      ),
    ).toBe(true);
    (line.querySelector("button") as HTMLButtonElement).click();
  });
});
