import { describe, expect, it } from "vitest";
import type { Clip, Project } from "../types.js";
import { createLimiter } from "./limiter.js";
import { audibleSegments, firstFrameOf, visibleClips } from "./plan.js";

const clip = (id: string, start: number, length: number): Clip => ({
  id, sourceId: id, in: 0, out: length, start,
});
const project = (...tracks: Array<["video" | "audio", Clip[]]>): Project => ({
  version: 1,
  sources: [],
  tracks: tracks.map(([kind, clips], i) => ({ id: `t${i}`, kind, clips })),
});

describe("audibleSegments", () => {
  const heard = (p: Project) =>
    audibleSegments(p).map((s) => [s.clip.id, s.from, s.to]);

  it("hears a lower video only where nothing covers it", () => {
    const p = project(
      ["video", [clip("top", 1000, 1000)]],
      ["video", [clip("low", 0, 3000)]],
    );
    expect(heard(p)).toEqual([
      ["low", 0, 1000],
      ["top", 1000, 2000],
      ["low", 2000, 3000],
    ]);
  });

  it("always hears audio tracks and never mutes under them", () => {
    const p = project(
      ["audio", [clip("music", 0, 3000)]],
      ["video", [clip("v", 0, 2000)]],
    );
    expect(heard(p)).toEqual([["music", 0, 3000], ["v", 0, 2000]]);
  });
});

it("visibleClips lists the bottom layer first", () => {
  const p = project(
    ["video", [clip("top", 0, 1000)]],
    ["video", [clip("low", 0, 2000)]],
    ["audio", [clip("a", 0, 2000)]],
  );
  expect(visibleClips(p, 500).map((c) => c.id)).toEqual(["low", "top"]);
  expect(visibleClips(p, 1000).map((c) => c.id)).toEqual(["low"]);
});

describe("createLimiter", () => {
  it("caps peaks and leaves quiet audio untouched", () => {
    const limit = createLimiter(48_000);
    const quiet = new Float32Array(100).fill(0.5);
    limit([quiet]);
    expect(quiet.every((v) => v === 0.5)).toBe(true);
    const loud = new Float32Array(100).fill(1.8);
    limit([loud]);
    expect(Math.max(...loud)).toBeLessThanOrEqual(0.9501);
  });
});

it("firstFrameOf agrees with visibleClips at every frame rate", () => {
  for (const fps of [23.976, 24, 25, 29.97, 30, 60]) {
    for (const start of [0, 1, 33, 34, 100, 1001, 2500, 7333, 41_000]) {
      const c = clip("c", start, 500);
      const p = project(["video", [c]]);
      const f = firstFrameOf(c, fps);
      expect(visibleClips(p, (f / fps) * 1000)).toEqual([c]);
      if (f > 0) expect(visibleClips(p, ((f - 1) / fps) * 1000)).toEqual([]);
    }
  }
});
