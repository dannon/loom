/**
 * Pure, Node-free seam tracking whether the currently executing turn was triggered
 * by an automatic poller follow-up rather than real user input.
 *
 * Kept separate from `auto-resume.ts` (which reads config and env) so hot-path
 * browser-safe modules like `galaxy-op-policy.ts` can consult it without pulling
 * `config.ts` or `shared/orbit-env.js` into their transitive import graph.
 */

export const AUTO_FOLLOW_UP_PREFIX = "[Orbit automatic Galaxy follow-up]";

export const AUTO_CANCEL_REFUSAL_REASON =
  "Refused: automatic follow-up turns cannot cancel Galaxy workflow invocations -- " +
  "report the failure summary and wait for explicit user confirmation first.";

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
