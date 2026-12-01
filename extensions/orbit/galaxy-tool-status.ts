import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { GalaxyToolFamily } from "../../shared/galaxy-tool-family.js";

/** Status-bar label for a Galaxy tool -- galaxy-ops' or Orbit's own -- else undefined. */
export function galaxyToolLabel(
  toolName: string | undefined,
  family: GalaxyToolFamily,
): string | undefined {
  const bare = family.toolName(toolName) ?? toolName?.match(/^galaxy_(.+)/)?.[1];
  return bare?.replace(/_/g, " ");
}

/** Show a running Galaxy tool in the status bar, and a check for a few seconds once it succeeds. */
export function registerGalaxyToolStatus(pi: ExtensionAPI, family: GalaxyToolFamily): void {
  const toolStartTimes = new Map<string, number>();

  pi.on("tool_execution_start", async (event, ctx) => {
    const label = galaxyToolLabel(event.toolName, family);
    if (label) {
      toolStartTimes.set(event.toolName, Date.now());
      ctx.ui.setStatus("galaxy-tool", `🔧 Running ${label}...`);
    }
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const label = galaxyToolLabel(event.toolName, family);
    if (!label) return;
    const startTime = toolStartTimes.get(event.toolName);
    toolStartTimes.delete(event.toolName);
    // An error includes the calls a Stop mid-batch never ran: pi still reports those as started
    // and ended ("Operation aborted"), and a check there would say they were done.
    if (!startTime || event.isError) {
      ctx.ui.setStatus("galaxy-tool", "");
      return;
    }
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    ctx.ui.setStatus("galaxy-tool", `✓ ${label} (${elapsed}s)`);
    setTimeout(() => {
      // pi throws on a ctx captured before a reload or session switch (/connect,
      // /new); uncaught, that takes the whole brain down three seconds later.
      try {
        ctx.ui.setStatus("galaxy-tool", "");
      } catch {
        // The session that showed the label is gone, and its status with it.
      }
    }, 3000);
  });
}
