/**
 * Pure, Node-free seam tracking whether the currently executing turn was triggered
 * by an automatic poller follow-up rather than real user input.
 *
 * Kept separate from `auto-resume.ts` (which reads config and env) so hot-path
 * browser-safe modules like `galaxy-op-policy.ts` can consult it without pulling
 * `config.ts` or `shared/orbit-env.js` into their transitive import graph.
 */

export const AUTO_FOLLOW_UP_PREFIX = "[Orbit automatic Galaxy follow-up]";

let autoFollowUpTurnActive = false;

export function isAutoFollowUpTurnActive(): boolean {
  return autoFollowUpTurnActive;
}

export function markAutoFollowUpTurnStart(): void {
  autoFollowUpTurnActive = true;
}

export function clearAutoFollowUpTurn(): void {
  autoFollowUpTurnActive = false;
}
