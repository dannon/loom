// @vitest-environment node
/**
 * The agent folder holds shell support only: the worker boots Orbit's brain (extensions/orbit) and
 * what sits beside it here is what a browser needs around that brain. Every module is listed below
 * with what shell support it is, so a new one has to say why it belongs here rather than in Orbit.
 */
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const AGENT = __dirname;
const BROWSER = resolve(AGENT, "..", "..", "..");
const ORBIT = resolve(BROWSER, "..", "extensions", "orbit");

const WHERE_BRAIN_GOES =
  "Brain behavior (prompt text, guards, Galaxy tool handling, notebook and record semantics) goes in " +
  "extensions/orbit/ or shared/, and the browser picks it up from there. If this really is shell " +
  "support, add it to the list in shell-allowlist.test.ts with a reason.";

/** Every module under browser/core/src/agent/, and what shell support it is. */
const SHELL_SUPPORT: Record<string, string> = {
  "artifacts.ts": "places the page's artifact tokens in a reply",
  "biocontainers.ts": "the browser's biocontainers lookup tool",
  "brand.ts": "a flavor's name and storage prefix",
  "client.ts": "the page's side of the worker protocol",
  "describe.ts": "where a flavor's pieces sit, for the Node entry",
  "documents.ts": "pi-durable documents for a conversation's Galaxy binding and inbox",
  "events.ts": "the runtime's events as the page protocol carries them",
  "fake-model.ts": "scripted model and Galaxy replies for tests",
  "galaxy-extras.ts": "the browser's own Galaxy tools for its in-memory files",
  "galaxy-status.ts": "the page's Galaxy reachability flag",
  "galaxy.ts": "the browser's same-origin Galaxy transport",
  "headless.ts": "the worker run under Node for evals and tests",
  "index.ts": "the package's agent entry",
  "markers.ts": "labels for watched work in the page",
  "model.ts": "model resolution on pi-ai for the worker",
  "node-session.ts": "Headless over JSON lines",
  "orbit/adapter.ts": "the browser's own tools registered as Orbit tools",
  "orbit/boot.ts": "installs Orbit's seams in the worker before the brain registers",
  "orbit/browser-env.ts": "the worker's environment: postMessage, OPFS, Pyodide",
  "orbit/env.ts": "the Node globals Orbit reads, set in the worker",
  "orbit/grants.ts": "the page's grant as Orbit's capability profile",
  "orbit/layers.ts": "browser-only tool_call handlers after Orbit's own",
  "orbit/ledger.ts": "Orbit's submission ledger stored in OPFS",
  "orbit/preflight-page.ts": "the preflight page's entry",
  "orbit/preflight.html": "the preflight page",
  "orbit/preflight.vite.ts": "builds the preflight page",
  "orbit/preflight.worker.ts": "checks Orbit's brain boots in a worker",
  "orbit/shims/better-sqlite3.ts": "Node module stand-in for the worker",
  "orbit/shims/buffer.ts": "Node module stand-in for the worker",
  "orbit/shims/child-process.ts": "Node module stand-in for the worker",
  "orbit/shims/chokidar.ts": "Node module stand-in for the worker",
  "orbit/shims/crypto.ts": "Node module stand-in for the worker",
  "orbit/shims/fs-promises.ts": "Node module stand-in for the worker",
  "orbit/shims/fs.ts": "Node module stand-in for the worker",
  "orbit/shims/os.ts": "Node module stand-in for the worker",
  "orbit/shims/path.ts": "Node module stand-in for the worker",
  "orbit/shims/pi-coding-agent.ts": "Node module stand-in for the worker",
  "orbit/shims/pi-tui.ts": "Node module stand-in for the worker",
  "orbit/shims/sandbox-runtime.ts": "Node module stand-in for the worker",
  "orbit/shims/tus-js-client.ts": "Node module stand-in for the worker",
  "orbit/shims/unavailable.ts": "the shims' shared throwing stand-in",
  "orbit/shims/url.ts": "Node module stand-in for the worker",
  "orbit/shims/zlib.ts": "Node module stand-in for the worker",
  "orbit/skills-node.ts": "reads Orbit's shipped skills under Node",
  "orbit/skills.ts": "reads Orbit's vendored skills tree in the worker",
  "orbit/watch.ts": "the durable task that drives Orbit's poller",
  "orbit/worker.ts": "the page protocol answered by Orbit's brain",
  "pi-host.ts": "pi's ExtensionAPI over pi-durable, the host Orbit runs on",
  "processes/dataset-grouping.ts": "the browser's own dataset grouping process",
  "processes/index.ts": "advertises the browser's processes as tools",
  "processes/lineage-mermaid.ts": "renders lineage as Mermaid for the page",
  "processes/lineage-report.ts": "the browser's own lineage process",
  "processes/organize-datasets.ts": "the browser's own dataset organizing process",
  "processes/process.ts": "the browser process type",
  "prompt-tools.ts": "finds prompt-named tools a request doesn't offer",
  "providers.ts": "the browser's model providers",
  "python-node.ts": "Pyodide under Node",
  "python-realm.js": "Pyodide's untrusted realm",
  "python.ts": "the trusted side of run_python",
  "quote.ts": "JSON quoting for tool results",
  "records.ts": "finds a session's record page by its slug",
  "runtime.ts": "the worker's runtime on pi-durable",
  "saved.ts": "a conversation saved as one document",
  "storage.ts": "pi-durable storage on SQLite's WebAssembly build",
  "tables.ts": "reads Galaxy tables for the browser's tools",
  "tool.ts": "the browser tool type",
  "tools.ts": "what a flavor adds to the agent",
  "worker.ts": "the worker's protocol and entry",
};

/**
 * Browser files named like a module in extensions/orbit that are not a copy of it. `index` is a
 * folder's entry everywhere, so it never counts.
 */
const NOT_A_BRAIN_COPY: Record<string, string> = {
  "core/src/config.ts": "the browser's own runtime config, not Orbit's config.ts",
  "core/src/agent/tool.ts": "the browser tool type, not teams/tool.ts",
  "core/src/agent/tools.ts": "a flavor's additions, not Orbit's tools.ts",
  "core/src/agent/orbit/skills.ts": "reads Orbit's skills tree; it doesn't replace skills.ts",
};

/** Test data in the agent folder; every other folder there is listed file by file. */
const AGENT_EXEMPT = ["__surface__", "fixtures"];
/** What the browser installs, builds or fetches, which no one writes by hand. */
const GENERATED = ["node_modules", "dist", "static", "skills", ...AGENT_EXEMPT];
const TEST = /\.test\.[cm]?[jt]s$/;

function files(dir: string, keep: (name: string) => boolean, skip: string[]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return skip.includes(name) ? [] : files(path, keep, skip);
    }
    return keep(name) ? [path] : [];
  });
}

const stem = (path: string) => path.replace(/^.*\//, "").replace(/\.[^.]+$/, "");

describe("browser/core/src/agent holds shell support only", () => {
  const present = files(
    AGENT,
    (name) => !TEST.test(name) && !name.endsWith(".golden.json") && !name.endsWith(".d.ts"),
    AGENT_EXEMPT,
  ).map((path) => relative(AGENT, path));

  it("lists every module with a reason", () => {
    const unlisted = present.filter((path) => !(path in SHELL_SUPPORT));
    expect(
      unlisted,
      `Not on the shell-support list: ${unlisted.join(", ")}. ${WHERE_BRAIN_GOES}`,
    ).toEqual([]);
  });

  it("lists nothing that is gone", () => {
    const gone = Object.keys(SHELL_SUPPORT).filter((path) => !present.includes(path));
    expect(
      gone,
      `Gone from browser/core/src/agent: ${gone.join(", ")}; drop it from the list.`,
    ).toEqual([]);
  });

  it("re-implements no brain module by name", () => {
    const brain = new Set(
      files(
        ORBIT,
        (name) => /\.(ts|js|mjs)$/.test(name) && !TEST.test(name) && !name.endsWith(".d.ts"),
        ["node_modules", "vendor"],
      ).map(stem),
    );
    brain.delete("index");
    const named = files(
      BROWSER,
      (name) => /\.(ts|js|mjs|cjs|vue)$/.test(name) && !TEST.test(name) && !name.endsWith(".d.ts"),
      GENERATED,
    )
      .map((path) => relative(BROWSER, path))
      .filter((path) => brain.has(stem(path)) && !(path in NOT_A_BRAIN_COPY));
    expect(
      named,
      `Named like a module in extensions/orbit: ${named.join(", ")}. ${WHERE_BRAIN_GOES.replace(
        "add it to the list in",
        "add it to NOT_A_BRAIN_COPY in",
      )}`,
    ).toEqual([]);
  });
});
