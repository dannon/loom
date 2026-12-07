// @vitest-environment node
/**
 * The Orbit brain's durable watch on a real harness, with Orbit's poll
 * scripted: what it posts, what follow-up it hands the conversation, when it ends, and that it
 * polls nothing for a conversation the page isn't showing.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  UserEntry,
  type Conversation,
  type ConversationId,
  type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PollOptions, TickResult } from "../../../../../extensions/orbit/galaxy-poller";
import type { TerminalEvent } from "../../../../../extensions/orbit/submission-ledger";
import { FollowUps, MAX_AUTO_FOLLOW_UPS } from "../documents";
import { text } from "../fake-model";
import { agentModels } from "../model";
import { resolve } from "../providers";
import {
  AUTH_WATCH_REPROBE_MS,
  orbitWatch,
  pollDelay,
  wakeups,
  Watching,
  type AuthPauseError,
  type BackgroundPollResult,
  type Settled,
} from "./watch";

const ctx = BACKGROUND_CONTEXT;
const LLM = "http://llm.test/v1";

const key = (id: ConversationId) => `/orbit/${id}/notebook.md`;

const event = (recordKey: string, outcome = "completed"): TerminalEvent => ({
  recordKey,
  kind: "job",
  id: "j1",
  from: "in_progress",
  to: outcome,
  outcome,
  label: "cat1",
  key: `job:j1:${outcome}`,
  state: "confirmed",
});

/** A tick's result: quiet unless told otherwise. */
const tick = (recordKey: string, over: Partial<TickResult> = {}): TickResult => ({
  recordKey,
  transitions: [],
  inProgress: 0,
  pendingEnrichment: 0,
  openSubmissions: 0,
  ...over,
});

const opened: Harness[] = [];

/** A harness with the watch installed, a conversation, and the poll results to answer with. */
async function setup(
  script: (n: number, conversation: ConversationId) => TickResult,
  {
    delivered: deliver = async () => {},
    pollMs = 2,
    authReprobeMs = 5_000,
    background,
    storage = new MemoryStorage() as Storage,
    reopen,
  }: {
    delivered?: (keys: readonly string[]) => Promise<void>;
    pollMs?: number;
    authReprobeMs?: number;
    background?: (id: ConversationId) => Promise<BackgroundPollResult>;
    storage?: Storage;
    /** A conversation already in `storage`, opened again as a reload would. */
    reopen?: ConversationId;
  } = {},
) {
  vi.stubGlobal("fetch", async () => text("ok"));
  const polls: PollOptions[] = [];
  const settled: Settled[] = [];
  const delivered: string[][] = [];
  const held: ConversationId[] = [];
  const authPaused: Array<{ id: ConversationId; error: AuthPauseError }> = [];
  let bound: ConversationId | undefined;
  const { wake, wakeAll, woken, forget } = wakeups();
  const watch = orbitWatch({
    pollMs,
    authReprobeMs,
    bound: (id) => id === bound,
    recordKey: key,
    poll: async (options) => {
      polls.push(options);
      return script(polls.length, bound!);
    },
    ...(background ? { background } : {}),
    delivered: async (_key, keys) => {
      await deliver(keys);
      delivered.push([...keys]);
    },
    settled: (_id, s) => void settled.push(s),
    held: (id) => void held.push(id),
    authPaused: (id, error) => void authPaused.push({ id, error }),
    finished: forget,
    woken,
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: "browser-shell", tasks: [watch.task] }));
  const { models, model } = await agentModels().connect(
    resolve({ ai_base_url: LLM, ai_model: "m", ai_api_key: "k" }),
  );
  const harness = await Harness.open(storage, { models, registry }, ctx);
  opened.push(harness);
  const conversation = reopen
    ? (await harness.conversation(reopen, ctx))!
    : await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, ctx);
  bound = conversation.id;
  harness.resume();
  const ensure = (options: { recover?: boolean } = {}) =>
    harness.commit((tx) => watch.ensure(tx, conversation.id, options), ctx);
  const active = async () =>
    (await harness.snapshot(Watching, conversation.id, ctx))?.active === true;
  return {
    harness,
    conversation,
    polls,
    settled,
    delivered,
    held,
    authPaused,
    ensure,
    active,
    bind: (id: ConversationId | undefined) => (bound = id),
    wake,
    wakeAll,
    checkpoint: async () =>
      (await harness.inspect(ctx)).tasks.find((t) => t.record.kind === "olit.galaxy-watch")?.record
        .state as { checkpoint?: { ticks: number; backoff?: number } } | undefined,
  };
}

/** Hold the conversation as a Stop (or the cap) would. */
const holdFor = (
  harness: Harness,
  id: ConversationId,
  over: { paused?: boolean; automatic?: number },
) => harness.commit(async (tx) => void Object.assign(await tx.doc(FollowUps, id), over), ctx);

const pendingOf = async (harness: Harness, id: ConversationId) =>
  (await harness.snapshot(FollowUps, id, ctx))?.pending ?? [];

/** The user's next message, as Runtime.deliverHeld lets held follow-ups go ahead of it. */
async function userWrites(harness: Harness, conversation: Conversation) {
  const pending = await pendingOf(harness, conversation.id);
  for (const p of pending) {
    const message = { role: "user" as const, content: p.content as string, timestamp: Date.now() };
    await conversation.submit(
      {
        type: "write",
        requestId: `held:${p.id}`,
        entry: { kind: UserEntry.kind, model: [message] },
      },
      ctx,
    );
  }
  await harness.commit(async (tx) => {
    Object.assign(await tx.doc(FollowUps, conversation.id), {
      paused: false,
      automatic: 0,
      pending: [],
    });
  }, ctx);
}

const inputs = async (conversation: Conversation) =>
  (await conversation.context(ctx)).messages
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close(ctx).catch(() => {});
  vi.unstubAllGlobals();
});

describe("the Orbit watch", () => {
  it("follows a submission to its end: posts it, hands over the follow-up once, and stops", async () => {
    const w = await setup((n, id) =>
      n === 1
        ? tick(key(id), { inProgress: 1 })
        : n === 2
          ? tick(key(id), {
              transitions: [event(key(id))],
              resumePrompt: "[follow-up] j1 completed",
            })
          : tick(key(id)),
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.settled).toEqual([
      {
        watched: { kind: "job", id: "j1", label: "cat1", state: "completed" },
        state: "completed",
        outcome: "completed",
      },
    ]);
    expect(w.delivered).toEqual([["job:j1:completed"]]);
    await vi.waitFor(async () =>
      expect(await inputs(w.conversation)).toEqual(["[follow-up] j1 completed"]),
    );
    expect(w.polls).toHaveLength(2);
  });

  it("stays alive while a capture is still open, and ends once the ledger closes it", async () => {
    const w = await setup((n, id) => tick(key(id), { openSubmissions: n < 4 ? 1 : 0 }));
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toHaveLength(4);
  });

  it("waits on pending enrichment", async () => {
    const w = await setup((n, id) => tick(key(id), { pendingEnrichment: n < 3 ? 1 : 0 }));
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toHaveLength(3);
  });

  it("polls nothing for a conversation the page isn't showing, until it is shown again", async () => {
    const w = await setup((_n, id) => tick(key(id)));
    w.bind(undefined);
    await w.ensure();
    await new Promise((r) => setTimeout(r, 50));
    expect(w.polls).toEqual([]);
    expect(await w.active()).toBe(true);
    w.bind(w.conversation.id);
    w.wake(w.conversation.id);
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toHaveLength(1);
  });

  it("asks the first tick after the conversation is shown to capture and reconcile", async () => {
    const w = await setup((_n, id) => tick(key(id)));
    await w.ensure({ recover: true });
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toEqual([{ awaitEnrichment: true, reconcile: true, recover: true }]);
  });

  it("is one watch per conversation, however often it's asked for", async () => {
    const w = await setup((_n, id) => tick(key(id), { inProgress: 1 }));
    await w.ensure();
    await w.ensure();
    await w.ensure({ recover: true });
    await new Promise((r) => setTimeout(r, 30));
    const { tasks } = await w.harness.inspect(ctx);
    expect(tasks.filter((t) => t.record.kind === "olit.galaxy-watch")).toHaveLength(1);
  });

  it("hands over a follow-up once even when a crashed tick reported the same transition again", async () => {
    // The first tick dies after posting, before delivered; the next reports the event again.
    const w = await setup((n, id) =>
      n <= 2
        ? tick(key(id), {
            transitions: [event(key(id))],
            resumePrompt: "[follow-up] j1 completed",
            inProgress: n === 1 ? 1 : 0,
          })
        : tick(key(id)),
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    await vi.waitFor(async () =>
      expect(await inputs(w.conversation)).toEqual(["[follow-up] j1 completed"]),
    );
    expect(w.settled).toHaveLength(2);
  });

  it("discards a tick that ran against another record", async () => {
    let n = 0;
    const w = await setup((_n, id) =>
      ++n === 1
        ? tick("/orbit/other/notebook.md", { transitions: [event("/orbit/other/notebook.md")] })
        : tick(key(id)),
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.settled).toEqual([]);
    expect(w.delivered).toEqual([]);
  });

  it("retries a tick that fails, rather than leaving the conversation unwatched", async () => {
    let failOnce = true;
    const w = await setup(
      (n, id) =>
        n === 1 ? tick(key(id), { transitions: [event(key(id))], inProgress: 1 }) : tick(key(id)),
      {
        delivered: async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("the ledger file refused the write");
          }
        },
      },
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls.length).toBeGreaterThanOrEqual(2);
  });

  it("makes a new watch when the doc says active but names no live task", async () => {
    const w = await setup((_n, id) => tick(key(id)));
    await w.harness.commit(async (tx) => {
      Object.assign(await tx.doc(Watching, w.conversation.id), {
        active: true,
        taskId: "gone" as never,
      });
    }, ctx);
    await w.ensure();
    await vi.waitFor(() => expect(w.polls).toHaveLength(1));
  });

  it("keeps watching when some work settles while more is still running", async () => {
    const w = await setup((n, id) =>
      n === 1
        ? tick(key(id), { inProgress: 2 })
        : n === 2
          ? tick(key(id), { transitions: [event(key(id))], inProgress: 1 })
          : tick(key(id)),
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    // Ended by its own quiet tick, not faulted on the second: that one polled three times.
    expect(w.polls).toHaveLength(3);
    expect(w.delivered).toEqual([["job:j1:completed"]]);
  });

  it("doesn't end on a quiet tick when a submission arrived while it polled", async () => {
    let w!: Awaited<ReturnType<typeof setup>>;
    w = await setup((n, id) => {
      // The first tick sees nothing open; a submission's ensure lands before it commits.
      if (n === 1) void w.ensure();
      return tick(key(id));
    });
    await w.ensure();
    const first = (await w.harness.snapshot(Watching, w.conversation.id, ctx))?.taskId;
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toHaveLength(2);
    // The same watch went on: the submission's ensure didn't have to make another.
    const { tasks } = await w.harness.inspect(ctx);
    expect(tasks.filter((t) => t.record.kind === "olit.galaxy-watch")).toEqual([]);
    expect(first).toBeDefined();
  });

  it.each([
    ["while it waits for the conversation to be shown", false],
    ["between ticks", true],
  ])("ends as aborted, with no fault, when its task is aborted %s", async (_when, shown) => {
    const w = await setup((_n, id) => tick(key(id), { inProgress: 1 }), { pollMs: 500 });
    if (!shown) w.bind(undefined);
    await w.ensure();
    if (shown) await vi.waitFor(() => expect(w.polls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    const [live] = (await w.harness.inspect(ctx)).tasks.filter(
      (t) => t.record.kind === "olit.galaxy-watch",
    );
    await w.harness.abortTask(live.record.id, ctx);
    const ended = await w.harness.waitForTask(live.record.id, ctx);
    expect((ended.state as { outcome: { status: string } }).outcome.status).toBe("aborted");
    expect(await w.active()).toBe(false);
  });

  it("starts the backoff over when new work arrives for a live watch", async () => {
    // Slow enough that a reset to 1 is still under 4 when it's sampled.
    const w = await setup((_n, id) => tick(key(id), { inProgress: 1 }), { pollMs: 20 });
    const backoff = async () => (await w.checkpoint())?.checkpoint?.backoff ?? 0;
    await w.ensure();
    await vi.waitFor(async () => expect(await backoff()).toBeGreaterThan(7), { timeout: 3_000 });
    await w.ensure();
    w.wake(w.conversation.id);
    await vi.waitFor(async () => expect(await backoff()).toBeLessThan(4));
  });

  it("writes nothing while the conversation isn't shown", async () => {
    const w = await setup((_n, id) => tick(key(id)));
    w.bind(undefined);
    await w.ensure();
    await new Promise((r) => setTimeout(r, 60));
    expect((await w.checkpoint())?.checkpoint?.ticks).toBe(0);
  });

  it("hands over a written-down follow-up once, after a tick that failed past writing it down", async () => {
    let failOnce = true;
    const w = await setup(
      (n, id) =>
        n === 1
          ? tick(key(id), {
              transitions: [event(key(id))],
              resumePrompt: "[follow-up] j1 completed",
            })
          : tick(key(id)),
      {
        delivered: async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error("died after the hand-over");
          }
        },
      },
    );
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    await vi.waitFor(async () =>
      expect(await inputs(w.conversation)).toEqual(["[follow-up] j1 completed"]),
    );
    expect(w.delivered).toEqual([["job:j1:completed"]]);
  });
});

describe("the Orbit watch on a held conversation", () => {
  const FOLLOW_UP = "[follow-up] j1 completed";
  const settles = (id: ConversationId, over: Partial<TickResult> = {}) =>
    tick(key(id), { transitions: [event(key(id))], resumePrompt: FOLLOW_UP, ...over });

  it("keeps its follow-up for the user past the cap, and starts no run", async () => {
    let w!: Awaited<ReturnType<typeof setup>>;
    w = await setup((n, id) => (n === 1 ? settles(id) : tick(key(id))));
    await holdFor(w.harness, w.conversation.id, { automatic: MAX_AUTO_FOLLOW_UPS });
    await w.ensure();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(await pendingOf(w.harness, w.conversation.id)).toEqual([
      { id: `watch:${w.conversation.id}:job:j1:completed`, content: FOLLOW_UP },
    ]);
    expect(await inputs(w.conversation)).toEqual([]);
    expect(w.delivered).toEqual([["job:j1:completed"]]);
    expect(w.held).toEqual([w.conversation.id]);
  });

  it("keeps a held follow-up across a reload, and hands it to nobody", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "orbit-watch-")), "db.sqlite");
    const first = await setup(
      (n, id) => (n === 1 ? settles(id, { inProgress: 1 }) : tick(key(id), { inProgress: 1 })),
      { pollMs: 20, storage: await openNodeSqliteStorage(file) },
    );
    await holdFor(first.harness, first.conversation.id, { paused: true });
    await first.ensure();
    await vi.waitFor(() => expect(first.held).toHaveLength(1));
    const id = first.conversation.id;
    await first.harness.close(ctx);

    const again = await setup((_n, at) => tick(key(at)), {
      storage: await openNodeSqliteStorage(file),
      reopen: id,
    });
    await again.ensure({ recover: true });
    await vi.waitFor(async () => expect(await again.active()).toBe(false));
    expect(await pendingOf(again.harness, id)).toEqual([
      { id: `watch:${id}:job:j1:completed`, content: FOLLOW_UP },
    ]);
    expect(await inputs(again.conversation)).toEqual([]);
    expect((await again.harness.snapshot(FollowUps, id, ctx))?.paused).toBe(true);
  });

  it("hands a kept follow-up over once when marking it delivered failed and the user then wrote", async () => {
    let fail = true;
    const attempts: string[][] = [];
    let w!: Awaited<ReturnType<typeof setup>>;
    // Galaxy reports the transition again for as long as the ledger hasn't had it delivered.
    w = await setup(
      (_n, id) =>
        w.delivered.some((k) => k.includes("job:j1:completed")) ? tick(key(id)) : settles(id),
      {
        pollMs: 150,
        delivered: async (keys) => {
          attempts.push([...keys]);
          if (fail) {
            fail = false;
            throw new Error("the ledger file refused the write");
          }
        },
      },
    );
    await holdFor(w.harness, w.conversation.id, { paused: true });
    await w.ensure();
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    await vi.waitFor(async () =>
      expect(await pendingOf(w.harness, w.conversation.id)).toHaveLength(1),
    );
    await userWrites(w.harness, w.conversation);
    w.wake(w.conversation.id);
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    await new Promise((r) => setTimeout(r, 50));
    expect(await inputs(w.conversation)).toEqual([FOLLOW_UP]);
    expect(w.delivered).toEqual([["job:j1:completed"]]);
  });
});

describe("wakeups", () => {
  it("keeps a wake that lands after a wait ended by its timer", async () => {
    const { wake, woken } = wakeups();
    const id = 3 as unknown as ConversationId;
    // A wait that ended some other way stops listening, as the watch's pause does.
    const ended = new AbortController();
    void woken(id, ended.signal);
    ended.abort();
    wake(id);
    let resolved = false;
    await woken(id).then(() => (resolved = true));
    expect(resolved).toBe(true);
  });

  it("keeps a wake that came with nobody waiting for the next wait", async () => {
    const { wake, woken } = wakeups();
    const id = 7 as unknown as ConversationId;
    wake(id);
    let resolved = false;
    await woken(id).then(() => (resolved = true));
    expect(resolved).toBe(true);
    // Used up: the next wait waits.
    let again = false;
    void woken(id).then(() => (again = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(again).toBe(false);
    wake(id);
    await new Promise((r) => setTimeout(r, 0));
    expect(again).toBe(true);
  });
});

describe("the watch's pace", () => {
  it("waits longer between polls after the first minute, up to two minutes", () => {
    const waits = Array.from({ length: 12 }, (_, i) => pollDelay(i + 1, 10_000) / 1000);
    expect(waits).toEqual([10, 10, 10, 10, 10, 10, 20, 40, 80, 120, 120, 120]);
  });
});

describe("the Orbit watch under auth expiry and closed-tab recovery", () => {
  it("exports a 5-minute slow auth re-probe interval", () => {
    expect(AUTH_WATCH_REPROBE_MS).toBe(5 * 60_000);
  });

  it("advances an unshown conversation in background and delivers its dossier once on attach", async () => {
    let bgCalls = 0;
    const DOSSIER_PROMPT =
      "[Orbit automatic Galaxy follow-up] j1 failed\n\n[Wake-Up Dossier]\n- stderr: boom";
    const w = await setup(
      (n, id) =>
        n === 1
          ? tick(key(id), {
              transitions: [event(key(id), "failed")],
              resumePrompt: DOSSIER_PROMPT,
            })
          : tick(key(id)),
      {
        pollMs: 5,
        background: async () => {
          bgCalls++;
          return { busy: bgCalls < 2 };
        },
      },
    );
    w.bind(undefined);
    await w.ensure();
    await vi.waitFor(() => expect(bgCalls).toBe(2));
    expect(w.polls).toEqual([]);
    expect(await inputs(w.conversation)).toEqual([]);

    // User re-opens / attaches the conversation: dossier is delivered once under deterministic requestId.
    w.bind(w.conversation.id);
    w.wake(w.conversation.id);
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.delivered).toEqual([["job:j1:failed"]]);
    await vi.waitFor(async () => expect(await inputs(w.conversation)).toEqual([DOSSIER_PROMPT]));
    // Re-submitting with the exact deterministic requestId is deduplicated by pi-durable.
    await w.conversation.submit(
      {
        type: "input",
        content: DOSSIER_PROMPT,
        requestId: `watch:${w.conversation.id}:job:j1:failed`,
      },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(await inputs(w.conversation)).toEqual([DOSSIER_PROMPT]);
  });

  it("parks a bound watch on result.authError instead of spinning and wakes immediately on credential update", async () => {
    let authBroken = true;
    const w = await setup(
      (_n, id) =>
        authBroken
          ? tick(key(id), {
              inProgress: 1,
              authError: { status: 401, message: "Galaxy API 401: Invalid API key" },
            })
          : tick(key(id), {
              transitions: [event(key(id))],
              resumePrompt: "[follow-up] j1 completed",
            }),
      { pollMs: 5, authReprobeMs: 60_000 },
    );

    await w.ensure();
    await vi.waitFor(() => expect(w.polls).toHaveLength(1));
    // Wait several normal pollMs intervals: parked watch must NOT spin!
    await new Promise((r) => setTimeout(r, 60));
    expect(w.polls).toHaveLength(1);
    expect(w.authPaused).toHaveLength(1);
    expect(w.authPaused[0].error.status).toBe(401);
    expect(await w.active()).toBe(true);

    // Credentials updated -> wakeAll() wakes parked watch immediately.
    authBroken = false;
    w.wakeAll();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
    expect(w.polls).toHaveLength(2);
    expect(w.delivered).toEqual([["job:j1:completed"]]);
  });

  it("parks an unbound background watch on authError without swallowing the warning until attached", async () => {
    let bgCalls = 0;
    let authBroken = true;
    const w = await setup(
      (_n, id) =>
        authBroken
          ? tick(key(id), {
              inProgress: 1,
              authError: { status: 401, message: "Invalid API key" },
            })
          : tick(key(id)),
      {
        pollMs: 5,
        authReprobeMs: 60_000,
        background: async () => {
          bgCalls++;
          if (authBroken) {
            return { busy: true, authError: { status: 401, message: "Invalid API key" } };
          }
          return { busy: false };
        },
      },
    );

    w.bind(undefined);
    await w.ensure();
    await vi.waitFor(() => expect(bgCalls).toBe(1));
    await new Promise((r) => setTimeout(r, 60));
    // Parked on authReprobeMs, not hammering background every 5ms, and NOT consuming authPaused while unshown.
    expect(bgCalls).toBe(1);
    expect(w.authPaused).toEqual([]);

    // User attaches while auth is still broken -> warning surfaces immediately once!
    w.bind(w.conversation.id);
    w.wake(w.conversation.id);
    await vi.waitFor(() => expect(w.authPaused).toHaveLength(1));
    expect(w.authPaused[0].error.status).toBe(401);

    // Reconnect wakes the parked bound watch immediately and completes cleanly.
    authBroken = false;
    w.wakeAll();
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
  });

  it("wakes an actually unbound auth-parked watch immediately on wakeAll", async () => {
    let bgCalls = 0;
    let authBroken = true;
    const w = await setup((_n, id) => tick(key(id)), {
      pollMs: 5,
      authReprobeMs: 60_000,
      background: async () => {
        bgCalls++;
        if (authBroken) {
          return { busy: true, authError: { status: 401, message: "Invalid API key" } };
        }
        return { busy: false };
      },
    });

    w.bind(undefined);
    await w.ensure();
    await vi.waitFor(() => expect(bgCalls).toBe(1));
    await new Promise((r) => setTimeout(r, 40));
    expect(bgCalls).toBe(1);

    // Wake while STILL unbound -> background re-polls immediately without waiting 60s.
    authBroken = false;
    w.wakeAll();
    await vi.waitFor(() => expect(bgCalls).toBe(2));

    w.bind(w.conversation.id);
    w.wake(w.conversation.id);
    await vi.waitFor(async () => expect(await w.active()).toBe(false));
  });

  it("cleans up wake state when a watch finishes via forget", async () => {
    const { wakeAll, woken, forget } = wakeups();
    const id = 21 as unknown as ConversationId;
    const ended = new AbortController();
    void woken(id, ended.signal);
    ended.abort();
    forget(id);
    wakeAll();
    // Since id was forgotten, wakeAll must not have queued an early wake for it.
    let resolved = false;
    void woken(id).then(() => (resolved = true));
    await new Promise((r) => setTimeout(r, 15));
    expect(resolved).toBe(false);
  });

  it("wakes every parked waiter via wakeAll without spuriously double-waking", async () => {
    const { wakeAll, woken } = wakeups();
    const id1 = 10 as unknown as ConversationId;
    const id2 = 11 as unknown as ConversationId;
    let r1 = false;
    let r2 = false;
    const p1 = woken(id1).then(() => (r1 = true));
    const p2 = woken(id2).then(() => (r2 = true));
    wakeAll();
    await Promise.all([p1, p2]);
    expect(r1).toBe(true);
    expect(r2).toBe(true);

    // Next wait must wait (not spuriously resolved by a leftover early flag).
    let r1Again = false;
    void woken(id1).then(() => (r1Again = true));
    await new Promise((r) => setTimeout(r, 15));
    expect(r1Again).toBe(false);
  });
});
