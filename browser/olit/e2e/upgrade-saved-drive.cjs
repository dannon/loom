// A session the Olit before Orbit's brain saved to Galaxy, opened again on this version: the save
// names that version's notebook, an olit-<uuid> prose page Orbit's brain doesn't read. The
// conversation opens as saved, but its record is Orbit's own, made on its first write; the old
// notebook is listed read-only and left as it was.
const playwright = require("playwright");
const storedProvider = require("./stored-provider.cjs");
const BROWSER = process.env.BROWSER || "chromium";
const STUB = "http://127.0.0.1:8099";
const HOST = `${STUB}/plugins/visualizations/olit`;
const OLD_SESSION = "0d4c0a3e-5f1b-4c2d-9e8f-112233445566";
const OLD = { id: "f2a9c1b07d3e4a21", slug: `olit-${OLD_SESSION}`, title: "Olit Notebook (RNA-seq)" };
const PROSE = "## Jobs\n\n- 0123456789abcdef\n  - Status: submitted, awaiting completion\n";

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const pagesNow = async () => (await (await fetch(`${STUB}/__pages`)).json()).pages;

(async () => {
    await fetch(`${STUB}/__script?name=record`);
    const params = new URLSearchParams({ ...OLD, history_id: "h1", content: PROSE });
    await fetch(`${STUB}/__page?${params}`);
    // The save as that version wrote it: the whole session document, naming its notebook.
    const document = {
        olit_session: 5,
        history_id: "h1",
        session: {
            id: OLD_SESSION,
            title: "RNA-seq from the previous version",
            createdAt: "2026-10-21T10:00:00.000Z",
            updatedAt: "2026-10-21T10:05:00.000Z",
            turn: 1,
            recordPageId: OLD.id,
            models: [],
            usage: { input: 0, output: 0, cost: null },
        },
        entries: [{ kind: "pi.user", model: [{ role: "user", content: "the old saved marker", timestamp: 1 }] }],
    };
    const created = await (
        await fetch(`${STUB}/api/visualizations`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "olit", title: document.session.title, config: document }),
        })
    ).json();
    const before = await pagesNow();

    const browser = await playwright[BROWSER].launch();
    const page = await (await browser.newContext()).newPage();
    await storedProvider(page, { provider: "openrouter", baseUrl: `${STUB}/v1`, apiKey: "sk-or-v1-stubkeystubkey", model: "stub-model" });
    await page.goto(`${HOST}?visualization_id=${created.id}&frame=1`, { waitUntil: "domcontentloaded" });
    const frame = page.frameLocator("#galaxy_visualization");
    const ready = await frame.locator("text=/Ready\\./").first().waitFor({ timeout: 120000 }).then(() => true, () => false);
    check("the old save opens", ready);
    const shown = await frame.locator("body").innerText();
    check("as the saved conversation", /Opened a saved conversation/.test(shown) && shown.includes("the old saved marker"));
    const links = await frame.locator(".earlier-records a").evaluateAll((as) => as.map((a) => [a.textContent, a.getAttribute("href")]));
    check("its notebook is listed read-only",
        links.length === 1 && links[0][0].includes(OLD.title) && links[0][1].endsWith(`/published/page?id=${OLD.id}`),
        JSON.stringify(links));

    await frame.locator("#input").fill("run cat on it");
    await frame.locator("#send-btn").click();
    const noted = await frame.locator("text=Noted in the record.").last().waitFor({ timeout: 60000 }).then(() => true, () => false);
    check("the turn writes its run into the record", noted);
    const after = await pagesNow();
    const made = after.filter((p) => /^olit-orbit-/.test(p.slug));
    check("the run went to a new olit-orbit- record for the saved session",
        made.length === 1 && made[0].slug === `olit-orbit-${OLD_SESSION}`, JSON.stringify(made.map((p) => p.slug)));
    const was = before.find((p) => p.id === OLD.id);
    const now = after.find((p) => p.id === OLD.id);
    check("the old notebook is untouched", now && now.content === was.content && now.update_time === was.update_time);

    await browser.close();
    console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
    process.exit(failed ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
