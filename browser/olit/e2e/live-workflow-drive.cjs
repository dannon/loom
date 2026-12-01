// The live path nothing else covers: a real workflow invoked on a real Galaxy, through the
// four-stage gate, with the record written to a Galaxy Page. Needs a real model and key.
const { chromium } = require("playwright");

const OUT = process.env.OUT || "/tmp";
const APP = process.env.APP_URL || "http://localhost:5173/";
const GALAXY = process.env.GALAXY_ROOT || "http://127.0.0.1:8080";
const KEY = process.env.GALAXY_KEY;
const HISTORY = process.env.HISTORY_ID;
const WORKFLOW = process.env.WORKFLOW_ID;
const DATASET = process.env.DATASET_ID;
// Each session keeps its own record page on the history it was started on, slugged
// `<brand>-orbit-<session>` (worker.ts recordFor).
const RECORD_PREFIX = `${process.env.BRAND || "olit"}-orbit-`;

let failed = 0;
const check = (name, ok, detail) => {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const api = async (path) => {
    const sep = path.includes("?") ? "&" : "?";
    const r = await fetch(`${GALAXY}/${path}${sep}key=${KEY}`);
    return r.ok ? r.json() : null;
};

// Typed blocks go up as hidden link-reference carriers holding the fence in base64
// (galaxy-markdown-adapter.ts); read them back as the fences the brain wrote.
const CARRIER = /^\[(?:loom|orbit)-[a-z]+:v1\]: #(?:loom|orbit) "([A-Za-z0-9+/=]+)"[ \t]*$/gm;
const decode = (content) =>
    content.replace(CARRIER, (_m, b64) => Buffer.from(b64, "base64").toString("utf8").replace(/\n$/, ""));
const blocksIn = (content) => {
    const kinds = {};
    for (const m of content.matchAll(/^```(?:loom|orbit)-([a-z]+)$/gm)) kinds[m[1]] = (kinds[m[1]] || 0) + 1;
    return kinds;
};
const historyRecords = async () =>
    ((await api(`api/pages?history_id=${HISTORY}`)) || []).filter(
        (p) => !p.deleted && (p.slug || "").startsWith(RECORD_PREFIX));
// The source the brain edits, not Galaxy's embed-expanded render.
const readPage = async (p) => {
    const page = (await api(`api/pages/${p.id}`)) || {};
    return decode(page.content_editor || page.content || "");
};

(async () => {
    for (const [k, v] of Object.entries({ KEY, HISTORY, WORKFLOW, DATASET })) {
        if (!v) { console.log(`FAIL  missing env ${k}`); process.exit(1); }
    }
    const invocationsBefore = (await api(`api/invocations?workflow_id=${WORKFLOW}`)) || [];
    // The record accumulates across sessions, so ids written by earlier runs are legitimate.
    // Baseline it now and only validate what this run adds.
    const recordsBefore = new Map();
    for (const p of await historyRecords()) recordsBefore.set(p.id, await readPage(p));

    const browser = await chromium.launch();
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const wait = async (fn, ms, arg) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (await page.evaluate(fn, arg)) return true;
            await page.waitForTimeout(1000);
        }
        return false;
    };
    const idle = () => wait(() => !document.querySelector("#send-btn").classList.contains("hidden"), 600000);
    // What the shell says when a run ends badly: a provider error is an error card (an
    // assistant message in the error colour), a quiet ending an info line.
    const errorCards = () =>
        page.evaluate(() =>
            [...document.querySelectorAll("#messages .message.assistant")]
                .filter((el) => el.style.color === "var(--error)")
                .map((el) => el.innerText.trim()));
    const QUIET = /ended the turn without a reply|ran out of steps/;
    const quietEndings = () =>
        page.evaluate((re) => (document.querySelector("#messages").innerText.match(new RegExp(re, "g")) || []).length,
                      QUIET.source);
    const turned = async (start) => {
        const before = (await errorCards()).length;
        const quietBefore = await quietEndings();
        await start();
        // Wait for the run to start before waiting for it to end, or a slow start reads as done.
        await wait(() => document.querySelector("#send-btn").classList.contains("hidden"), 15000);
        const done = await idle();
        const errors = (await errorCards()).slice(before);
        const problems = [...errors, ...((await quietEndings()) > quietBefore ? ["ended without a reply"] : [])];
        return { ok: done && problems.length === 0, detail: done ? problems.join(" | ") : "still running" };
    };
    const say = (text) =>
        turned(async () => {
            await page.fill("#input", text);
            await page.click("#send-btn");
        });

    await page.goto(`${APP}?dataset_id=${DATASET}`, { waitUntil: "domcontentloaded" });
    // A history that already has records and a browser that holds no conversation for it is
    // offered a choice first: a new notebook (the default; one that already records this
    // workflow's run reads to the model as work done) or adding to one (RECORD=add, which gives
    // the merge check below something to keep).
    const OFFERED = /no conversation for this history/;
    const READY = /Ready\.|Restored this history/;
    await wait(([o, r]) => new RegExp(o).test(document.body.innerText) || new RegExp(r).test(document.body.innerText),
               300000, [OFFERED.source, READY.source]);
    if (OFFERED.test(await page.evaluate(() => document.body.innerText))) {
        const choice = process.env.RECORD === "add" ? /add to/ : /new notebook/;
        await page.locator("#messages button.plan-btn", { hasText: choice }).first().click();
        console.log(`offered this history's records; chose ${choice}`);
    }
    check("booted", await wait((r) => new RegExp(r).test(document.body.innerText), 300000, READY.source));

    // A restored conversation replays its plan cards, and they are clickable. Start clean or
    // the driver approves a plan from a previous run.
    if (await page.locator("#reset-btn:not(.hidden)").count()) {
        await page.click("#reset-btn");
        await page.waitForTimeout(1000);
        check("started a clean conversation", !(await page.locator(".plan-draft-approve").count()));
    }

    // Stage 1-2: ask for a plan, expect a draft card rather than execution.
    const asked = await say(
        `Invoke the workflow with id ${WORKFLOW} on dataset ${DATASET} in this history. ` +
        `Draft a plan first and wait for my approval.`);
    check("first turn completed", asked.ok, asked.detail);

    const hasCard = await wait(() => !!document.querySelector(".plan-draft-approve"), 60000);
    check("plan draft card offered", hasCard);

    const invocationsMid = (await api(`api/invocations?workflow_id=${WORKFLOW}`)) || [];
    check("gate held before approval", invocationsMid.length === invocationsBefore.length,
          `${invocationsBefore.length} -> ${invocationsMid.length} invocations`);

    if (hasCard) {
        const approved = await turned(() => page.click(".plan-draft-approve"));
        check("plan approved, turn ran", approved.ok, approved.detail);
    }

    // Stage 3-4: parameters are reviewed in chat, then approved in words.
    const went = await say("The parameters look right. Go ahead and invoke it.");
    check("parameters approved, turn ran", went.ok, went.detail);

    // A model that wrote the run up as a proposal waits for the user to type /approve <id>, which
    // only a person can send; send it as the user would.
    const proposal = await page.evaluate(() =>
        [...document.querySelector("#messages").innerText.matchAll(/\/approve (prop-[a-z0-9]+)/g)].map((m) => m[1]).pop());
    const invokedYet = ((await api(`api/invocations?workflow_id=${WORKFLOW}`)) || []).length > invocationsBefore.length;
    if (proposal && !invokedYet) {
        // /approve shows the user what it is about to freeze and asks; accept it, as they would.
        let asked = "";
        const approved = await turned(async () => {
            await page.fill("#input", `/approve ${proposal}`);
            await page.click("#send-btn");
            if (await wait(() => !document.querySelector("#ext-overlay").classList.contains("hidden"), 30000)) {
                asked = await page.evaluate(() => document.querySelector("#ext-message").textContent.slice(0, 80));
                await page.click("#ext-accept");
            }
        });
        if (asked) console.log(`/approve asked: ${asked}`);
        check("proposal approved with /approve, turn ran", approved.ok, `${proposal} ${approved.detail}`.trim());
    }

    // The watcher advances the invocation between turns; give it room.
    const invoked = await (async () => {
        const end = Date.now() + 300000;
        while (Date.now() < end) {
            const now = (await api(`api/invocations?workflow_id=${WORKFLOW}`)) || [];
            if (now.length > invocationsBefore.length) return now[0];
            await page.waitForTimeout(5000);
        }
        return null;
    })();
    check("workflow was invoked", !!invoked, invoked ? `invocation ${invoked.id}` : "no new invocation");

    if (invoked) {
        const settled = await (async () => {
            const end = Date.now() + 420000;
            while (Date.now() < end) {
                const d = await api(`api/invocations/${invoked.id}`);
                // Galaxy moves a finished invocation on from scheduled to completed, often between polls.
                if (d && ["scheduled", "completed", "cancelled", "failed"].includes(d.state)) return d.state;
                await page.waitForTimeout(5000);
            }
            return null;
        })();
        check("invocation reached a terminal state", !!settled, settled || "still pending");
        // The shell's own settled line names the invocation; the plan's prose says "workflow
        // invocation" too, so a looser match passes on the plan alone.
        check("watcher reported it in chat",
              await wait((id) => new RegExp(`Workflow invocation ${id} (finished|was|has failed|is )`)
                  .test(document.querySelector("#messages").innerText), 240000, invoked.id));
    }

    // The agent may invoke into a history other than the bound one, so check both: the
    // bound history's record must carry the brain's typed block for the invocation, and
    // whichever record the agent wrote must describe the work.
    const pages = (await api("api/pages?limit=500")) || [];
    const read = readPage;

    // This session's record: the one this run made, else one it went on writing to.
    const records = await historyRecords();
    let bound = records.find((p) => !recordsBefore.has(p.id));
    if (!bound && invoked) {
        for (const p of records) if (!bound && (await read(p)).includes(invoked.id)) bound = p;
    }
    check("bound history has a record", !!bound,
          bound ? `${bound.slug} (${bound.id})` : `no new ${RECORD_PREFIX} page on ${HISTORY}`);
    const recordBefore = (bound && recordsBefore.get(bound.id)) || "";
    if (bound) {
        const content = await read(bound);
        const kinds = blocksIn(content);
        const block = invoked && content.match(new RegExp("```(?:loom|orbit)-invocation\\n[^`]*invocation_id: " + invoked.id));
        check("the record carries the invocation's typed block", !!block,
              Object.entries(kinds).map(([k, n]) => `${k} x${n}`).join(", ") || "no typed blocks");
        require("fs").writeFileSync(`${OUT}/live-record-bound.md`, content);
    }

    // Only records touched during this run count; a leftover page from an earlier run
    // otherwise satisfies the check and hides a failure.
    const olitPages = pages.filter((p) => (p.slug || "").startsWith(RECORD_PREFIX));
    let narrated = null;
    for (const p of olitPages) {
        const c = await read(p);
        const fresh = invoked && c.includes(invoked.id);
        if (fresh && /invocation|workflow/i.test(c)) narrated = { page: p, content: c };
    }
    check("some record describes the work", !!narrated,
          narrated ? `${narrated.page.slug} (${narrated.content.length} chars)` : "none did");
    if (narrated) require("fs").writeFileSync(`${OUT}/live-record.md`, narrated.content);

    check("the work stayed in the bound history",
          !!(narrated && bound && narrated.page.id === bound.id),
          narrated ? `wrote to ${narrated.page.slug}` : "n/a");

    // A record can name the work and still be wrong: the ids are the reproducibility
    // claim, and a plausible-looking wrong one points the reader at somebody else's work.
    if (narrated) {
        const known = new Set([HISTORY, WORKFLOW, DATASET, invoked && invoked.id, bound && bound.id]);
        for (const d of (await api(`api/histories/${HISTORY}/contents?v=dev&keys=id`)) || []) known.add(d.id);
        const inv = invoked && (await api(`api/invocations/${invoked.id}`));
        for (const step of (inv && inv.steps) || []) {
            known.add(step.id);
            known.add(step.job_id);
            known.add(step.workflow_step_id);
        }
        for (const group of ["inputs", "outputs", "output_collections"]) {
            for (const item of Object.values((inv && inv[group]) || {})) known.add(item.id);
        }
        // An invocation names the workflow version it ran, not the stored workflow it was asked for.
        if (inv) known.add(inv.workflow_id);
        known.delete(undefined);
        known.delete(null);
        // Galaxy ids are 16 lowercase hex chars; anything of that shape we cannot account
        // for was either invented or copied from an unrelated object.
        const cited = narrated.content.match(/\b[0-9a-f]{16}\b/g) || [];
        const unknown = [...new Set(cited.filter((id) => !known.has(id) && !recordBefore.includes(id)))];
        // update_page replaces the page, so a merge failure silently drops earlier
        // sessions. Every id the record carried before this run must survive it.
        const priorIds = [...new Set(recordBefore.match(/\b[0-9a-f]{16}\b/g) || [])]
            .filter((id) => id !== (bound && bound.id));
        const dropped = priorIds.filter((id) => !narrated.content.includes(id));
        check("earlier entries survived the write", dropped.length === 0,
              priorIds.length ? `${priorIds.length - dropped.length}/${priorIds.length} kept` : "nothing prior");

        check("every id in the record belongs to this run", unknown.length === 0,
              unknown.length ? `unaccounted: ${unknown.join(", ")}` : `${cited.length} id(s) checked`);
    }

    // What the model called and what each call answered, as the tool cards hold it.
    const tools = await page.evaluate(() =>
        [...document.querySelectorAll("#messages .tool-card")].map((card) => ({
            name: card.querySelector(".tool-card-header").innerText.trim(),
            status: card.querySelector(".tool-status").className.replace("tool-status", "").trim(),
            result: card.querySelector(".tool-card-body").innerText,
        })));
    require("fs").writeFileSync(`${OUT}/live-tools.json`, JSON.stringify(tools, null, 2));

    // The chat scrolls inside #messages, so a full-page shot only holds what is in view.
    // Grow the viewport by what is scrolled away, then shoot the whole page.
    const hidden = await page.evaluate(() => {
        const m = document.querySelector("#messages");
        return m ? m.scrollHeight - m.clientHeight : 0;
    });
    if (hidden > 0) {
        await page.setViewportSize({ width: 1280, height: Math.min(900 + hidden, 16000) });
        await page.waitForTimeout(500);
    }
    await page.screenshot({ path: `${OUT}/live-workflow.png`, fullPage: true });
    console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
    await browser.close();
    process.exit(failed ? 1 : 0);
})();
