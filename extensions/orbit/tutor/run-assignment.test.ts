import { describe, expect, it } from "vitest";
import { assignRuns } from "./run-assignment";

function assign(scores: (number | null)[][]): (number | undefined)[] {
  const result = assignRuns(scores.length, scores[0].length, (s, r) => scores[s][r]);
  return scores.map((_, s) => result.get(s));
}

describe("assignRuns", () => {
  it("gives up a tied first choice when another step needs that run", () => {
    expect(
      assign([
        [2, 2],
        [0, 2],
      ]),
    ).toEqual([0, 1]);
  });

  it("pairs in order, from the newest runs, when nothing else tells them apart", () => {
    expect(
      assign([
        [0, 0, 0],
        [0, 0, 0],
      ]),
    ).toEqual([1, 2]);
  });

  it("leaves later steps without a run when there are too few", () => {
    expect(assign([[0], [0]])).toEqual([0, undefined]);
  });

  it("never uses a run the step cannot have produced", () => {
    expect(
      assign([
        [null, -4],
        [null, 6],
      ]),
    ).toEqual([undefined, 1]);
  });
});
