import { describe, expect, it } from "vitest";
import { computePeaks } from "./waveforms.js";

describe("computePeaks", () => {
  it("takes the loudest channel per bucket and normalizes", () => {
    // 100 Hz sample rate, 50 peaks/s → 2 samples per bucket.
    const left = new Float32Array([0.1, -0.5, 0, 0]);
    const right = new Float32Array([0, 0, 0.25, 0]);
    expect([...computePeaks([left, right], 100)]).toEqual([1, 0.5]);
  });

  it("keeps silence at zero", () => {
    expect([...computePeaks([new Float32Array(4)], 100)]).toEqual([0, 0]);
  });
});
