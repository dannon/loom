// The gap neither other tier can see: what the agent hands the shell and the user, loaded
// against a real Galaxy. A shown visualization reaches the shell as its config, which the shell
// mounts from the plugin's entry point; a saved one also comes with the address Galaxy displays
// it at. The eval tier grades the saved object, the stub tier renders against a fake server,
// so a plugin or an address Galaxy refuses passes both. Opt-in; needs a real Galaxy and a
// real model, since the session runs a tool only in a turn.
//
//   npm run build:session && GALAXY_ROOT=... GALAXY_KEY=... DATASET_ID=... VISUALIZATION=molstar \
//     AI_PROVIDER=ollama AI_BASE_URL=.../v1 AI_API_KEY=... AI_MODEL=... \
//     node olit/e2e/live-visualization-drive.cjs
const { execFileSync } = require("child_process");
const path = require("path");
const { chromium } = require("playwright");

const GALAXY = process.env.GALAXY_ROOT || "http://127.0.0.1:8080";
const KEY = process.env.GALAXY_KEY;
const DATASET = process.env.DATASET_ID;
const VISUALIZATION = process.env.VISUALIZATION || "molstar";
const OUT = process.env.OUT;
// The model, as the session's config names it; the key goes over stdin, never argv.
const MODEL = {
    ai_provider: process.env.AI_PROVIDER || undefined,
    ai_base_url: process.env.AI_BASE_URL || undefined,
    ai_api_key: process.env.AI_API_KEY || undefined,
    ai_model: process.env.AI_MODEL || undefined,
    ai_context_window: Number(process.env.AI_CONTEXT_WINDOW) || undefined,
};

let failed = 0;
const check = (name, ok, detail) => {
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// Ask the agent for the addresses rather than rebuilding them, or the test would assert its
// own idea of the contract instead of the one that ships: its built session runs the tools,
// in a turn the model is asked to spend on exactly these two calls.
function artifactUrls() {
    const requests = [
        { op: "create", config: { galaxy_root: `${GALAXY}/`, galaxy_key: KEY, dataset_id: DATASET, ...MODEL } },
        {
            op: "turn",
            text:
                `Call show_visualization with dataset_id "${DATASET}" and visualization "${VISUALIZATION}". ` +
                `Then call save_visualization with the same dataset_id and visualization and the title ` +
                `"live drive". Make no other tool calls, and reply in one short sentence.`,
        },
        { op: "close" },
    ];
    const out = execFileSync("node", [path.join(__dirname, "..", "dist", "session.mjs")], {
        input: requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 600000,
    });
    if (OUT) require("fs").writeFileSync(`${OUT}/live-visualization-session.jsonl`, out);
    const lines = out.trim().split("\n").map((line) => JSON.parse(line));
    const refused = lines.find((l) => l.error);
    if (refused) throw new Error(`the session refused a request: ${refused.error}`);
    const turn = lines[1].result;
    // Each tool result is an entry whose message carries the text the model reads and, in its
    // details, the artifact the shell receives in place of the reference in that text.
    const results = (turn.entries || [])
        .map((e) => (e.model || [])[0])
        .filter((m) => m && m.role === "toolResult");
    const read = (name) => {
        const m = results.find((r) => r.toolName === name);
        if (!m) return null;
        const text = (m.content || []).map((c) => c.text || "").join("");
        let data;
        try {
            data = JSON.parse(text).data;
        } catch {
            data = { error: text.slice(0, 300) };
        }
        return { ...data, artifact: ((m.details || {}).artifacts || [])[0] };
    };
    console.log(`turn ${turn.status}; tools called: ${results.map((r) => r.toolName).join(", ") || "none"}`);
    return { shown: read("show_visualization"), saved: read("save_visualization") };
}

const manage = (id, action) =>
    fetch(`${GALAXY}/api/visualizations/${id}/${action}?key=${KEY}`, { method: "PUT" });

(async () => {
    if (!KEY || !DATASET) {
        console.log("set GALAXY_KEY and DATASET_ID (a dataset the visualization accepts)");
        process.exit(2);
    }
    const built = artifactUrls();
    check("the model called show_visualization", !!built.shown, built.shown ? "" : "it didn't");
    check("the model called save_visualization", !!built.saved, built.saved ? "" : "it didn't");
    built.shown = built.shown || {};
    built.saved = built.saved || {};
    const savedId = built.saved.visualization_id;
    // The browser is anonymous while the key owns the object, and this drive must not leave a
    // saved visualization behind on every run.
    if (savedId) {
        await manage(savedId, "enable_link_access");
    }
    check("showing saves nothing", built.shown.shown === true && !built.shown.visualization_id,
          built.shown.error || "");
    check("saving returns an id", built.saved.saved === true && !!built.saved.visualization_id,
          built.saved.error || "");

    // The shell mounts an artifact from its config: the plugin's entry point, as Galaxy's own
    // VisualizationFrame does (olit/src/artifacts/visualization.ts).
    for (const [label, result] of [["shown", built.shown], ["saved", built.saved]]) {
        const a = result.artifact || {};
        check(`${label}: the shell got the visualization's config`,
              a.kind === "visualization" && a.visualization === VISUALIZATION && a.dataset_id === DATASET,
              JSON.stringify(a));
    }
    const plugin = await (await fetch(`${GALAXY}/api/plugins/${encodeURIComponent(VISUALIZATION)}?key=${KEY}`)).json();
    const src = plugin && plugin.entry_point && plugin.entry_point.attr && plugin.entry_point.attr.src;
    const script = src && new URL(`${plugin.href}/${src}`, `${GALAXY}/`).href;
    const served = script ? (await fetch(script)).status : "no entry point";
    check("Galaxy serves the plugin module the shell mounts", served === 200, `${script || ""} ${served}`);

    // The saved one's address is a link the user follows into Galaxy, which shows it in its own
    // frame and chrome; the shell never embeds it.
    const b = await chromium.launch();
    for (const [label, url] of [["saved", built.saved.url]]) {
        if (!url) {
            check(`${label}: an address was given for it`, false);
            continue;
        }
        const p = await b.newPage({ viewport: { width: 1000, height: 700 } });
        await p.goto(`${GALAXY}/`, { waitUntil: "domcontentloaded" });
        await p.evaluate((t) => {
            document.body.innerHTML = `<iframe src="${t}" style="width:960px;height:660px;border:0"></iframe>`;
        }, url);
        await p.waitForTimeout(14000);
        const f = p.frames().find((x) => x.url().includes("/visualizations/display"));
        const state = f
            ? await f.evaluate(() => ({
                  frame: !!document.querySelector("#galaxy_visualization"),
                  alerts: [...document.querySelectorAll(".alert")]
                      .map((a) => a.innerText.trim().replace(/\s+/g, " "))
                      .filter((t) => t && !/anonymous user|history is empty/i.test(t)),
              }))
            : null;
        check(`${label}: Galaxy renders the address we give`, !!state && state.frame,
              state ? JSON.stringify(state.alerts) : "no frame");
        await p.close();
    }
    await b.close();
    if (savedId) {
        await manage(savedId, "disable_link_access");
        // Deletion is an update with the flag set; there is no DELETE on this resource.
        await fetch(`${GALAXY}/api/visualizations/${savedId}?key=${KEY}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deleted: true }),
        });
    }
    console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
    process.exit(failed ? 1 : 0);
})();
