import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { setGalaxyTransport } from "../extensions/orbit/galaxy-api";
import { renderJobYaml } from "../extensions/orbit/galaxy-job-block";
import { renderInvocationYaml } from "../extensions/orbit/notebook-writer";
import { resetState, setNotebookPath } from "../extensions/orbit/state";
import {
  createMemoryLedger,
  setSubmissionLedger,
  submissionLedger,
  terminalEventKey,
} from "../extensions/orbit/submission-ledger";
import {
  AUTH_REPROBE_MS,
  clearAuthBlocked,
  pollerIdle,
  pollGalaxyNow,
  startGalaxyPoller,
  stopGalaxyPoller,
} from "../extensions/orbit/galaxy-poller";
import {
  openDesktopFileSubmissionLedger,
  registerSessionLifecycle,
} from "../extensions/orbit/session-lifecycle";
import {
  AUTO_FOLLOW_UP_PREFIX,
  buildResumePrompt,
  clearAutoFollowUpTurn,
  createFollowUpDelivery,
  isAutoFollowUpTurnActive,
  markAutoFollowUpTurnStart,
} from "../extensions/orbit/auto-resume";
import { GALAXY_OP_POLICY } from "../extensions/orbit/galaxy-op-policy";
import { profileFromEnv, setCapabilityProfile } from "../shared/capability-profile.js";
import { runOp } from "./galaxy-test-helpers";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const SERVER = "https://galaxy.test";

const jobBlock = (jobId: string, over: Partial<Parameters<typeof renderJobYaml>[0]> = {}): string =>
  renderJobYaml({
    jobId,
    galaxyServerUrl: SERVER,
    notebookAnchor: "step-1",
    label: "fastqc",
    toolId: "fastqc",
    submittedAt: "2026-12-07T00:00:00Z",
    status: "in_progress",
    ...over,
  });

const invocationBlock = (
  invocationId: string,
  over: Partial<Parameters<typeof renderInvocationYaml>[0]> = {},
): string =>
  renderInvocationYaml({
    invocationId,
    galaxyServerUrl: SERVER,
    notebookAnchor: "step-wf",
    label: "RNA-seq",
    submittedAt: "2026-12-07T00:00:00Z",
    status: "in_progress",
    ...over,
  });

describe("Track 2C: durable unattended wake-up hardening", () => {
  let dir: string;
  let nb: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-wakeup-durability-"));
    nb = path.join(dir, "notebook.md");
    setNotebookPath(nb);
    setSubmissionLedger(null);
    clearAuthBlocked();
    clearAutoFollowUpTurn();
  });

  afterEach(async () => {
    stopGalaxyPoller();
    await pollerIdle();
    vi.restoreAllMocks();
    setGalaxyTransport(null);
    setSubmissionLedger(null);
    setCapabilityProfile(null);
    clearAuthBlocked();
    clearAutoFollowUpTurn();
    resetState();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("persisted Desktop/CLI SubmissionLedger & restart dedupe", () => {
    it("recovers a reserved transition after crash+reload and delivers it exactly once", async () => {
      const opened1 = openDesktopFileSubmissionLedger(dir);
      expect(opened1.warning).toBeUndefined();
      expect(opened1.fileBacked).toBe(true);
      setSubmissionLedger(opened1.ledger);

      const jobId = "a000000000000001";
      const key = terminalEventKey("job", jobId, "completed");
      await submissionLedger().reserve({
        recordKey: nb,
        kind: "job",
        id: jobId,
        from: "in_progress",
        to: "completed",
        outcome: "completed",
        label: "fastqc",
        notebookAnchor: "step-1",
        key,
      });
      // Simulate the block write landing right before the process died (before confirm/deliver).
      fs.writeFileSync(nb, jobBlock(jobId, { status: "completed", galaxyState: "ok" }));

      // Simulate restart: load fresh ledger from disk.
      const ledgerFile = path.join(dir, ".loom", "submission-ledger.json");
      expect(fs.existsSync(ledgerFile)).toBe(true);

      const opened2 = openDesktopFileSubmissionLedger(dir);
      expect(opened2.warning).toBeUndefined();
      setSubmissionLedger(opened2.ledger);

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async () => jsonResp({ id: jobId, state: "ok", tool_id: "fastqc", outputs: {} }),
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      await pollGalaxyNow();
      expect(resume).toHaveBeenCalledOnce();
      expect(resume.mock.calls[0][0]).toContain(jobId);

      // Restart again after delivery: 0 duplicates.
      stopGalaxyPoller();
      const opened3 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened3.ledger);
      const resume2 = vi.fn();
      startGalaxyPoller(vi.fn(), resume2);
      await pollGalaxyNow();
      expect(resume2).not.toHaveBeenCalled();
    });

    it("delivers 0 duplicates after restart following a delivered failed job event", async () => {
      const opened1 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened1.ledger);
      const jobId = "a000000000000002";
      fs.writeFileSync(nb, jobBlock(jobId));

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async () =>
          jsonResp({
            id: jobId,
            state: "error",
            tool_id: "fastqc",
            exit_code: 1,
            tool_stderr: "boom",
            outputs: {},
          }),
      });

      const resume1 = vi.fn();
      startGalaxyPoller(vi.fn(), resume1);
      await pollGalaxyNow();
      expect(resume1).toHaveBeenCalledOnce();
      expect(resume1.mock.calls[0][0]).toContain('"outcome": "failed"');

      stopGalaxyPoller();
      const opened2 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened2.ledger);
      const resume2 = vi.fn();
      startGalaxyPoller(vi.fn(), resume2);
      await pollGalaxyNow();
      expect(resume2).not.toHaveBeenCalled();
    });

    it("never re-confirms or re-delivers kept delivered failing/early_fail events via settleLeftovers", async () => {
      const opened1 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened1.ledger);
      const invId = "b000000000000077";
      const attemptId = "01JATTEMPT0000000000000077";
      const failingKey = terminalEventKey("invocation", invId, "failing");
      const earlyKey = terminalEventKey("job", attemptId, "early_fail");

      await opened1.ledger.reserve({
        recordKey: nb,
        kind: "invocation",
        id: invId,
        from: "in_progress",
        to: "in_progress",
        outcome: "failing",
        label: "wf",
        key: failingKey,
      });
      await opened1.ledger.confirm(nb, failingKey);
      await opened1.ledger.reserve({
        recordKey: nb,
        kind: "job",
        id: attemptId,
        from: "in_progress",
        to: "in_progress",
        outcome: "early_fail",
        label: "mapped",
        key: earlyKey,
      });
      await opened1.ledger.confirm(nb, earlyKey);
      await opened1.ledger.delivered(nb, [failingKey, earlyKey]);

      // Reload from disk: reserved() must return ONLY state==="reserved" (never delivered).
      const opened2 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened2.ledger);
      expect(await opened2.ledger.reserved(nb)).toEqual([]);
      expect(await opened2.ledger.undelivered(nb)).toEqual([]);

      fs.writeFileSync(
        nb,
        [
          invocationBlock(invId, { status: "in_progress" }),
          jobBlock("c100000000000001", { attemptId, historyId: "h1", status: "failed" }),
          jobBlock("c100000000000002", { attemptId, historyId: "h1", status: "failed" }),
          jobBlock("c100000000000003", { attemptId, historyId: "h1", status: "in_progress" }),
        ].join("\n"),
      );
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          if (p === `/api/invocations/${invId}`) {
            return jsonResp({
              id: invId,
              state: "scheduled",
              workflow_id: "wf-1",
              history_id: "h1",
              steps: [
                {
                  id: "s1",
                  order_index: 0,
                  state: "scheduled",
                  jobs: [
                    { id: "wj1", state: "error", tool_id: "fastqc" },
                    { id: "wj2", state: "running", tool_id: "fastqc" },
                  ],
                },
              ],
            });
          }
          return jsonResp({ id: "c100000000000003", state: "running", tool_id: "fastqc" });
        },
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const tick = await pollGalaxyNow();
      expect(tick.transitions).toEqual([]);
      expect(resume).not.toHaveBeenCalled();
    });

    it("dedupes delivered failing and early_fail alerts across restarts and settles crashed mid-flight reservations", async () => {
      const invId = "b000000000000001";
      const attemptId = "01JATTEMPT0000000000000099";

      const opened1 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened1.ledger);

      // Pre-seed a crashed reservation for a mid-flight failing invocation while still in_progress.
      const failingKey = terminalEventKey("invocation", invId, "failing");
      await submissionLedger().reserve({
        recordKey: nb,
        kind: "invocation",
        id: invId,
        from: "in_progress",
        to: "in_progress",
        outcome: "failing",
        label: "RNA-seq",
        notebookAnchor: "step-wf",
        detail: "1 job(s) failed, 2 still running",
        key: failingKey,
      });

      fs.writeFileSync(
        nb,
        [
          invocationBlock(invId, { status: "in_progress" }),
          jobBlock("c000000000000001", { attemptId, historyId: "h1", status: "failed" }),
          jobBlock("c000000000000002", { attemptId, historyId: "h1", status: "failed" }),
          jobBlock("c000000000000003", { attemptId, historyId: "h1", status: "in_progress" }),
          jobBlock("c000000000000004", { attemptId, historyId: "h1", status: "in_progress" }),
          jobBlock("c000000000000005", { attemptId, historyId: "h1", status: "in_progress" }),
        ].join("\n"),
      );

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          if (p === `/api/invocations/${invId}`) {
            return jsonResp({
              id: invId,
              state: "scheduled",
              workflow_id: "wf-1",
              history_id: "h1",
              steps: [
                {
                  id: "s1",
                  order_index: 0,
                  state: "scheduled",
                  jobs: [
                    { id: "wj1", state: "error", tool_id: "hisat2" },
                    { id: "wj2", state: "running", tool_id: "hisat2" },
                    { id: "wj3", state: "running", tool_id: "hisat2" },
                  ],
                },
              ],
            });
          }
          const jobMatch = p.match(/^\/api\/jobs\/([^/]+)$/);
          if (jobMatch) {
            const jid = jobMatch[1];
            const isFailed =
              jid === "c000000000000001" || jid === "c000000000000002" || jid === "wj1";
            return jsonResp({
              id: jid,
              state: isFailed ? "error" : "running",
              tool_id: "fastqc",
              exit_code: isFailed ? 1 : null,
              tool_stderr: isFailed ? "Fatal: corrupt input fastq" : "",
            });
          }
          return jsonResp({});
        },
      });

      // Reload from disk (simulating restart with crashed reservation).
      const opened2 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened2.ledger);

      const resume1 = vi.fn();
      startGalaxyPoller(vi.fn(), resume1);
      const tick1 = await pollGalaxyNow();
      expect(resume1).toHaveBeenCalledOnce();
      expect(tick1.transitions.map((t) => t.outcome).sort()).toEqual(["early_fail", "failing"]);
      expect(tick1.earlyFailAlerts).toHaveLength(2);

      // Tick 2 in same process: 0 duplicates.
      const tick2 = await pollGalaxyNow();
      expect(tick2.transitions).toEqual([]);
      expect(resume1).toHaveBeenCalledOnce();

      // Restart process from disk: 0 duplicates for both failing and early_fail.
      stopGalaxyPoller();
      const opened3 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened3.ledger);
      const resume2 = vi.fn();
      startGalaxyPoller(vi.fn(), resume2);
      const tick3 = await pollGalaxyNow();
      expect(tick3.transitions).toEqual([]);
      expect(resume2).not.toHaveBeenCalled();
    });

    it("falls back cleanly with a visible warning when the ledger JSON is corrupt", async () => {
      const loomDir = path.join(dir, ".loom");
      fs.mkdirSync(loomDir, { recursive: true });
      fs.writeFileSync(path.join(loomDir, "submission-ledger.json"), "{not valid json", "utf8");

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opened = openDesktopFileSubmissionLedger(dir);
      expect(opened.warning).toMatch(/corrupt/i);
      expect(opened.fileBacked).toBe(true);
      expect(warnSpy).toHaveBeenCalled();

      // Subsequent writes atomically replace the corrupt file.
      await opened.ledger.reserve({
        recordKey: nb,
        kind: "job",
        id: "j-clean",
        from: "in_progress",
        to: "completed",
        outcome: "completed",
        label: "clean",
        key: terminalEventKey("job", "j-clean", "completed"),
      });
      const raw = JSON.parse(fs.readFileSync(path.join(loomDir, "submission-ledger.json"), "utf8"));
      expect(raw.events[nb]).toHaveLength(1);
    });

    it("warns and resets cleanly when the ledger JSON is zero-length", () => {
      const loomDir = path.join(dir, ".loom");
      fs.mkdirSync(loomDir, { recursive: true });
      fs.writeFileSync(path.join(loomDir, "submission-ledger.json"), "", "utf8");

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opened = openDesktopFileSubmissionLedger(dir);
      expect(opened.warning).toMatch(/empty|corrupt/i);
      expect(opened.fileBacked).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    });

    it("gates Desktop file ledger installation on files && ui !== worker and preserves host ledgers", async () => {
      const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<void>>> = {};
      const fakePi = {
        on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
          (handlers[event] ??= []).push(fn);
        },
        sendUserMessage: vi.fn(),
        appendEntry: vi.fn(),
      };
      registerSessionLifecycle(fakePi as never);
      const fakeCtx = {
        hasUI: false,
        isIdle: () => true,
        ui: { setToolsExpanded: vi.fn(), notify: vi.fn() },
        sessionManager: { getSessionId: () => "sess-gate", getSessionFile: () => undefined },
        mode: "print",
      };

      const prevCwd = process.cwd();
      process.chdir(dir);
      try {
        // Under files: false, session_start must NOT install a file ledger or create .loom.
        setCapabilityProfile({ ...profileFromEnv({}), files: false, ui: "terminal" });
        for (const h of handlers.session_start ?? []) await h({}, fakeCtx);
        expect(fs.existsSync(path.join(dir, ".loom", "submission-ledger.json"))).toBe(false);
        stopGalaxyPoller();

        // Under ui: "worker", session_start must NOT install a file ledger either.
        setSubmissionLedger(null);
        setCapabilityProfile({ ...profileFromEnv({}), files: true, ui: "worker" });
        for (const h of handlers.session_start ?? []) await h({}, fakeCtx);
        expect(fs.existsSync(path.join(dir, ".loom", "submission-ledger.json"))).toBe(false);
        stopGalaxyPoller();

        // Custom host-installed ledger (e.g. Postgres) is preserved across session_start.
        const customHostLedger = createMemoryLedger();
        setSubmissionLedger(customHostLedger);
        setCapabilityProfile({ ...profileFromEnv({}), files: true, ui: "desktop" });
        for (const h of handlers.session_start ?? []) await h({}, fakeCtx);
        expect(submissionLedger()).toBe(customHostLedger);
        stopGalaxyPoller();

        // Without a host ledger on Desktop, session_start installs a file ledger and reuses it on re-fire.
        setSubmissionLedger(null);
        for (const h of handlers.session_start ?? []) await h({}, fakeCtx);
        const installedFirst = submissionLedger();
        for (const h of handlers.session_start ?? []) await h({}, fakeCtx);
        expect(submissionLedger()).toBe(installedFirst);
      } finally {
        stopGalaxyPoller();
        process.chdir(prevCwd);
      }
    });

    it("falls back to an in-memory ledger with a visible warning when .loom is unwritable", () => {
      // Place a regular file where `.loom` directory would be created so mkdirSync fails.
      fs.writeFileSync(path.join(dir, ".loom"), "not a dir", "utf8");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const opened = openDesktopFileSubmissionLedger(dir);
      expect(opened.fileBacked).toBe(false);
      expect(opened.warning).toMatch(/in-memory|could not/i);
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe("401 vs per-resource 403 auth parking & recovery", () => {
    it("pauses polling on 401 with one toast, makes 0 requests while paused, recovers on cred change or after AUTH_REPROBE_MS", async () => {
      const jobId = "d000000000000001";
      fs.writeFileSync(nb, jobBlock(jobId));

      let apiKey = "expired-key";
      let authOk = false;
      const requests: string[] = [];

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          requests.push(p);
          if (!authOk) return jsonResp({ err_msg: "Invalid API key" }, 401);
          if (p === "/api/users/current") return jsonResp({ id: "u1", username: "tester" });
          return jsonResp({ id: jobId, state: "running", tool_id: "fastqc" });
        },
      });

      let nowMs = 1_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => nowMs);

      const notify = vi.fn();
      startGalaxyPoller(notify, vi.fn());
      const tick1 = await pollGalaxyNow();
      expect(tick1.authError).toMatchObject({ status: 401 });
      expect(notify).toHaveBeenCalledOnce();
      expect(notify.mock.calls[0][1]).toBe("warning");
      const reqCountAfterTick1 = requests.length;

      // Second tick while creds unchanged and within AUTH_REPROBE_MS -> 0 Galaxy requests!
      nowMs += 30_000;
      const tick2 = await pollGalaxyNow();
      expect(tick2.authError).toMatchObject({ status: 401 });
      expect(requests).toHaveLength(reqCountAfterTick1);
      expect(notify).toHaveBeenCalledOnce();

      // Advance past AUTH_REPROBE_MS with Galaxy still returning 401 -> 1 probe, stays paused.
      nowMs += AUTH_REPROBE_MS;
      const tick3 = await pollGalaxyNow();
      expect(tick3.authError).toMatchObject({ status: 401 });
      expect(requests.slice(reqCountAfterTick1)).toEqual(["/api/users/current"]);
      expect(notify).toHaveBeenCalledOnce();

      // Advance past AUTH_REPROBE_MS again, now Galaxy returns 200 -> auto-recovers!
      authOk = true;
      nowMs += AUTH_REPROBE_MS;
      const tick4 = await pollGalaxyNow();
      expect(tick4.authError).toBeUndefined();
      expect(requests).toContain(`/api/jobs/${jobId}`);

      // Trigger 401 again, then immediately swap credentials -> recovers without waiting AUTH_REPROBE_MS.
      authOk = false;
      const tick5 = await pollGalaxyNow();
      expect(tick5.authError).toMatchObject({ status: 401 });
      const beforeCredChange = requests.length;

      apiKey = "fresh-new-key";
      authOk = true;
      const tick6 = await pollGalaxyNow();
      expect(tick6.authError).toBeUndefined();
      expect(requests.length).toBeGreaterThan(beforeCredChange);
    });

    it("does NOT pause polling on a per-resource 403 when GET /api/users/current returns 200", async () => {
      const forbiddenJob = "e000000000000001";
      const okJob = "e000000000000002";
      fs.writeFileSync(nb, [jobBlock(forbiddenJob), jobBlock(okJob)].join("\n"));

      const probes: string[] = [];
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "valid-key" }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/api/users/current") {
            probes.push(p);
            return jsonResp({ id: "u1", username: "tester" }, 200);
          }
          if (p === `/api/jobs/${forbiddenJob}`) {
            return jsonResp({ err_msg: "Item is not accessible" }, 403);
          }
          if (p === `/api/jobs/${okJob}`) {
            return jsonResp({ id: okJob, state: "ok", tool_id: "fastqc", outputs: {} });
          }
          return jsonResp({});
        },
      });

      const notify = vi.fn();
      const resume = vi.fn();
      startGalaxyPoller(notify, resume);
      const tick = await pollGalaxyNow();
      expect(probes).toEqual(["/api/users/current"]);
      expect(tick.authError).toBeUndefined();
      expect(tick.transitions.map((t) => t.id)).toEqual([okJob]);
      expect(resume).toHaveBeenCalledOnce();
    });

    it("pauses polling when an invocation check hits 403 and /api/users/current also returns 403", async () => {
      const invId = "e000000000000009";
      fs.writeFileSync(nb, invocationBlock(invId));

      const requests: string[] = [];
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "revoked-key" }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          requests.push(p);
          return jsonResp({ err_msg: "Forbidden" }, 403);
        },
      });

      startGalaxyPoller(vi.fn(), vi.fn());
      const tick1 = await pollGalaxyNow();
      expect(tick1.authError).toMatchObject({ status: 403 });
      expect(requests).toContain("/api/users/current");

      const countAfterFirst = requests.length;
      const tick2 = await pollGalaxyNow();
      expect(tick2.authError).toMatchObject({ status: 403 });
      expect(requests).toHaveLength(countAfterFirst);
    });

    it("treats HTTP 200 null from /api/users/current on a 403 probe as credential-level auth failure", async () => {
      const jobId = "e000000000000010";
      fs.writeFileSync(nb, jobBlock(jobId));

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "cookie" }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          if (p === "/api/users/current") return jsonResp(null, 200);
          return jsonResp({ err_msg: "Forbidden" }, 403);
        },
      });

      startGalaxyPoller(vi.fn(), vi.fn());
      const tick = await pollGalaxyNow();
      expect(tick.authError).toMatchObject({ status: 401 });
    });

    it("ignores a stale 401 from old credentials that resolves after credentials were switched", async () => {
      const jobId = "e000000000000011";
      fs.writeFileSync(nb, jobBlock(jobId));

      let apiKey = "old-expired-key";
      let releaseOld!: () => void;
      const oldGate = new Promise<void>((r) => (releaseOld = r));

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey }),
        fetch: async (_url, init) => {
          const sentKey = new Headers(init.headers).get("x-api-key");
          if (sentKey === "old-expired-key") {
            await oldGate;
            return jsonResp({ err_msg: "Invalid API key" }, 401);
          }
          return jsonResp({ id: jobId, state: "ok", tool_id: "fastqc", outputs: {} });
        },
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const firstTick = pollGalaxyNow();
      // Wait for old request to be in flight, then swap to fresh credentials before old 401 lands.
      await new Promise((r) => setTimeout(r, 15));
      apiKey = "fresh-valid-key";
      releaseOld();

      const tick1 = await firstTick;
      expect(tick1.authError).toBeUndefined();

      // Next tick must NOT be auth-paused; it polls with fresh-valid-key and completes!
      const tick2 = await pollGalaxyNow();
      expect(tick2.authError).toBeUndefined();
      expect(tick2.transitions.map((t) => t.id)).toEqual([jobId]);
      expect(resume).toHaveBeenCalledOnce();
    });

    it("holds confirmed transitions on a first-401 tick and delivers with dossier once auth recovers", async () => {
      const jobOk = "e000000000000021";
      const jobUnauthorized = "e000000000000022";
      fs.writeFileSync(nb, [jobBlock(jobOk), jobBlock(jobUnauthorized)].join("\n"));

      let apiKey = "key-1";
      let failSecond = true;
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey }),
        fetch: async (url) => {
          const p = new URL(url).pathname;
          if (p === `/api/jobs/${jobUnauthorized}` && failSecond) {
            return jsonResp({ err_msg: "Token expired" }, 401);
          }
          return jsonResp({
            id: p.split("/").pop(),
            state: "ok",
            tool_id: "fastqc",
            outputs: {},
          });
        },
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const tick1 = await pollGalaxyNow();
      expect(tick1.authError).toMatchObject({ status: 401 });
      // Transition for jobOk was persisted and confirmed, but held instead of firing dossier-less.
      expect(resume).not.toHaveBeenCalled();
      expect((await submissionLedger().undelivered(nb)).map((e) => e.id)).toEqual([jobOk]);

      // Credentials refreshed -> next tick recovers and delivers both cleanly!
      apiKey = "key-2";
      failSecond = false;
      const tick2 = await pollGalaxyNow();
      expect(tick2.authError).toBeUndefined();
      expect(resume).toHaveBeenCalledOnce();
      expect(tick2.transitions.map((t) => t.id).sort()).toEqual([jobOk, jobUnauthorized]);
    });
  });

  describe("code-enforced no-auto-cancel", () => {
    it("starts buildResumePrompt with AUTO_FOLLOW_UP_PREFIX so prompt and guard never drift", () => {
      const prompt = buildResumePrompt([
        { kind: "job", id: "j1", label: "fastqc", outcome: "failed" },
      ]);
      expect(prompt.startsWith(AUTO_FOLLOW_UP_PREFIX)).toBe(true);
    });

    it("refuses cancel_workflow_invocation through real tool/policy dispatch during auto follow-up and allows on user turn", async () => {
      const seenRequests: string[] = [];
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async (url) => {
          seenRequests.push(new URL(url).pathname);
          return jsonResp({ id: "inv-dispatch", state: "cancelled" });
        },
      });

      markAutoFollowUpTurnStart();
      const refusedRes = await runOp("cancel_workflow_invocation", {
        invocation_id: "inv-dispatch",
      });
      expect(refusedRes.isError).toBe(true);
      expect(JSON.stringify(refusedRes.content)).toMatch(/cannot cancel|confirm/i);
      expect(seenRequests).toEqual([]);

      clearAutoFollowUpTurn();
      const allowedRes = await runOp("cancel_workflow_invocation", {
        invocation_id: "inv-dispatch",
      });
      expect(allowedRes.isError).toBe(false);
      expect(seenRequests).toContain("/api/invocations/inv-dispatch");
    });

    it("refuses cancel_workflow_invocation during an automatic follow-up turn and allows it on real user turns", async () => {
      const policy = GALAXY_OP_POLICY.cancel_workflow_invocation;
      expect(policy?.check).toBeTypeOf("function");

      const sig = new AbortController().signal;
      expect(await policy!.check!({ invocation_id: "inv-1" }, { signal: sig })).toBeUndefined();

      markAutoFollowUpTurnStart();
      expect(isAutoFollowUpTurnActive()).toBe(true);
      const refused = await policy!.check!({ invocation_id: "inv-1" }, { signal: sig });
      expect(refused).toMatch(/cannot cancel|confirm cancellation/i);

      clearAutoFollowUpTurn();
      expect(isAutoFollowUpTurnActive()).toBe(false);
      expect(await policy!.check!({ invocation_id: "inv-1" }, { signal: sig })).toBeUndefined();
    });

    it("tracks automatic follow-up turns through createFollowUpDelivery and clears on userInput or agentSettled", async () => {
      const sig = new AbortController().signal;
      const send = vi.fn();
      const delivery = createFollowUpDelivery(send, { graceMs: 10 });

      delivery.deliver("[Orbit automatic Galaxy follow-up] job failed");
      expect(isAutoFollowUpTurnActive()).toBe(true);
      expect(
        await GALAXY_OP_POLICY.cancel_workflow_invocation.check!(
          { invocation_id: "inv-1" },
          { signal: sig },
        ),
      ).toMatch(/cannot cancel/i);

      delivery.agentSettled();
      expect(isAutoFollowUpTurnActive()).toBe(false);
      expect(
        await GALAXY_OP_POLICY.cancel_workflow_invocation.check!(
          { invocation_id: "inv-1" },
          { signal: sig },
        ),
      ).toBeUndefined();

      // Browser worker path: follow-up message recorded directly via message_end without deliver().
      delivery.userMessageRecorded("[Orbit automatic Galaxy follow-up] early fail");
      expect(isAutoFollowUpTurnActive()).toBe(true);
      expect(
        await GALAXY_OP_POLICY.cancel_workflow_invocation.check!(
          { invocation_id: "inv-2" },
          { signal: sig },
        ),
      ).toMatch(/cannot cancel/i);

      // Real user input lifts the auto-cancel block immediately.
      delivery.userInput();
      expect(isAutoFollowUpTurnActive()).toBe(false);
      expect(
        await GALAXY_OP_POLICY.cancel_workflow_invocation.check!(
          { invocation_id: "inv-2" },
          { signal: sig },
        ),
      ).toBeUndefined();
    });
  });

  describe("mapped-collection early-fail watchdog", () => {
    it("emits 1 early_fail follow-up with dossier and cancel offer, 0 duplicates across ticks, and 0 cancel API calls", async () => {
      const attemptId = "01JATTEMPT0000000000000042";
      fs.writeFileSync(
        nb,
        [
          jobBlock("f000000000000001", { attemptId, historyId: "h-batch", status: "failed" }),
          jobBlock("f000000000000002", { attemptId, historyId: "h-batch", status: "failed" }),
          jobBlock("f000000000000003", { attemptId, historyId: "h-batch", status: "in_progress" }),
          jobBlock("f000000000000004", { attemptId, historyId: "h-batch", status: "in_progress" }),
          jobBlock("f000000000000005", { attemptId, historyId: "h-batch", status: "in_progress" }),
        ].join("\n"),
      );

      const methods: Array<{ method: string; path: string }> = [];
      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async (url, init) => {
          const p = new URL(url).pathname;
          methods.push({ method: init.method ?? "GET", path: p });
          const m = p.match(/^\/api\/jobs\/([^/]+)$/);
          if (m) {
            const jid = m[1];
            const isFailed = jid === "f000000000000001" || jid === "f000000000000002";
            return jsonResp({
              id: jid,
              state: isFailed ? "error" : "running",
              tool_id: "fastqc",
              exit_code: isFailed ? 2 : null,
              tool_stderr: isFailed ? "Error: truncated gzip stream" : "",
            });
          }
          return jsonResp({});
        },
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const tick1 = await pollGalaxyNow();
      expect(resume).toHaveBeenCalledOnce();
      expect(tick1.earlyFailAlerts).toHaveLength(1);
      expect(tick1.earlyFailAlerts![0]).toMatchObject({
        cohortKey: `job_cohort:${attemptId}`,
        autoCancel: false,
        failedCount: 2,
        activeCount: 3,
      });
      expect(tick1.resumePrompt).toContain("early_fail");
      expect(tick1.resumePrompt).toContain("truncated gzip stream");
      expect(tick1.resumePrompt).toMatch(/never auto-cancel|confirm before cancelling/i);
      // Zero mutating / cancel calls sent to Galaxy.
      expect(methods.filter((m) => m.method !== "GET")).toEqual([]);

      // Subsequent tick produces 0 duplicate alerts.
      const tick2 = await pollGalaxyNow();
      expect(tick2.transitions).toEqual([]);
      expect(resume).toHaveBeenCalledOnce();
    });

    it("ignores mapped cohorts belonging to a different Galaxy server", async () => {
      const attemptId = "01JATTEMPT0000000000000088";
      fs.writeFileSync(
        nb,
        [
          jobBlock("f100000000000001", {
            attemptId,
            galaxyServerUrl: "https://other-galaxy.test",
            historyId: "h-other",
            status: "failed",
          }),
          jobBlock("f100000000000002", {
            attemptId,
            galaxyServerUrl: "https://other-galaxy.test",
            historyId: "h-other",
            status: "failed",
          }),
          jobBlock("f100000000000003", {
            attemptId,
            galaxyServerUrl: "https://other-galaxy.test",
            historyId: "h-other",
            status: "in_progress",
          }),
        ].join("\n"),
      );

      setGalaxyTransport({
        credentials: () => ({ url: SERVER, apiKey: "test-key" }),
        fetch: async () =>
          jsonResp({ id: "f100000000000003", state: "running", tool_id: "fastqc" }),
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const tick = await pollGalaxyNow();
      expect(tick.earlyFailAlerts).toBeUndefined();
      expect(tick.transitions).toEqual([]);
      expect(resume).not.toHaveBeenCalled();
    });

    it("re-derives earlyFail alert context when delivering a recovered failing/early_fail event after restart", async () => {
      const attemptId = "01JATTEMPT0000000000000066";
      const invId = "b000000000000066";
      const opened1 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened1.ledger);

      const earlyKey = terminalEventKey("job", attemptId, "early_fail");
      const failingKey = terminalEventKey("invocation", invId, "failing");
      await opened1.ledger.reserve({
        recordKey: nb,
        kind: "job",
        id: attemptId,
        from: "in_progress",
        to: "in_progress",
        outcome: "early_fail",
        label: "fastqc",
        key: earlyKey,
      });
      await opened1.ledger.confirm(nb, earlyKey);
      await opened1.ledger.reserve({
        recordKey: nb,
        kind: "invocation",
        id: invId,
        from: "in_progress",
        to: "in_progress",
        outcome: "failing",
        label: "RNA-seq",
        detail: "2 job(s) failed, 3 still running",
        key: failingKey,
      });
      await opened1.ledger.confirm(nb, failingKey);

      fs.writeFileSync(
        nb,
        [
          invocationBlock(invId, {
            status: "in_progress",
            totalJobs: 6,
            completedJobs: 1,
            failedJobs: 2,
          }),
          jobBlock("f200000000000001", { attemptId, historyId: "h-rec", status: "failed" }),
          jobBlock("f200000000000002", { attemptId, historyId: "h-rec", status: "failed" }),
          jobBlock("f200000000000003", { attemptId, historyId: "h-rec", status: "in_progress" }),
        ].join("\n"),
      );

      // Reload from disk without active Galaxy credentials so tickJobs/checkInvocations skip,
      // forcing deliverEvents to backfill earlyFail metadata directly from the notebook blocks.
      const opened2 = openDesktopFileSubmissionLedger(dir);
      setSubmissionLedger(opened2.ledger);
      setGalaxyTransport({
        credentials: () => ({ url: undefined, apiKey: undefined }),
        fetch: async () => jsonResp({}),
      });

      const resume = vi.fn();
      startGalaxyPoller(vi.fn(), resume);
      const tick = await pollGalaxyNow();
      expect(resume).toHaveBeenCalledOnce();
      expect(tick.earlyFailAlerts).toHaveLength(2);
      expect(tick.resumePrompt).toContain("[Early-fail alerts -- never auto-cancel]");
      expect(tick.resumePrompt).toContain("cancel_workflow_invocation");
      expect(tick.resumePrompt).toContain("h-rec");
    });
  });
});
