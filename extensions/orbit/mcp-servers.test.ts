import { describe, it, expect, vi } from "vitest";
import { orbitMcpServers, registerOrbitMcpServers } from "./mcp-servers";

describe("orbitMcpServers", () => {
  it("registers BRC Analytics as deferred when deferredTools is enabled (default on Node) and direct when disabled", () => {
    vi.stubEnv("GALAXY_URL", "https://usegalaxy.org");
    vi.stubEnv("GALAXY_API_KEY", "k");
    try {
      expect(orbitMcpServers()).toEqual({
        "brc-analytics": { url: "https://brc-analytics.org/api/v1/mcp/", exposure: "deferred" },
      });
      expect(orbitMcpServers({ deferredTools: false })).toEqual({
        "brc-analytics": { url: "https://brc-analytics.org/api/v1/mcp/", exposure: "direct" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("registerOrbitMcpServers", () => {
  it("hands every server to pi and forwards exposure overrides", () => {
    const registerMcpServer = vi.fn();
    vi.stubEnv("GALAXY_URL", "https://usegalaxy.org");
    vi.stubEnv("GALAXY_API_KEY", "k");
    try {
      registerOrbitMcpServers({ registerMcpServer } as never);
      registerOrbitMcpServers({ registerMcpServer } as never, { deferredTools: false });
      expect(registerMcpServer.mock.calls).toEqual([
        ["brc-analytics", { url: "https://brc-analytics.org/api/v1/mcp/", exposure: "deferred" }],
        ["brc-analytics", { url: "https://brc-analytics.org/api/v1/mcp/", exposure: "direct" }],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
