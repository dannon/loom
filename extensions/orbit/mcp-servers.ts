/**
 * The MCP servers Orbit brings with it, registered with pi's built-in MCP support.
 *
 * Registrations live only in this session, so the brain registers on every load.
 * Galaxy is not one of them: its tools run in-process (galaxy-tool-source.ts).
 */

import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import { capabilityProfile } from "../../shared/capability-profile.js";

export function orbitMcpServers(opts?: {
  deferredTools?: boolean;
}): Record<string, McpServerConfig> {
  const deferredTools = opts?.deferredTools ?? capabilityProfile().deferredTools === true;
  return {
    // Public, anonymous BRC genome/assembly/lineage lookups -- no credentials, so
    // always registered; deferred behind tool_search when the host supports it (#660).
    "brc-analytics": {
      url: "https://brc-analytics.org/api/v1/mcp/",
      exposure: deferredTools ? "deferred" : "direct",
    },
  };
}

export function registerOrbitMcpServers(
  pi: ExtensionAPI,
  opts?: { deferredTools?: boolean },
): void {
  for (const [name, config] of Object.entries(orbitMcpServers(opts))) {
    pi.registerMcpServer(name, config);
  }
}
