/**
 * Pure, browser-safe tool exposure and compact-context policy for Orbit (#660).
 *
 * Keeps core inspect/upload/run/workflow/IWC/triage tools direct while deferring
 * long-tail Galaxy operations and low-frequency Orbit tools behind pi's built-in
 * `tool_search` when the host capability profile advertises `deferredTools: true`.
 * Zero Pi imports, zero Node builtins, zero Node-only globals.
 */

export type OrbitToolExposure = "direct" | "deferred" | "hidden";

/** Context windows at or below this threshold use compact prompt/clearing budgets (e.g. 32K models). */
export const COMPACT_CONTEXT_WINDOW_MAX = 48_000;

export function isCompactContextWindow(contextWindow: number | undefined): boolean {
  return (
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    contextWindow <= COMPACT_CONTEXT_WINDOW_MAX
  );
}

/**
 * Galaxy operations referenced directly by Orbit guards or core workflows that must
 * never be deferred (e.g. `iwc-plan-check.ts` checks `getActiveTools().includes("recommend_iwc_workflows")`).
 */
export const GUARD_REQUIRED_GALAXY_OPS: ReadonlySet<string> = new Set([
  "get_histories",
  "create_history",
  "get_history_details",
  "get_history_contents",
  "get_dataset_details",
  "get_collection_details",
  "upload_file_from_url",
  "download_dataset",
  "search_tools_by_name",
  "get_tool_details",
  "get_tool_input_template",
  "run_tool",
  "list_workflows",
  "get_workflow_details",
  "get_workflow_input_template",
  "invoke_workflow",
  "get_invocations",
  "list_jobs",
  "get_job_details",
  "get_job_logs",
  "recommend_iwc_workflows",
  "search_iwc_workflows",
  "get_iwc_workflow_details",
  "import_workflow_from_iwc",
  "cancel_workflow_invocation",
  "create_user_tool",
  "run_user_tool",
]);

/**
 * Long-tail Galaxy operations deferred on hosts supporting `tool_search`.
 * `get_page` and `update_page` stay direct when `notebookMode === "page"`.
 */
export const DEFERRED_GALAXY_OPS: ReadonlySet<string> = new Set([
  "list_pages",
  "get_page",
  "create_page",
  "update_page",
  "list_page_revisions",
  "get_page_revision",
  "revert_page_revision",
  "list_user_tools",
  "get_user_tool",
  "delete_user_tool",
  "recommend_biocontainer",
  "search_tools_by_keywords",
  "get_tool_panel",
  "get_tool_citations",
  "get_tool_run_examples",
  "get_iwc_workflows",
  "list_history_ids",
  "update_history",
  "get_server_info",
  "get_user",
]);

/** Low-frequency Orbit-owned tools deferred on hosts supporting `tool_search`. */
export const DEFERRED_ORBIT_TOOLS: ReadonlySet<string> = new Set([
  "dashboard_read",
  "dashboard_update",
  "notebook_list_galaxy_pages",
  "notebook_push_to_galaxy",
  "notebook_pull_from_galaxy",
  "notebook_resume_from_galaxy",
  "notebook_link_galaxy_page",
  "lessons_search",
  "ena_runs",
]);

export function galaxyOpExposure(
  opName: string,
  opts: { notebookMode?: "file" | "page"; deferredTools?: boolean } = {},
): OrbitToolExposure {
  if (opName === "upload_file") return "hidden";
  if (!opts.deferredTools) return "direct";
  if (GUARD_REQUIRED_GALAXY_OPS.has(opName)) return "direct";
  if (opts.notebookMode === "page" && (opName === "get_page" || opName === "update_page")) {
    return "direct";
  }
  if (DEFERRED_GALAXY_OPS.has(opName)) return "deferred";
  return "direct";
}

export function orbitToolExposure(toolName: string, deferredTools: boolean): "direct" | "deferred" {
  if (!deferredTools) return "direct";
  return DEFERRED_ORBIT_TOOLS.has(toolName) ? "deferred" : "direct";
}

/**
 * Compute the next active-tool list on session start for hosts with `deferredTools: true`.
 *
 * - If pi's built-in `tool_search` is registered, merge-activate it without clobbering
 *   existing active tools.
 * - If `tool_search` is absent (e.g. an SDK host that did not load it), fall back to
 *   activating all registered `deferred` tools so nothing becomes unreachable.
 */
export function reconcileDeferredActiveTools(input: {
  activeTools: readonly string[];
  allTools: ReadonlyArray<{ name: string; exposure?: string }>;
}): string[] {
  const hasToolSearch = input.allTools.some((t) => t.name === "tool_search");
  if (hasToolSearch) {
    return [...new Set([...input.activeTools, "tool_search"])];
  }
  const deferredNames = input.allTools.filter((t) => t.exposure === "deferred").map((t) => t.name);
  return [...new Set([...input.activeTools, ...deferredNames])];
}

export interface ActiveToolHost {
  getActiveTools?: () => string[];
  setActiveTools?: (names: string[]) => void;
}

/** Merge `toolName` into `pi` active tools without disturbing unrelated or deferred tools. */
export function activateTool(host: ActiveToolHost, toolName: string): boolean {
  if (typeof host.getActiveTools !== "function" || typeof host.setActiveTools !== "function") {
    return false;
  }
  const active = host.getActiveTools();
  if (active.includes(toolName)) return false;
  host.setActiveTools([...active, toolName]);
  return true;
}

/** Remove `toolName` from `pi` active tools only when present and the host exposes tool activation. */
export function deactivateTool(host: ActiveToolHost, toolName: string): boolean {
  if (typeof host.getActiveTools !== "function" || typeof host.setActiveTools !== "function") {
    return false;
  }
  const active = host.getActiveTools();
  if (!active.includes(toolName)) return false;
  host.setActiveTools(active.filter((name) => name !== toolName));
  return true;
}
