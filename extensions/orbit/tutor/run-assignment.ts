/**
 * Decides which of a learner's runs belongs to which lesson step when a tutorial
 * uses the same tool several times.
 */

/**
 * Pair steps with runs, each used at most once, preferring the highest total score.
 *
 * `runs` are oldest first and `steps` in tutorial order. When scores do not settle
 * it, the newest runs win (retries come later) and earlier steps get earlier runs.
 * `score` returns null when the run cannot belong to the step at all.
 */
export function assignRuns(
  stepCount: number,
  runCount: number,
  score: (step: number, run: number) => number | null,
): Map<number, number> {
  const scores = Array.from({ length: stepCount }, (_, s) =>
    Array.from({ length: runCount }, (_, r) => score(s, r)),
  );
  const pairs = scores.flatMap((row, step) =>
    row.flatMap((value, run) => (value === null ? [] : [{ step, run, value }])),
  );
  pairs.sort((a, b) => b.value - a.value || a.step - b.step || b.run - a.run);

  const runOf = new Map<number, number>();
  const taken = new Set<number>();
  for (const { step, run } of pairs) {
    if (runOf.has(step) || taken.has(run)) continue;
    runOf.set(step, run);
    taken.add(run);
  }

  // Taking the best pair first can leave a later step with a run that fits it badly.
  // Every change raises the total or removes a crossing at the same total, so this ends.
  for (let changed = true; changed;) {
    changed = false;
    const assigned = [...runOf.keys()].sort((a, b) => a - b);
    for (const [i, first] of assigned.entries()) {
      for (const second of assigned.slice(i + 1)) {
        const a = runOf.get(first)!;
        const b = runOf.get(second)!;
        const firstWithB = scores[first][b];
        const secondWithA = scores[second][a];
        if (firstWithB === null || secondWithA === null) continue;
        const gain = firstWithB + secondWithA - scores[first][a]! - scores[second][b]!;
        if (gain > 0 || (gain === 0 && a > b)) {
          runOf.set(first, b);
          runOf.set(second, a);
          changed = true;
        }
      }
      // A swap can leave a step on a run that fits it worse than one nobody has.
      const current = runOf.get(first)!;
      const used = new Set(runOf.values());
      let best = current;
      for (const [run, value] of scores[first].entries()) {
        if (value !== null && !used.has(run) && value > scores[first][best]!) best = run;
      }
      if (best !== current) {
        runOf.set(first, best);
        changed = true;
      }
    }
  }
  return runOf;
}
