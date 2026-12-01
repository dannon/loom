// A user upgrading from the Olit before Orbit's brain: its conversations stay in the database it
// kept (olit-<user>), which this version neither opens nor shows, and its notebooks are pages
// under its own slugs (olit-<uuid>, notebook-<uuid>), which Orbit's brain doesn't read. The page
// says the conversations are kept and lists the old notebooks as read-only links into Galaxy;
// nothing is offered to continue and nothing is written to them.
const { chromium } = require("playwright");
const seedOpfs = require("../../e2e/seed-opfs.cjs");
const OUT = process.env.OUT || "/tmp";
const APP = process.env.APP_URL || "http://localhost:5173/";
const STUB = process.env.STUB_URL || "http://127.0.0.1:8099";
// The dev tier sends no Galaxy session cookie, so the stub's user is anonymous.
const OLD_STORE = "/olit-anon.sqlite3";
const OLD = [
    { id: "f2a9c1b07d3e4a21", slug: "olit-0d4c0a3e-5f1b-4c2d-9e8f-112233445566", title: "Olit Notebook (RNA-seq)" },
    { id: "a1b2c3d4e5f60718", slug: "notebook-7b1e2f30-aaaa-4bbb-8ccc-0123456789ab", title: "Notebook (variant calling)" },
];
const PROSE = "## Jobs\n\n- 0123456789abcdef\n  - Status: submitted, awaiting completion\n";

let failed = 0;
function check(name, ok, detail) {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

async function pagesNow() {
    return (await (await fetch(`${STUB}/__pages`)).json()).pages;
}

(async () => {
    const browser = await chromium.launch();
    const wait = async (page, fn, ms = 60000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (await page.evaluate(fn)) return true;
            await page.waitForTimeout(500);
        }
        return false;
    };
    const booted = (page) => wait(page, () => /Ready\.|Restored this history/.test(document.body.innerText));
    const text = (page) => page.evaluate(() => document.body.innerText);

    // The control: a browser and a history the previous version never touched.
    {
        const page = await (await browser.newContext()).newPage();
        await page.goto(APP, { waitUntil: "domcontentloaded" });
        check("a fresh browser boots", await booted(page));
        check("and hears nothing about a previous version", !/previous version/.test(await text(page)));
        await page.context().close();
    }

    // A turn that writes a run into the record, so there's a write that could land on an old page.
    await fetch(`${STUB}/__script?name=record`);
    for (const old of OLD) {
        const params = new URLSearchParams({ ...old, history_id: "h1", content: PROSE });
        await fetch(`${STUB}/__page?${params}`);
    }
    const before = await pagesNow();

    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } });
    const page = await context.newPage();
    const files = await seedOpfs(page, APP, "olit", [OLD_STORE]);
    check("the previous version's database is in the pool", files.includes(OLD_STORE), JSON.stringify(files));

    await page.goto(APP, { waitUntil: "domcontentloaded" });
    check("the upgraded page boots", await booted(page));
    const shown = await text(page);
    check("it says the earlier conversations are kept, not lost",
        /conversations from the previous version of Olit are still kept in this browser, not lost/.test(shown));
    check("it says their jobs aren't followed here", /won't follow them up/.test(shown));
    const links = await page.$$eval(".earlier-records a", (as) => as.map((a) => [a.textContent, a.getAttribute("href"), a.target]));
    check("it lists both old notebooks as read-only Galaxy links",
        links.length === 2 &&
            OLD.every((old) => links.some(([label, href, target]) =>
                label.includes(old.title) && href.endsWith(`/published/page?id=${old.id}`) && target === "_blank")),
        JSON.stringify(links));
    check("nothing offers to continue an old notebook", !/New conversation, add to/.test(shown));
    await page.screenshot({ path: `${OUT}/upgrade-notice.png`, fullPage: true });

    // A turn in the new version: it keeps its own record and leaves the old pages as they were.
    await page.fill("#input", "run cat on it");
    await page.click("#send-btn");
    check("the turn writes its run into the record",
        await wait(page, () => document.body.innerText.includes("Noted in the record.")));
    const after = await pagesNow();
    const made = after.filter((p) => /^olit-orbit-/.test(p.slug));
    check("the run went to a new olit-orbit- record", made.length === 1, JSON.stringify(made.map((p) => p.slug)));
    for (const old of OLD) {
        const was = before.find((p) => p.id === old.id);
        const now = after.find((p) => p.id === old.id);
        check(`${old.slug.split("-")[0]}- page untouched`,
            now && now.content === was.content && now.update_time === was.update_time);
    }

    // A reload resumes the kept conversation, which says it again: so the check after dismissing
    // tells a dismissed line from one that was never said.
    await page.reload({ waitUntil: "domcontentloaded" });
    check("the kept conversation resumes", await booted(page));
    check("and still says the earlier conversations are kept",
        /conversations from the previous version of Olit are still kept/.test(await text(page)));

    // Dismissed, the conversations line stays gone.
    await page.click("text=Don't show this again");
    await page.reload({ waitUntil: "domcontentloaded" });
    check("the page boots again", await booted(page));
    const again = await text(page);
    check("the dismissed line stays gone", !/conversations from the previous version/.test(again));
    // A kept conversation resumes without looking for records, so the list shows on a new launch.
    check("no list on a resumed conversation", !/Notebooks from the previous version/.test(again));
    await page.screenshot({ path: `${OUT}/upgrade-notice-dismissed.png`, fullPage: true });

    await browser.close();
    console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
    process.exit(failed ? 1 : 0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
