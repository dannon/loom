import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { galaxyGetInvocation } from "../extensions/orbit/galaxy-api";

// galaxy-ops makes its own requests. Every other Galaxy call in the brain goes
// through fetchSameOriginOnly so the API key can't follow a redirect to another
// host; these pin that the galaxy-ops path does too.
describe("galaxy-ops requests keep the redirect guard", () => {
  const seen: Array<{ url: string; key: string | null }> = [];

  beforeEach(() => {
    seen.length = 0;
    process.env.GALAXY_URL = "https://galaxy.example";
    process.env.GALAXY_API_KEY = "secret-key";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.GALAXY_URL;
    delete process.env.GALAXY_API_KEY;
  });

  // Behaves like Node's fetch: a 3xx is followed, custom headers and all,
  // unless the request asked for redirect: "manual".
  function answer(reply: (url: string) => Response) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const headers = new Headers(req ? req.headers : init?.headers);
      const mode = init?.redirect ?? req?.redirect ?? "follow";
      let url = String(req ? req.url : input);
      for (;;) {
        seen.push({ url, key: headers.get("x-api-key") });
        const res = reply(url);
        const location = res.headers.get("location");
        if (mode === "manual" || ![301, 302, 303, 307, 308].includes(res.status) || !location) {
          return res;
        }
        url = new URL(location, url).href;
      }
    });
  }

  const invocation = () =>
    new Response(JSON.stringify({ id: "a1b2c3d4e5f60718", state: "scheduled", steps: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("names undici's cause code when a direct call never connects", async () => {
    const undici = Object.assign(new Error("Connect Timeout Error"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("fetch failed", { cause: undici }),
    );
    const err = await galaxyGetInvocation("a1b2c3d4e5f60718").catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/fetch failed \(UND_ERR_CONNECT_TIMEOUT\)/);
    expect((err as Error).cause).toBe(undici);
  });

  it("refuses a redirect to another host without sending the key there", async () => {
    // The other host answers like a real server would, so an unguarded client
    // gets a plausible invocation back and the only evidence is where the key went.
    answer((url) =>
      url.startsWith("https://elsewhere.example")
        ? invocation()
        : new Response(null, {
            status: 302,
            headers: { location: "https://elsewhere.example/steal" },
          }),
    );

    await expect(galaxyGetInvocation("a1b2c3d4e5f60718")).rejects.toThrow(
      /elsewhere\.example|refused/,
    );
    expect(seen.map((s) => s.url)).toEqual([
      expect.stringMatching(/^https:\/\/galaxy\.example\/api\/invocations\/a1b2c3d4e5f60718/),
    ]);
    expect(seen.some((s) => s.url.startsWith("https://elsewhere.example"))).toBe(false);
  });

  it("follows a same-origin redirect and keeps the key on it", async () => {
    answer((url) =>
      url.includes("/moved/")
        ? invocation()
        : new Response(null, {
            status: 307,
            headers: { location: url.replace("/api/", "/moved/api/") },
          }),
    );

    const inv = await galaxyGetInvocation("a1b2c3d4e5f60718");
    expect(inv.id).toBe("a1b2c3d4e5f60718");
    // galaxy-ops 0.5.0 reads the invocation's jobs summary after it; both hop the same way.
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual([
      "/api/invocations/a1b2c3d4e5f60718",
      "/moved/api/invocations/a1b2c3d4e5f60718",
      "/api/invocations/a1b2c3d4e5f60718/jobs_summary",
      "/moved/api/invocations/a1b2c3d4e5f60718/jobs_summary",
    ]);
    expect(seen.every((s) => s.key === "secret-key")).toBe(true);
  });
});

// galaxy-ops' getInvocations doesn't pass the context's signal to its request
// (0.3.1, still so in 0.5.0), so the caller's signal has to ride in on the fetch itself.
describe("galaxy-ops requests honour the caller's abort signal", () => {
  beforeEach(() => {
    process.env.GALAXY_URL = "https://galaxy.example";
    process.env.GALAXY_API_KEY = "secret-key";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.GALAXY_URL;
    delete process.env.GALAXY_API_KEY;
  });

  function hangUntilAborted() {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) return reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
  }

  it("does not send a request on an already-aborted signal", async () => {
    hangUntilAborted();
    const controller = new AbortController();
    controller.abort(new Error("cancelled before"));
    await expect(galaxyGetInvocation("a1b2c3d4e5f60718", controller.signal)).rejects.toThrow(
      /cancelled before/,
    );
  });

  it("aborts a request in flight", async () => {
    hangUntilAborted();
    const controller = new AbortController();
    const pending = galaxyGetInvocation("a1b2c3d4e5f60718", controller.signal);
    setTimeout(() => controller.abort(new Error("cancelled during")), 10);
    await expect(pending).rejects.toThrow(/cancelled during/);
  });

  // galaxy-ops swallows any failure of the jobs_summary read that follows the invocation, abort
  // included, so a check cancelled there would otherwise come back as if it had finished.
  it("aborts during the jobs summary read that follows the invocation", async () => {
    const controller = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (!url.includes("/jobs_summary")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "a1b2c3d4e5f60718", state: "scheduled", steps: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      controller.abort(new Error("cancelled at the summary"));
      return Promise.reject(signal?.reason ?? new Error("aborted"));
    });
    await expect(galaxyGetInvocation("a1b2c3d4e5f60718", controller.signal)).rejects.toThrow(
      /cancelled at the summary/,
    );
  });
});
