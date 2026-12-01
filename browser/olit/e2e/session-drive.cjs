// A reload must not lose the conversation: Olit keeps it in the browser's files (OPFS).
const { chromium } = require("playwright");
const OUT = process.env.OUT || "/tmp";
const APP = process.env.APP_URL || "http://localhost:5173/";
const STUB = process.env.STUB_URL || "http://127.0.0.1:8099";
// Galaxy launches Olit on a dataset; the history is the one holding it.
const DATASET = "e2edataset0001";
const URL = `${APP}?dataset_id=${DATASET}`;

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

(async () => {
    const browser = await chromium.launch();
    // One context for both visits, so the browser's files survive the reload as for a user.
    const context = await browser.newContext({ viewport: { width: 1100, height: 700 } });
    const page = await context.newPage();

    const wait = async (fn, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (await page.evaluate(fn)) return true;
            await page.waitForTimeout(500);
        }
        return false;
    };
    const booted = () => wait(() => /Ready\.|Restored this history/.test(document.body.innerText), 60000);
    const idle = () => wait(() => !document.querySelector("#send-btn").classList.contains("hidden"), 60000);

    // The default scenario answers with a destructive call and opens the gate; this one just replies.
    await fetch(`${STUB}/__script?name=compact`);

    await page.goto(URL, { waitUntil: "domcontentloaded" });
    if (!(await booted())) {
        check("booted", false, "never became ready");
        await browser.close();
        process.exit(1);
    }

    const ASK = "list my histories please";
    await page.fill("#input", ASK);
    await page.click("#send-btn");
    check("turn completed", await idle(), "send button came back");

    const before = await page.evaluate(() => document.body.innerText);
    check("the turn is on screen", before.includes(ASK));

    // The reload is the whole point: a new document, a new worker, a new agent session.
    await page.reload({ waitUntil: "domcontentloaded" });
    check("resumed after reload", await booted());

    const after = await page.evaluate(() => document.body.innerText);
    check("the conversation came back", after.includes(ASK), "user message replayed");
    check("the resume is announced", /Restored this history/i.test(after));
    check("no traceback", !/Traceback|PythonError/.test(after));
    await page.screenshot({ path: `${OUT}/session-resumed.png` });

    // Reset clears both the panel and the store, so the next load starts clean.
    await page.click("#reset-btn");
    await page.waitForTimeout(500);
    const reset = await page.evaluate(() => document.body.innerText);
    check("reset clears the panel", !reset.includes(ASK));
    check("reset says the notebook is unchanged", /its notebook is unchanged/i.test(reset));

    await page.reload({ waitUntil: "domcontentloaded" });
    check("booted after reset", await booted());
    const fresh = await page.evaluate(() => document.body.innerText);
    check("reset survives a reload", !fresh.includes(ASK), "nothing restored");

    // A different history is a different conversation, as a different cwd is for pi.
    await page.goto(`${APP}?dataset_id=otherdataset`, { waitUntil: "domcontentloaded" });
    check("booted on another history", await booted());
    const other = await page.evaluate(() => document.body.innerText);
    check("histories are kept apart", !other.includes(ASK));

    // The conversation's first notebook write leaves page_id out, and that call makes its page.
    await fetch(`${STUB}/__script?name=notebook`);
    await page.goto(`${APP}?dataset_id=notebookdataset`, { waitUntil: "domcontentloaded" });
    check("booted for the notebook write", await booted());
    const pagesBefore = (await (await fetch(`${STUB}/__pages`)).json()).pages;
    check("no notebook page before the first write", !pagesBefore.some((p) => p.history_id === "h-notebookdataset"));
    await page.fill("#input", "write the plan in the notebook");
    await page.click("#send-btn");
    check("the notebook turn completed", await idle());
    const made = (await (await fetch(`${STUB}/__pages`)).json()).pages.filter((p) => p.history_id === "h-notebookdataset");
    check("the first write made one page on the history", made.length === 1, `${made.length} page(s)`);
    check("it is this conversation's record page", /^olit-orbit-/.test(made[0]?.slug || ""), made[0]?.slug);
    check("the write landed there", String(made[0]?.content_editor || "").includes("the stub's plan"));
    const said = await page.evaluate(() => document.body.innerText);
    check("the write was not refused", !/Refused/.test(said));

    console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
    await browser.close();
    process.exit(failed ? 1 : 0);
})();
