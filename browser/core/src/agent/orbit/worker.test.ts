// @vitest-environment node
/**
 * The Orbit worker through the page protocol: the messages the page
 * sends, answered by Orbit's brain on pi-host over a fake model and a fake Galaxy. No browser: the
 * worker's `self` is stubbed and the user lookup fails, so storage and the ledger are in memory.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { text, toolCall } from "../fake-model";

const LLM = "http://llm.test/v1";
const GALAXY = "http://galaxy.test";
const JOB = "aaaa000000000001";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Message = { type: string; [key: string]: unknown };

/** A fake Galaxy holding pages, and a hold the test can put on one page's writes. */
function galaxy(
  seed: Array<{ id: string; slug: string; content: string; deleted?: boolean }> = [],
  user?: string,
  listingsDown = 0,
) {
  const pages = new Map<
    string,
    { id: string; slug: string; history_id: string; content: string; deleted?: boolean }
  >(seed.map((page) => [page.id, { history_id: "h1", ...page }]));
  const puts: string[] = [];
  let created = 0;
  let down = listingsDown;
  let hold: { page: string; gate: Promise<void> } | undefined;
  let waiting = 0;
  let jobHold: Promise<void> | undefined;
  let jobAsked = 0;
  const job = { state: "running" };
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/api/users/current") {
      return user ? json({ id: user }) : json({ err_msg: "no session" }, 500);
    }
    if (path === "/api/pages" && request.method === "GET") {
      if (down > 0) {
        down -= 1;
        return json({ err_msg: "History is not accessible by user" }, 403);
      }
      const history = url.searchParams.get("history_id");
      return json([...pages.values()].filter((p) => p.history_id === history));
    }
    if (path === "/api/pages" && request.method === "POST") {
      const body = (await request.json()) as { slug: string; history_id: string; content: string };
      // An encoded-id shape, as Galaxy's are: links are made only for those.
      const id = `fa9e${String(++created).padStart(12, "0")}`;
      pages.set(id, { id, slug: body.slug, history_id: body.history_id, content: body.content });
      return json(pages.get(id));
    }
    const page = path.match(/^\/api\/pages\/([^/]+)$/)?.[1];
    if (page && pages.has(page)) {
      if (request.method === "PUT") {
        if (hold?.page === page) {
          waiting += 1;
          await hold.gate;
        }
        const body = (await request.json()) as { content: string };
        puts.push(page);
        pages.get(page)!.content = body.content;
      }
      const stored = pages.get(page)!;
      return json({ ...stored, content_editor: stored.content, content_format: "markdown" });
    }
    if (path === "/api/tools" && request.method === "POST") {
      return json({ jobs: [{ id: JOB, tool_id: "cat1", history_id: "h1" }], outputs: [] });
    }
    if (path.startsWith("/api/jobs/")) {
      jobAsked += 1;
      if (jobHold) await jobHold;
      return json({ id: JOB, state: job.state, tool_id: "cat1", history_id: "h1", outputs: {} });
    }
    return json({});
  };
  return {
    pages,
    puts,
    job,
    handle,
    get jobAsked() {
      return jobAsked;
    },
    /** Writes that reached a held page and are waiting on its release. */
    get waiting() {
      return waiting;
    },
    /** Hold every job status request until the returned release. */
    holdJobs() {
      let release!: () => void;
      jobHold = new Promise<void>((r) => (release = r));
      return () => {
        jobHold = undefined;
        release();
      };
    },
    holdWrites(page: string) {
      let release!: () => void;
      hold = { page, gate: new Promise<void>((r) => (release = r)) };
      return () => {
        hold = undefined;
        release();
      };
    },
  };
}

/** The record page the current conversation is bound to. */
async function boundPage() {
  const { orbitSession } = await import("./worker");
  const { runtime, conversation } = orbitSession();
  const { Binding } = await import("../documents");
  const { context } = await import("../runtime");
  return (await runtime!.harness.snapshot(Binding, conversation!.id, context))?.pageId;
}

/** A page event that lands a tool's result: the call has ended. */
const toolResultLanded = (e: Message) =>
  e.type === "message_end" &&
  (e.entry as { model?: Array<{ role?: string }> } | undefined)?.model?.[0]?.role === "toolResult";

/** The worker, booted from a fresh module graph, and what it has posted to the page. */
async function worker(
  answers: Array<() => Response>,
  capabilities = ["llm", "read", "write"],
  config: Record<string, unknown> = {},
  seed: Parameters<typeof galaxy>[0] = [],
  flavor: object = {},
  {
    user,
    request = {},
    listingsDown = 0,
  }: {
    /** Who Galaxy says is signed in; nobody by default, so storage is in memory. */
    user?: string;
    /** More of the open request, such as a saved session. */
    request?: Record<string, unknown>;
    /** How many of the first history page listings Galaxy refuses. */
    listingsDown?: number;
  } = {},
) {
  vi.resetModules();
  const fake = galaxy(seed, user, listingsDown);
  let asked = 0;
  const prompts: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (request.url.startsWith(LLM)) {
      prompts.push(await request.clone().text());
      return (answers[asked++] ?? (() => text("done")))();
    }
    return fake.handle(request);
  });
  const posted: Message[] = [];
  const self = {
    postMessage: (message: Message) => void posted.push(message),
    close: () => {},
    location: { href: `${GALAXY}/` },
    onmessage: undefined as undefined | ((event: { data: unknown }) => void),
  };
  vi.stubGlobal("self", self);
  const { startAgentWorker } = await import("../worker");
  startAgentWorker(flavor);
  const send = (data: unknown) => self.onmessage!({ data });
  const seen = (type: string) => posted.filter((m) => m.type === type);
  send({
    type: "open",
    request: {
      pyodideURL: "",
      config: {
        galaxy_root: `${GALAXY}/`,
        ai_base_url: LLM,
        ai_model: "m",
        ai_api_key: "k",
        capabilities,
        ...config,
      },
      placement: { historyId: "h1" },
      ...request,
    },
  });
  await vi.waitFor(
    () => expect(seen("ready").length + seen("failed").length + seen("recoverable").length).toBe(1),
    { timeout: 10_000 },
  );
  return { fake, posted, send, seen, prompts };
}

afterEach(async () => {
  // A worker left running would make its later calls through the next case's fetch stub, taking
  // that case's scripted answers and posting into its page.
  const { stopOrbitWorker } = await import("./worker");
  await stopOrbitWorker().catch(() => {});
  const { setCapabilityProfile } = await import("../../../../../shared/capability-profile.js");
  setCapabilityProfile(null);
  vi.unstubAllGlobals();
});

// Each case boots the brain from scratch, which takes a few seconds under a busy suite.
describe("the Orbit worker", { timeout: 30_000 }, () => {
  it("opens on Orbit's brain and says so", async () => {
    const { seen } = await worker([]);
    expect(seen("failed")).toEqual([]);
    expect(seen("ready")[0]).toMatchObject({ brain: "orbit" });
    // The page shows the conversation from a snapshot on.
    expect(seen("events")[0]).toMatchObject({ events: [{ type: "snapshot" }] });
    // The brain's history defaults go to the conversation's, past session_start's reset.
    const { getCurrentHistoryId } = await import("../../../../../extensions/orbit/state");
    expect(getCurrentHistoryId()).toBe("h1");
  });

  describe("a history with earlier records", () => {
    // Orbit's own record, the browser brain's, and a deleted one of Orbit's.
    const seed = [
      { id: "page-old", slug: "orbit-orbit-sess-a", content: "Earlier analysis notes." },
      { id: "page-browser", slug: "orbit-sess-b", content: "The browser brain's." },
      { id: "page-gone", slug: "orbit-orbit-sess-c", content: "Deleted.", deleted: true },
    ];
    const submit = [
      () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
      () => text("submitted"),
    ];

    it("offers only Orbit's live records, and starts nothing until the user picks", async () => {
      const { fake, seen } = await worker([], undefined, undefined, seed);
      expect(seen("recoverable")).toHaveLength(1);
      expect(seen("recoverable")[0].records).toEqual([
        expect.objectContaining({ pageId: "page-old", sessionId: "sess-a" }),
      ]);
      expect(seen("ready")).toEqual([]);
      expect(seen("events")).toEqual([]);
      expect(fake.pages.size).toBe(3);
    });

    it("continues the picked record: the model reads it and the run lands on that page", async () => {
      const { fake, send, seen, prompts } = await worker(submit, undefined, undefined, seed);
      send({ type: "recover", pageId: "page-old" });
      await vi.waitFor(() => expect(seen("ready")).toHaveLength(1), { timeout: 10_000 });
      expect(seen("ready")[0]).toMatchObject({ brain: "orbit" });
      send({ type: "submit", text: "run cat on it" });
      await vi.waitFor(() => expect(fake.puts).toContain("page-old"), { timeout: 10_000 });
      expect(prompts[0]).toContain("Earlier analysis notes.");
      expect(fake.pages.size).toBe(3);
    });

    it("never writes the picked record from a read-only launch, nor tells the model to", async () => {
      const { fake, send, seen, prompts, posted } = await worker(
        [() => text("hello")],
        ["llm", "read"],
        undefined,
        seed,
      );
      send({ type: "recover", pageId: "page-old" });
      await vi.waitFor(() => expect(seen("ready")).toHaveLength(1), { timeout: 10_000 });
      send({ type: "submit", text: "hi" });
      await vi.waitFor(
        () =>
          expect(
            posted.some(
              (m) =>
                m.type === "events" &&
                (m.events as Array<{ type: string }>).some((e) => e.type === "run_end"),
            ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      expect(prompts[0]).not.toContain("Write to it with `update_page`");
      // Leaving the conversation ends its session, which writes a summary to a writable record.
      send({ type: "reset" });
      const snapshots = () =>
        seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
      await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
      expect(fake.puts).toEqual([]);
      expect(fake.pages.get("page-old")!.content).toBe("Earlier analysis notes.");
    });

    it("starts a new record when the user picks none", async () => {
      const { fake, send, seen } = await worker(submit, undefined, undefined, seed);
      send({ type: "recover" });
      await vi.waitFor(() => expect(seen("ready")).toHaveLength(1), { timeout: 10_000 });
      send({ type: "submit", text: "run cat on it" });
      await vi.waitFor(() => expect(fake.pages.size).toBe(4), { timeout: 10_000 });
      const made = [...fake.pages.values()].at(-1)!;
      expect(made.slug).toMatch(/^orbit-orbit-/);
      expect(made.slug).not.toBe("orbit-orbit-sess-a");
      expect(made.history_id).toBe("h1");
      expect(fake.puts).not.toContain("page-old");
    });
  });

  describe("the conversation's notebook page", () => {
    const runEnded = (posted: Message[]) =>
      posted.some(
        (m) =>
          m.type === "events" &&
          (m.events as Array<{ type: string }>).some((e) => e.type === "run_end"),
      );

    it("is never made for a conversation that doesn't write its record, so the history stays ready", async () => {
      const { fake, send, posted } = await worker([() => text("hello")]);
      send({ type: "submit", text: "hi" });
      await vi.waitFor(() => expect(runEnded(posted)).toBe(true), { timeout: 10_000 });
      const { stopOrbitWorker } = await import("./worker");
      await stopOrbitWorker();
      expect(fake.pages.size).toBe(0);
      // A fresh browser on the same history: nothing to continue, so it starts ready.
      const again = await worker([], undefined, undefined, [...fake.pages.values()]);
      expect(again.seen("recoverable")).toHaveLength(0);
      expect(again.seen("ready")).toHaveLength(1);
    });

    it("is made by the model's first notebook write, which lands there, and the next goes there too", async () => {
      const { fake, send, posted, prompts } = await worker([
        () => toolCall("update_page", { content: "# Notebook\n\n## Plan\nsort by count\n" }),
        () => text("noted"),
        () =>
          toolCall("update_page", {
            section_heading: "## Results",
            section_content: "## Results\nsorted\n",
          }),
        () => text("noted"),
      ]);
      send({ type: "submit", text: "plan it" });
      await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
      expect(prompts[0]).toContain("no notebook page yet");
      expect(fake.pages.size).toBe(1);
      const [page] = [...fake.pages.values()];
      expect(page.slug).toMatch(/^orbit-orbit-/);
      expect(page.history_id).toBe("h1");
      expect(page.content).toContain("sort by count");
      await vi.waitFor(() => expect(runEnded(posted)).toBe(true), { timeout: 10_000 });
      send({ type: "submit", text: "record the result" });
      await vi.waitFor(() => expect(prompts).toHaveLength(4), { timeout: 10_000 });
      expect(prompts[2]).toContain(page.id);
      expect(fake.pages.size).toBe(1);
      expect(page.content).toContain("sort by count");
      expect(page.content).toContain("## Results\nsorted");
    });
  });

  describe("what the previous version left", () => {
    const OLD_SESSION = "0d4c0a3e-5f1b-4c2d-9e8f-112233445566";
    const OLDER_SESSION = "7b1e2f30-aaaa-4bbb-8ccc-0123456789ab";
    const olit = {
      brand: {
        id: "olit",
        name: "Olit",
        previousDatabase: true,
        previousRecords: [
          /^olit-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
          /^notebook-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        ],
      },
    };
    const previous = [
      { id: "page-prose", slug: `olit-${OLD_SESSION}`, content: "- Status: submitted" },
      { id: "page-nb", slug: `notebook-${OLDER_SESSION}`, content: "Older prose." },
    ];
    const submit = [
      () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
      () => text("submitted"),
    ];

    it("lists its records apart from Orbit's, never as ones to continue", async () => {
      const seed = [
        ...previous,
        { id: "page-new", slug: "olit-orbit-sess-a", content: "Orbit's record." },
      ];
      const { seen } = await worker([], undefined, undefined, seed, olit);
      expect(seen("recoverable")).toHaveLength(1);
      expect(seen("recoverable")[0].records).toEqual([
        expect.objectContaining({ pageId: "page-new", sessionId: "sess-a" }),
      ]);
      expect(seen("earlier")).toHaveLength(1);
      const earlier = seen("earlier")[0].records as Array<{ pageId: string }>;
      expect(earlier.map((r) => r.pageId).sort()).toEqual(["page-nb", "page-prose"]);
    });

    it("starts a new session when only its records are on the history, listing them", async () => {
      const { posted, seen } = await worker([], undefined, undefined, previous, olit);
      expect(seen("recoverable")).toEqual([]);
      expect(seen("ready")).toHaveLength(1);
      expect(seen("earlier")[0].records).toHaveLength(2);
      // Before ready, so the page shows it ahead of the greeting.
      const at = (type: string) => posted.findIndex((m) => m.type === type);
      expect(at("earlier")).toBeLessThan(at("ready"));
    });

    it("never binds, writes to or polls one of its records, even when the page names it", async () => {
      const seed = [
        ...previous,
        { id: "page-new", slug: "olit-orbit-sess-a", content: "Orbit's record." },
      ];
      const { fake, send, seen } = await worker(submit, undefined, undefined, seed, olit);
      send({ type: "recover", pageId: "page-prose" });
      await vi.waitFor(() => expect(seen("ready")).toHaveLength(1), { timeout: 10_000 });
      send({ type: "submit", text: "run cat on it" });
      await vi.waitFor(() => expect(fake.pages.size).toBe(4), { timeout: 10_000 });
      const made = [...fake.pages.values()].at(-1)!;
      expect(made.slug).toMatch(/^olit-orbit-/);
      expect(fake.puts).not.toContain("page-prose");
      expect(fake.puts).not.toContain("page-nb");
      expect(await boundPage()).toBe(made.id);
    });

    describe("a saved session", () => {
      const OLD_PAGE = "0dd0000000000001";
      const ORBIT_PAGE = "0dd0000000000002";
      /** A save naming `recordPageId` as its record, as both versions write one. */
      const saved = (
        sessionId: string,
        recordPageId: string | null,
        historyId: string | null = "h1",
      ) => ({
        saved: {
          id: "saved-1",
          document: {
            olit_session: 5,
            ...(historyId ? { history_id: historyId } : {}),
            session: {
              id: sessionId,
              title: "earlier",
              createdAt: "2026-10-21T10:00:00.000Z",
              updatedAt: "2026-10-21T10:05:00.000Z",
              turn: 1,
              ...(recordPageId ? { recordPageId } : {}),
              models: [],
              usage: { input: 0, output: 0, cost: null },
            },
            entries: [
              { kind: "pi.user", model: [{ role: "user", content: "first", timestamp: 1 }] },
            ],
          },
        },
      });
      it("from the previous version starts a record of its own, and lists its notebook to read", async () => {
        const seed = [
          { id: OLD_PAGE, slug: `olit-${OLD_SESSION}`, content: "- Status: submitted" },
        ];
        const { fake, send, seen } = await worker(submit, undefined, undefined, seed, olit, {
          request: saved(OLD_SESSION, OLD_PAGE),
        });
        expect(seen("ready")).toHaveLength(1);
        expect(await boundPage()).toBeUndefined();
        const earlier = seen("earlier")[0]?.records as Array<{ pageId: string }> | undefined;
        expect(earlier?.map((r) => r.pageId)).toEqual([OLD_PAGE]);
        send({ type: "submit", text: "run cat on it" });
        await vi.waitFor(() => expect(fake.pages.size).toBe(2), { timeout: 10_000 });
        const made = [...fake.pages.values()].at(-1)!;
        expect(made.slug).toBe(`olit-orbit-${OLD_SESSION}`);
        expect(fake.puts).not.toContain(OLD_PAGE);
        expect(await boundPage()).toBe(made.id);
      });

      it("whose history can't be listed leaves its page unbound, and lists nothing", async () => {
        const seed = [
          { id: OLD_PAGE, slug: `olit-${OLD_SESSION}`, content: "- Status: submitted" },
        ];
        const { fake, send, seen } = await worker(submit, undefined, undefined, seed, olit, {
          request: saved(OLD_SESSION, OLD_PAGE),
          listingsDown: 1,
        });
        expect(seen("ready")).toHaveLength(1);
        expect(await boundPage()).toBeUndefined();
        expect(seen("earlier")).toEqual([]);
        // Galaxy is back by the first write, which makes Orbit's own record.
        send({ type: "submit", text: "run cat on it" });
        await vi.waitFor(() => expect(fake.pages.size).toBe(2), { timeout: 10_000 });
        const made = [...fake.pages.values()].at(-1)!;
        expect(made.slug).toBe(`olit-orbit-${OLD_SESSION}`);
        expect(fake.puts).not.toContain(OLD_PAGE);
        expect(await boundPage()).toBe(made.id);
      });

      it("that names no history leaves its page unbound", async () => {
        const seed = [
          { id: OLD_PAGE, slug: `olit-${OLD_SESSION}`, content: "- Status: submitted" },
        ];
        const { seen } = await worker([], undefined, undefined, seed, olit, {
          request: saved(OLD_SESSION, OLD_PAGE, null),
        });
        expect(seen("ready")).toHaveLength(1);
        expect(await boundPage()).toBeUndefined();
        expect(seen("earlier")).toEqual([]);
      });

      it("that names no record page still lists the previous version's notebooks", async () => {
        const { seen } = await worker([], undefined, undefined, previous, olit, {
          request: saved(OLD_SESSION, null),
        });
        expect(seen("ready")).toHaveLength(1);
        expect(await boundPage()).toBeUndefined();
        const earlier = seen("earlier")[0]?.records as Array<{ pageId: string }> | undefined;
        expect(earlier?.map((r) => r.pageId).sort()).toEqual(["page-nb", "page-prose"]);
      });

      it("Orbit wrote keeps its record page", async () => {
        const seed = [{ id: ORBIT_PAGE, slug: "olit-orbit-sess-a", content: "Orbit's record." }];
        const { seen } = await worker([], undefined, undefined, seed, olit, {
          request: saved("sess-a", ORBIT_PAGE),
        });
        expect(seen("ready")).toHaveLength(1);
        expect(await boundPage()).toBe(ORBIT_PAGE);
        expect(seen("earlier")).toEqual([]);
      });
    });

    it("lists nothing old for a flavor that names no previous records", async () => {
      const { seen } = await worker([], undefined, undefined, previous);
      expect(seen("earlier")).toEqual([]);
      expect(seen("ready")).toHaveLength(1);
    });

    describe("its conversations, in the browser's files", () => {
      /** Storage the test can say holds the previous version's database, without OPFS. */
      async function withPool(files: string[], unkept?: string) {
        const { MemoryStorage } = await import("@earendil-works/pi-durable");
        const { createMemoryLedger } =
          await import("../../../../../extensions/orbit/submission-ledger");
        const opened: string[] = [];
        const probed: string[] = [];
        // The browser's files outlive a worker, so a later boot finds what an earlier one kept.
        const storage = Object.assign(new MemoryStorage(), { close: async () => {} });
        vi.doMock("../storage", async (original) => ({
          ...(await original<typeof import("../storage")>()),
          holdStorage: async () => {},
          openStorage: async (name: string) => {
            opened.push(name);
            return { storage, ...(unkept ? { unkept } : {}) };
          },
          poolHolds: async (name: string, pool: string) => {
            probed.push(`${pool}/${name}`);
            return files.includes(`/${pool}/${name}.sqlite3`);
          },
        }));
        vi.doMock("./ledger", async (original) => ({
          ...(await original<typeof import("./ledger")>()),
          opfsFile: () => ({ read: async () => undefined, write: async () => {} }),
          openLedger: async () => ({ ledger: createMemoryLedger() }),
        }));
        return { opened, probed };
      }

      afterEach(() => {
        vi.doUnmock("../storage");
        vi.doUnmock("./ledger");
      });

      it("says when the previous version's database is in the pool, without opening it", async () => {
        const { opened } = await withPool(["/olit/olit-u1.sqlite3", "/olit/olit-u1-orbit.sqlite3"]);
        const { seen } = await worker([], undefined, undefined, [], olit, { user: "u1" });
        expect(seen("ready")).toHaveLength(1);
        expect(seen("earlier")).toEqual([
          expect.objectContaining({ store: "olit-u1", records: [] }),
        ]);
        expect(opened).toEqual(["olit-u1-orbit"]);
      });

      it("says so again on a conversation the browser kept", async () => {
        await withPool(["/olit/olit-u1.sqlite3", "/olit/olit-u1-orbit.sqlite3"]);
        const first = await worker([], undefined, undefined, [], olit, { user: "u1" });
        expect(first.seen("ready")).toHaveLength(1);
        const before = await import("./worker");
        const kept = before.orbitSession().conversation!.id;
        await before.stopOrbitWorker();
        const { seen } = await worker([], undefined, undefined, [], olit, { user: "u1" });
        expect(seen("ready")).toHaveLength(1);
        // Resumed, not a new conversation.
        expect((await import("./worker")).orbitSession().conversation?.id).toBe(kept);
        expect(seen("earlier")).toEqual([
          expect.objectContaining({ store: "olit-u1", records: [] }),
        ]);
      });

      it("isn't looked for when the browser can't keep files", async () => {
        const { probed } = await withPool(["/olit/olit-u1.sqlite3"], "storage is blocked");
        const { seen } = await worker([], undefined, undefined, [], olit, { user: "u1" });
        expect(seen("ready")).toHaveLength(1);
        expect(seen("earlier")).toEqual([]);
        expect(probed).toEqual([]);
      });

      it("isn't looked for by a flavor with no previous version", async () => {
        // A build before Orbit's brain kept the bare flavor's conversations under the same name.
        const { probed } = await withPool(["/orbit/orbit-u1.sqlite3"]);
        const { seen } = await worker([], undefined, undefined, [], {}, { user: "u1" });
        expect(seen("ready")).toHaveLength(1);
        expect(seen("earlier")).toEqual([]);
        expect(probed).toEqual([]);
      });

      it("says nothing when the pool holds only this version's database", async () => {
        await withPool(["/olit/olit-u1-orbit.sqlite3", "/olit/olit-u2.sqlite3"]);
        const { seen } = await worker([], undefined, undefined, [], olit, { user: "u1" });
        expect(seen("ready")).toHaveLength(1);
        expect(seen("earlier")).toEqual([]);
      });
    });
  });

  it("keeps each conversation's approvals in its own registry, so /pending never shows another's", async () => {
    const { send, seen } = await worker([]);
    const { getSessionRegistry } = await import("../../../../../extensions/orbit/registry-runtime");
    const first = getSessionRegistry()!;
    expect(first.store.mode).toBe("writer");
    send({ type: "reset" });
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
    const second = getSessionRegistry()!;
    expect(second.analysisDir).toMatch(/^\/orbit\/[^/]+$/);
    expect(second.analysisDir).not.toBe(first.analysisDir);
    expect(second.store.registryPath).not.toBe(first.store.registryPath);
    expect(second.store.mode).toBe("writer");
  });

  it("goes back to the conversation that was shown when a switch fails partway, and says so", async () => {
    // The brand is read when each record store is made: fail that once, for the new conversation.
    let failNext = false;
    const flavor = {
      get brand() {
        if (failNext) {
          failNext = false;
          throw new Error("the record could not be made");
        }
        return undefined;
      },
    };
    const { send, seen } = await worker(
      [() => text("first answer"), () => text("still here")],
      undefined,
      undefined,
      undefined,
      flavor,
    );
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    send({ type: "submit", text: "hello" });
    await vi.waitFor(
      () =>
        expect(seen("events").some((m) => JSON.stringify(m.events).includes("first answer"))).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
    // The run has ended, not just streamed its answer: a reset holds a run that is still going.
    await vi.waitFor(
      () =>
        expect(
          seen("events").some((m) =>
            (m.events as Array<{ type: string }>).some((e) => e.type === "run_end"),
          ),
        ).toBe(true),
      { timeout: 10_000 },
    );
    failNext = true;
    send({ type: "reset" });
    await vi.waitFor(() => expect(seen("failed")).toHaveLength(1), { timeout: 10_000 });
    expect(seen("failed")[0].message).toContain("the record could not be made");
    // Shown again: the page's last snapshot is the first conversation's, its turn and all.
    expect(JSON.stringify(snapshots().at(-1)!.events)).toContain("first answer");
    // The history continues the conversation shown again, not the one the failed reset made.
    const { orbitSession } = await import("./worker");
    const { runtime, conversation } = orbitSession();
    expect((await runtime!.kept({ historyId: "h1" }))?.id).toBe(conversation!.id);
    send({ type: "submit", text: "are you there?" });
    await vi.waitFor(
      () =>
        expect(seen("events").some((m) => JSON.stringify(m.events).includes("still here"))).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
  });

  it("takes the conversation back whole when leaving it fails partway through a reset", async () => {
    const { send, seen } = await worker([() => text("still here")]);
    const { orbitSession } = await import("./worker");
    const host = orbitSession().host!;
    // After its calls are quiesced: the conversation shown again has to admit them once more.
    vi.spyOn(host, "settle").mockRejectedValueOnce(new Error("the calls would not settle"));
    send({ type: "reset" });
    await vi.waitFor(() => expect(seen("failed")).toHaveLength(1), { timeout: 10_000 });
    expect(seen("failed")[0].message).toContain("the calls would not settle");
    const notices = seen("notice").length;
    send({ type: "submit", text: "/pending" });
    await vi.waitFor(() => expect(seen("quiet")).toHaveLength(1), { timeout: 10_000 });
    expect(seen("notice").length).toBeGreaterThan(notices);
    send({ type: "submit", text: "are you there?" });
    await vi.waitFor(
      () =>
        expect(seen("events").some((m) => JSON.stringify(m.events).includes("still here"))).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
  });

  it("puts a message sent during a reset into the new conversation", async () => {
    const { send, seen } = await worker([() => text("hello again")]);
    send({ type: "reset" });
    send({ type: "submit", text: "the first words of the new conversation" });
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
    const second = seen("events").indexOf(snapshots()[1]);
    await vi.waitFor(
      () =>
        expect(
          seen("events")
            .slice(second)
            .some((m) =>
              JSON.stringify(m.events).includes("the first words of the new conversation"),
            ),
        ).toBe(true),
      { timeout: 10_000 },
    );
  });

  it("withdraws a waiting confirmation at Stop and ends the call", async () => {
    const { send, seen } = await worker([
      () => toolCall("update_history", { history_id: "h1", deleted: true }),
      () => text("stopped"),
    ]);
    send({ type: "submit", text: "delete my history" });
    await vi.waitFor(() => expect(seen("confirm")).toHaveLength(1), { timeout: 10_000 });
    const asked = seen("confirm")[0] as unknown as { id: number };
    send({ type: "stop" });
    await vi.waitFor(
      () => expect(seen("withdrawn")).toContainEqual({ type: "withdrawn", id: asked.id }),
      {
        timeout: 10_000,
      },
    );
    await vi.waitFor(
      () =>
        expect(seen("events").some((m) => (m.events as Message[]).some(toolResultLanded))).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
  });

  it("withdraws a waiting confirmation at Stop while a slower message is still in order", async () => {
    const { send, seen } = await worker([
      () => toolCall("update_history", { history_id: "h1", deleted: true }),
      () => text("stopped"),
    ]);
    // A model switch whose server never answers holds every message after it in order.
    const LOCAL = "http://local.test";
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).startsWith(LOCAL)
        ? new Promise<Response>(() => {})
        : fetched(input, init),
    );
    send({ type: "submit", text: "delete my history" });
    await vi.waitFor(() => expect(seen("confirm")).toHaveLength(1), { timeout: 10_000 });
    const asked = seen("confirm")[0] as unknown as { id: number };
    send({ type: "switch", id: 7, config: { ai_provider: "ollama", ai_base_url: LOCAL } });
    send({ type: "stop" });
    await vi.waitFor(
      () =>
        expect(seen("events").some((m) => (m.events as Message[]).some(toolResultLanded))).toBe(
          true,
        ),
      { timeout: 10_000 },
    );
    expect(seen("withdrawn")).toContainEqual({ type: "withdrawn", id: asked.id });
    expect(seen("reply")).toHaveLength(0);
  });

  it("offers a read-only launch no Galaxy writer to call", async () => {
    const { fake, send, seen, prompts } = await worker(
      [() => toolCall("update_history", { history_id: "h1", deleted: true }), () => text("ok")],
      ["llm", "read"],
    );
    send({ type: "submit", text: "delete my history" });
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    expect(prompts[0]).toContain('"get_histories"');
    expect(prompts[0]).not.toContain('"update_history"');
    // Not run, so nothing asked the user.
    expect(seen("confirm")).toHaveLength(0);
    // A read-only conversation keeps no record.
    expect(fake.pages.size).toBe(0);
  });

  it("queues a message sent while a run is live, and keeps the page busy until that run ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { send, seen, prompts } = await worker([
      () => gate.then(() => text("followed up")) as unknown as Response,
      () => text("answered the user"),
    ]);
    const { orbitSession } = await import("./worker");
    // A run the page hasn't heard of yet, as the watch's hand-over of a follow-up starts one.
    void orbitSession().host!.submit("the watch's follow-up", { source: "extension" });
    await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 10_000 });
    send({ type: "submit", text: "user typed this" });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen("quiet")).toHaveLength(0);
    release();
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    expect(prompts[1]).toContain("user typed this");
  });

  it("cuts run_python's output to Orbit's spill size before the model reads it", async () => {
    vi.doMock("../python", async (original) => ({
      ...(await original<typeof import("../python")>()),
      browserPython: () => ({
        run: async () => "x".repeat(40_000),
        write: async () => {},
        read: async () => undefined,
      }),
    }));
    try {
      const { send, prompts } = await worker(
        [() => toolCall("run_python", { code: "print('x' * 40000)" }), () => text("done")],
        ["llm", "local", "read", "write"],
      );
      send({ type: "submit", text: "print a lot" });
      await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
      const { messages } = JSON.parse(prompts[1]) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      const result = JSON.stringify(messages.filter((m) => m.role === "tool").at(-1)?.content);
      expect(result).toContain("run_python's output was cut");
      expect(result.length).toBeLessThan(30_000);
    } finally {
      vi.doUnmock("../python");
    }
  });

  it("answers a slash command with a notice and tells the page nothing is running", async () => {
    const { send, seen } = await worker([]);
    send({ type: "submit", text: "/pending" });
    await vi.waitFor(() => expect(seen("quiet")).toHaveLength(1));
    expect(seen("notice").length).toBeGreaterThan(0);
  });

  it("lands a submission whose capture is still writing when the user resets in the first conversation's page", async () => {
    const { fake, send, seen } = await worker([
      () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
      () => text("submitted"),
    ]);
    // Capture's job block is the record's first write, which makes the conversation's page (the
    // fake Galaxy's first): hold the write that fills it.
    const first = "fa9e000000000001";
    const release = fake.holdWrites(first);
    send({ type: "submit", text: "run cat on it" });
    await vi.waitFor(() => expect(fake.waiting).toBe(1), { timeout: 10_000 });
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    send({ type: "reset" });
    // The switch waits for the capture: settle waits on its end events, and the outgoing
    // session's summary waits on the record lock the capture holds.
    await new Promise((r) => setTimeout(r, 50));
    expect(snapshots()).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
    const { galaxyMarkdownToOrbit } =
      await import("../../../../../extensions/orbit/galaxy-markdown-adapter");
    expect(galaxyMarkdownToOrbit(fake.pages.get(first)!.content)).toContain(`job_id: ${JOB}`);
    // The new conversation got no page of its own from it.
    expect(fake.pages.size).toBe(1);
    expect(new Set(fake.puts)).toEqual(new Set([first]));
  }, 20_000);

  it("watches a submission to its end: the block, the page's settled line, and one follow-up turn", async () => {
    const { fake, send, seen, prompts } = await worker(
      [
        () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
        () => text("submitted"),
        () => text("followed up"),
      ],
      ["llm", "read", "write"],
      { poll_ms: 5 },
    );
    const { galaxyMarkdownToOrbit } =
      await import("../../../../../extensions/orbit/galaxy-markdown-adapter");
    const record = () => galaxyMarkdownToOrbit([...fake.pages.values()][0]?.content ?? "");
    send({ type: "submit", text: "run cat on it" });
    await vi.waitFor(() => expect(record()).toContain(`job_id: ${JOB}`), { timeout: 10_000 });
    fake.job.state = "ok";
    await vi.waitFor(() => expect(seen("settled")).toHaveLength(1), { timeout: 10_000 });
    expect(seen("settled")[0]).toMatchObject({
      settled: { watched: { kind: "job", id: JOB }, outcome: "completed" },
    });
    await vi.waitFor(() => expect(prompts).toHaveLength(3), { timeout: 10_000 });
    expect(prompts[2]).toContain(JOB);
    expect(record()).toMatch(/status: completed/);
    // Delivered once: later ticks hand over nothing more.
    await new Promise((r) => setTimeout(r, 100));
    expect(prompts).toHaveLength(3);
    expect(seen("settled")).toHaveLength(1);
  });

  it("answers create_page with the page's browser URL beside its id", async () => {
    const { fake, send, prompts } = await worker([
      () => toolCall("create_page", { title: "Report", slug: "report", content: "# Report\n" }),
      () => text("made"),
    ]);
    send({ type: "submit", text: "make a report page" });
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    const result = (JSON.parse(prompts[1]).messages as Array<{ role: string; content: unknown }>)
      .filter((m) => m.role === "tool")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .at(-1);
    // The conversation's own notebook page isn't made until something writes the record.
    const report = [...fake.pages.values()].find((p) => p.slug === "report")!;
    expect(report.id).toBe("fa9e000000000001");
    expect(fake.pages.size).toBe(1);
    expect(result).toContain(`${GALAXY}/published/page?id=${report.id}`);
  });

  it.each([
    ["a message", "continue", "continue"],
    ["a command that starts a run", "/execute", "The user typed /execute"],
  ])(
    "keeps the follow-up of work that settles after a Stop for the user's next message: %s",
    async (_kind, next, sent) => {
      const { fake, send, seen, posted, prompts } = await worker(
        [
          () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
          () => text("submitted"),
          () => text("checked"),
        ],
        ["llm", "read", "write"],
        { poll_ms: 5 },
      );
      send({ type: "submit", text: "run cat on it" });
      await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
      await vi.waitFor(
        () =>
          expect(
            posted.some(
              (m) =>
                m.type === "events" &&
                (m.events as Array<{ type: string }>).some((e) => e.type === "run_end"),
            ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      send({ type: "stop" });
      const from = posted.length;
      fake.job.state = "ok";
      await vi.waitFor(() => expect(seen("settled")).toHaveLength(1), { timeout: 10_000 });
      await vi.waitFor(
        () =>
          expect(posted.slice(from).some((m) => m.type === "held" && m.held === "paused")).toBe(
            true,
          ),
        { timeout: 10_000 },
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(prompts).toHaveLength(2);

      send({ type: "submit", text: next });
      await vi.waitFor(() => expect(prompts).toHaveLength(3), { timeout: 10_000 });
      const users = (JSON.parse(prompts[2]).messages as Array<{ role: string; content: unknown }>)
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      // The follow-up itself, ahead of what the user sent: the context block names the job too.
      const followUp = users.findIndex((u) => u.startsWith("[Orbit automatic Galaxy follow-up]"));
      expect(followUp).toBeGreaterThan(0);
      expect(followUp).toBeLessThan(users.length - 1);
      expect(users[followUp]).toContain(JOB);
      expect(users.at(-1)).toContain(sent);
      await vi.waitFor(
        () =>
          expect(posted.slice(from).some((m) => m.type === "held" && m.held === undefined)).toBe(
            true,
          ),
        { timeout: 10_000 },
      );
    },
  );

  it("lets a poll that was in flight when the user switched land on the conversation it was for", async () => {
    const { fake, send, seen, posted, prompts } = await worker(
      [
        () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
        () => text("submitted"),
      ],
      ["llm", "read", "write"],
      { poll_ms: 5 },
    );
    const { galaxyMarkdownToOrbit } =
      await import("../../../../../extensions/orbit/galaxy-markdown-adapter");
    send({ type: "submit", text: "run cat on it" });
    await vi.waitFor(() => expect(fake.pages.size).toBe(1), { timeout: 10_000 });
    const [left] = [...fake.pages.keys()];
    const record = () => galaxyMarkdownToOrbit(fake.pages.get(left)!.content);
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    // The job finishes while the tick asking about it is held mid-poll.
    const release = fake.holdJobs();
    const asked = fake.jobAsked;
    fake.job.state = "ok";
    await vi.waitFor(() => expect(fake.jobAsked).toBeGreaterThan(asked), { timeout: 10_000 });
    send({ type: "reset" });
    await new Promise((r) => setTimeout(r, 50));
    release();
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(record()).toMatch(/status: completed/), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 100));
    // The switch waits for Galaxy work in flight, so the tick lands while the first conversation
    // is still shown: its Settled goes out before the new conversation's snapshot, never after.
    const second = posted.indexOf(snapshots()[1]);
    expect(seen("settled")).toHaveLength(1);
    expect(posted.indexOf(seen("settled")[0])).toBeLessThan(second);
    expect(fake.pages.size).toBe(1);
  });

  it("keeps a conversation's record current after Reset leaves it, with no follow-up nobody sees", async () => {
    const { fake, send, seen, prompts } = await worker(
      [
        () => toolCall("run_tool", { history_id: "h1", tool_id: "cat1", inputs: {} }),
        () => text("submitted"),
      ],
      ["llm", "read", "write"],
      { poll_ms: 5 },
    );
    const { galaxyMarkdownToOrbit } =
      await import("../../../../../extensions/orbit/galaxy-markdown-adapter");
    send({ type: "submit", text: "run cat on it" });
    await vi.waitFor(() => expect(fake.pages.size).toBe(1), { timeout: 10_000 });
    const [left] = [...fake.pages.keys()];
    const record = () => galaxyMarkdownToOrbit(fake.pages.get(left)!.content);
    await vi.waitFor(() => expect(record()).toContain(`job_id: ${JOB}`), { timeout: 10_000 });
    await vi.waitFor(() => expect(prompts).toHaveLength(2), { timeout: 10_000 });
    send({ type: "reset" });
    const snapshots = () =>
      seen("events").filter((m) => (m.events as Message[])[0]?.type === "snapshot");
    await vi.waitFor(() => expect(snapshots()).toHaveLength(2), { timeout: 10_000 });
    fake.job.state = "ok";
    await vi.waitFor(() => expect(record()).toMatch(/status: completed/), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(prompts).toHaveLength(2);
    expect(seen("settled")).toEqual([]);
  });
});
