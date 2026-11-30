// @vitest-environment node
import { defineExtension, defineTask, type Conversation } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";

import { watchChat, type ChatEvent } from "./events";
import { context, Runtime } from "./runtime";

/** A conversation task that throws on its first phase, so pi-durable faults it. */
const boom = defineTask<{ message: string }, { phase: "go" }, null>({
  name: "events-test.boom",
  version: 1,
  initial: () => ({ phase: "go" }),
  phases: {
    go: async (task) => {
      throw new Error(task.input.message);
    },
  },
  abort: async (_task, runtime, ctx) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
  },
});

const opened: Runtime[] = [];

async function runtime() {
  const r = await Runtime.open({
    storage: await openNodeSqliteStorage(":memory:"),
    config: { galaxy_root: "http://galaxy.test/", ai_base_url: "http://llm.test/v1" },
    extensions: [defineExtension({ name: "events-test", tasks: [boom] })],
  });
  opened.push(r);
  return r;
}

const fault = (conversation: Conversation, message: string) =>
  conversation.commit(
    (tx) =>
      tx.createTask(
        boom,
        { message },
        { ownership: { kind: "conversation" }, conversationId: conversation.id, background: true },
      ),
    context,
  );

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(done()).toBe(true);
};

afterEach(async () => {
  for (const r of opened.splice(0)) await r.close().catch(() => {});
});

describe("watchChat", () => {
  it("reports a task of the conversation that faulted, and none of another's", async () => {
    const r = await runtime();
    const shown = await r.create({ historyId: "h1" });
    const other = await r.create({ historyId: "h2" });
    const stream = await watchChat(r.harness, shown, context);
    const seen: ChatEvent[] = [];
    stream.start(async (events) => void seen.push(...events));

    await r.harness.waitForTask(await fault(other, "not this one"), context).catch(() => {});
    await r.harness.waitForTask(await fault(shown, "the tick's commit was refused"), context);
    const failed = () => seen.filter((e) => e.type === "task_failed");
    await until(() => failed().length > 0);
    stream.stop();
    expect(failed()).toEqual([
      {
        type: "task_failed",
        kind: "events-test.boom",
        message: "the tick's commit was refused",
      },
    ]);
  });
});
