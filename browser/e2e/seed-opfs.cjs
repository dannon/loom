// Put databases in a brand's OPFS pool before the app boots, as an earlier build left them. The
// pool names its files opaquely, so they go in through SQLite's own pool, in a worker on the
// app's origin (the dev tier serves the package from /@fs/), which lets them go before it ends.
const path = require("node:path");

const SQLITE = path.resolve(__dirname, "../core/node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs");

/** Create `names` (e.g. "/olit-anon.sqlite3") in `pool`'s files at `app`; the pool's file names after. */
module.exports = async function seedOpfs(page, app, pool, names) {
    const module = new URL(`@fs${SQLITE}`, app).href;
    // The module itself as the page: same origin, and nothing of the app boots.
    await page.goto(module, { waitUntil: "domcontentloaded" });
    return page.evaluate(
        ({ module, pool, names }) =>
            new Promise((resolve, reject) => {
                const source = `
                    import init from ${JSON.stringify(module)};
                    self.onmessage = async ({ data }) => {
                        try {
                            const sqlite3 = await init();
                            const vfs = await sqlite3.installOpfsSAHPoolVfs({
                                directory: "/" + data.pool,
                                name: data.pool + "-opfs",
                            });
                            for (const name of data.names) {
                                const db = new vfs.OpfsSAHPoolDb(name);
                                db.exec("CREATE TABLE IF NOT EXISTS earlier (x)");
                                db.close();
                            }
                            const files = vfs.getFileNames();
                            await vfs.pauseVfs?.();
                            self.postMessage({ files });
                        } catch (error) {
                            self.postMessage({ error: String(error) });
                        }
                    };`;
                const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
                const worker = new Worker(url, { type: "module" });
                worker.onerror = (e) => reject(new Error(e.message || "the seeding worker failed"));
                worker.onmessage = ({ data }) => {
                    worker.terminate();
                    data.error ? reject(new Error(data.error)) : resolve(data.files);
                };
                worker.postMessage({ pool, names });
            }),
        { module, pool, names },
    );
};
