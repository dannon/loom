import { ORBIT_WRITING_TOOLS } from "../../../../extensions/orbit/galaxy-grant";

/**
 * The tools a request's system prompt names (as `name` or `name(`) that the request doesn't
 * offer. `known` is every tool name the brain could offer, so a backticked argument or field
 * name isn't mistaken for one.
 */
export function unofferedTools(
  systemPrompt: string,
  offered: readonly string[],
  known: Iterable<string>,
): string[] {
  const tools = new Set([...known, ...ORBIT_WRITING_TOOLS]);
  const named = [...systemPrompt.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?=[`(])/g)].map(
    (m) => m[1],
  );
  return [...new Set(named)].filter((n) => tools.has(n) && !offered.includes(n)).sort();
}
