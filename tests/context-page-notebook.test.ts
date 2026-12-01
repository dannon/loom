/**
 * Under a page record (the browser worker) the notebook is the conversation's Galaxy page, and
 * the only way into it is update_page: there is no notebook.md, and no Edit or Write. The prompt
 * has to say so, the model has to be told that its first write makes the conversation's page,
 * and the refusals the record tools hand back have to point at the page. The desktop's words are pinned by the
 * system-prompt goldens, which this leaves alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupContextInjection } from "../extensions/orbit/context";
import { setRecordStore } from "../extensions/orbit/record-store";
import { createPageRecordStore } from "../extensions/orbit/record-store-page";
import { resetState, setNotebookPath } from "../extensions/orbit/state";
import { unknownAnchorMessage } from "../extensions/orbit/notebook-anchors";
import {
  profileFromEnv,
  setCapabilityProfile,
  type CapabilityProfile,
} from "../shared/capability-profile.js";
import { json, recordGalaxy } from "./galaxy-test-helpers";

const KEY = "/conversations/c1/notebook.md";

const PAGE_PROFILE: CapabilityProfile = {
  shell: false,
  files: false,
  notebook: "page",
  network: true,
  mcpServers: false,
  ui: "worker",
  python: true,
  galaxy: "write",
};

type Msg = { role: string; customType?: string; content?: string };
type Handler = (event: { messages?: Msg[] }, ctx: unknown) => Promise<Record<string, unknown>>;

function wire(): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const pi = { on: (e: string, h: Handler) => handlers.set(e, h) };
  setupContextInjection(pi as never);
  return handlers;
}

/** Galaxy's pages, made by the stand-in for the worker's create(). */
function galaxyPages() {
  const pages = new Map<string, string>();
  let created = 0;
  recordGalaxy((req) => {
    const id = req.path.match(/^\/api\/pages\/([^/]+)$/)?.[1];
    if (!id) return json({});
    if (req.method === "GET") {
      return pages.has(id)
        ? json({ id, content: pages.get(id), content_editor: pages.get(id) })
        : json({ err_msg: "Page not found" }, 404);
    }
    pages.set(id, String(req.body?.content ?? ""));
    return json({ id });
  });
  return {
    pages,
    created: () => created,
    create: async () => {
      const page = `page${++created}`;
      pages.set(page, "");
      return page;
    },
  };
}

async function turn(h: Map<string, Handler>) {
  const { systemPrompt } = (await h.get("before_agent_start")!({}, {})) as {
    systemPrompt: string;
  };
  const { messages } = (await h.get("context")!(
    { messages: [{ role: "user", content: "hi" }] },
    {},
  )) as { messages: Msg[] };
  const notebook = messages.find((m) => m.customType === "loom-notebook-context")?.content ?? "";
  return { systemPrompt, notebook };
}

beforeEach(() => {
  resetState();
  setNotebookPath(KEY);
});

afterEach(() => {
  setCapabilityProfile(null);
  setRecordStore(null);
  resetState();
});

describe("the prompt under a page record", () => {
  it("sends every notebook write to update_page, never to a file", async () => {
    setCapabilityProfile(PAGE_PROFILE);
    const galaxy = galaxyPages();
    setRecordStore(createPageRecordStore({ key: KEY, create: galaxy.create }));
    const { systemPrompt } = await turn(wire());
    expect(systemPrompt).not.toContain("notebook.md");
    expect(systemPrompt).not.toContain("Edit/Write");
    expect(systemPrompt).not.toContain("**Edit**");
    expect(systemPrompt).not.toContain("(`Write`/`Edit`)");
    expect(systemPrompt).toContain("`update_page`");
    expect(systemPrompt).toContain("section_heading");
    // The page-sync tools aren't registered under a page record, which is already the page.
    expect(systemPrompt).not.toContain("notebook_resume_from_galaxy");
    expect(systemPrompt).not.toContain("notebook_list_galaxy_pages");
    // No file surface, so no promise of one.
    expect(systemPrompt).not.toContain("read and write files in the workspace");
  });

  it("doesn't send a read-only launch to update_page, which it isn't given", async () => {
    setCapabilityProfile({ ...PAGE_PROFILE, galaxy: "read" });
    setRecordStore(createPageRecordStore({ key: KEY }));
    const { systemPrompt, notebook } = await turn(wire());
    expect(systemPrompt).not.toContain("update_page");
    expect(systemPrompt).not.toContain("notebook.md");
    expect(systemPrompt).not.toContain("Edit/Write");
    expect(systemPrompt).toContain("keeps no notebook");
    expect(notebook).not.toContain("update_page");
    // Never "yet": a read-only conversation never gets one.
    expect(notebook).not.toContain("yet");
    expect(notebook).toContain("keeps no notebook page");
  });

  it("keeps the desktop's words under a file record", async () => {
    setCapabilityProfile({ ...profileFromEnv({}), ui: "desktop" });
    const { systemPrompt } = await turn(wire());
    expect(systemPrompt).toContain("Use **Edit** or\n**Write**");
    expect(systemPrompt).toContain("into `notebook.md` and begin");
  });
});

describe("the conversation's notebook page", () => {
  it("is not made by a turn: the model is told its first update_page makes it", async () => {
    setCapabilityProfile(PAGE_PROFILE);
    const galaxy = galaxyPages();
    setRecordStore(createPageRecordStore({ key: KEY, create: galaxy.create }));
    const h = wire();
    const { systemPrompt, notebook } = await turn(h);
    await turn(h);
    expect(galaxy.created()).toBe(0);
    expect(notebook).toContain("no notebook page yet");
    expect(notebook).toContain("`update_page`");
    expect(notebook).toContain("leave `page_id` out");
    expect(notebook).not.toContain("Edit/Write");
    expect(notebook).not.toContain("this file");
    // The system prompt holds for the whole session, page or no page yet.
    expect(systemPrompt).toContain("leave `page_id` out");
    expect(systemPrompt).not.toContain("gives its `page_id`");
  });

  it("names a page that has content, and how to write to it", async () => {
    setCapabilityProfile(PAGE_PROFILE);
    const galaxy = galaxyPages();
    galaxy.pages.set("p9", "# Analysis\n\nnotes\n");
    setRecordStore(createPageRecordStore({ key: KEY, pageId: "p9", create: galaxy.create }));
    const { notebook } = await turn(wire());
    expect(galaxy.created()).toBe(0);
    expect(notebook).toContain("p9");
    expect(notebook).toContain("`update_page`");
    expect(notebook).toContain("notes");
    expect(notebook).not.toContain("Edit/Write");
  });

  it("is not made under a read-only grant", async () => {
    setCapabilityProfile({ ...PAGE_PROFILE, galaxy: "read" });
    const galaxy = galaxyPages();
    const create = vi.fn(galaxy.create);
    setRecordStore(createPageRecordStore({ key: KEY, create }));
    const { notebook } = await turn(wire());
    expect(create).not.toHaveBeenCalled();
    expect(notebook).not.toContain("Edit/Write");
  });
});

describe("a conversation that can't have a notebook page", () => {
  it("is told why, and to keep findings in replies", async () => {
    setCapabilityProfile(PAGE_PROFILE);
    recordGalaxy(() => json({}));
    const create = vi.fn(async () => "never");
    setRecordStore(
      createPageRecordStore({
        key: KEY,
        create,
        unavailable: "This conversation has no Galaxy history to keep its record in.",
      }),
    );
    const { notebook } = await turn(wire());
    expect(notebook).toContain("no Galaxy history to keep its record in");
    expect(notebook).toContain("keep findings in your replies");
    expect(notebook).not.toContain("update_page");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("the record tools' refusals under a page record", () => {
  it("name the notebook page, not notebook.md", () => {
    setCapabilityProfile(PAGE_PROFILE);
    const none = unknownAnchorMessage("plan-a-step-1", []);
    expect(none).not.toContain("notebook.md");
    expect(none).toContain("notebook page");
    expect(none).toContain("update_page");
    const some = unknownAnchorMessage("plan-a-step-9", ["plan-a-step-1"]);
    expect(some).not.toContain("notebook.md");
  });

  it("keep notebook.md on the desktop", () => {
    setCapabilityProfile({ ...profileFromEnv({}), ui: "desktop" });
    expect(unknownAnchorMessage("plan-a-step-1", [])).toContain("notebook.md has no headings");
  });
});
