import { describe, expect, it } from "vitest";
import { offDiagonalCorrelations } from "./sampleCorrelation";

describe("offDiagonalCorrelations", () => {
  it("counts each pair once, without the diagonal", () => {
    const m = [
      [1, 0.5, 0.2],
      [0.5, 1, 0.9],
      [0.2, 0.9, 1],
    ];
    expect(offDiagonalCorrelations(m).sort()).toEqual([0.2, 0.5, 0.9]);
  });
  it("skips non-finite cells (masked samples)", () => {
    const m = [
      [1, NaN, 0.2],
      [NaN, 1, NaN],
      [0.2, NaN, 1],
    ];
    expect(offDiagonalCorrelations(m)).toEqual([0.2]);
  });
  it("is empty for no matrix", () => {
    expect(offDiagonalCorrelations(null)).toEqual([]);
  });
});
