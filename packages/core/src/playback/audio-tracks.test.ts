import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip, Project } from "../types.js";
import { AudioTrackPlayer, hasAudioAt } from "./audio-tracks.js";
import { CanvasCompositorEngine, HtmlVideoEngine } from "./index.js";

const clip = (id: string, sourceId: string, start: number, over: Partial<Clip> = {}): Clip => ({
  id, sourceId, in: 0, out: 2000, start, ...over,
});

function project(): Project {
  return {
    version: 1,
    sources: [
      { id: "v", url: "blob:v", kind: "video" },
      { id: "music", url: "blob:music", kind: "audio" },
      { id: "voice", url: "blob:voice", kind: "audio" },
    ],
    tracks: [
      { id: "tv", kind: "video", clips: [clip("cv", "v", 0)] },
      { id: "ta", kind: "audio", clips: [clip("cm", "music", 1000, { in: 500, out: 4500 })] },
      { id: "tb", kind: "audio", clips: [clip("cs", "voice", 1000)] },
    ],
  };
}

describe("AudioTrackPlayer", () => {
  let created: HTMLAudioElement[];
  let play: ReturnType<typeof vi.fn<() => Promise<void>>>;
  const onError = vi.fn();
  const onSourceMetadata = vi.fn();
  const byUrl = (url: string) =>
    created.filter((el) => el.src === url && el.preload === "auto");

  beforeEach(() => {
    created = [];
    onError.mockClear();
    onSourceMetadata.mockClear();
    const real = document.createElement.bind(document);
    play = vi.fn(() => Promise.resolve());
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      const el = real(tag);
      if (tag === "audio") {
        const state = { __paused: true };
        let time = 0;
        Object.defineProperties(el, {
          paused: { get: () => state.__paused },
          currentTime: { get: () => time, set: (t: number) => { time = t; } },
          readyState: { value: 4, writable: true },
          seeking: { value: false, writable: true },
          duration: { value: 4.5 },
        });
        Object.assign(el, {
          play: () => { state.__paused = false; return play(); },
          pause: () => { state.__paused = true; },
          load: () => {},
        });
        created.push(el as HTMLAudioElement);
      }
      return el;
    }) as typeof document.createElement);
  });
  afterEach(() => vi.restoreAllMocks());

  const make = (p = project()) => new AudioTrackPlayer(p, { onError, onSourceMetadata });

  it("plays every audio track under the playhead at the right source offset", () => {
    const player = make();
    player.sync(1500, true);
    expect(byUrl("blob:music")[0]!.currentTime).toBeCloseTo(1);
    expect(byUrl("blob:voice")[0]!.currentTime).toBeCloseTo(0.5);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("starts each element once, not on every tick", () => {
    const player = make();
    player.sync(1500, true);
    player.sync(1516, true);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("pauses clips the playhead has left, and everything on pause", () => {
    const player = make();
    player.sync(1500, true);
    player.sync(3500, true);
    expect(byUrl("blob:voice")[0]!.paused).toBe(true);
    expect(byUrl("blob:music")[0]!.paused).toBe(false);
    player.sync(3500, false);
    expect(byUrl("blob:music")[0]!.paused).toBe(true);
  });

  it("corrects large drift but leaves small drift and buffering alone", () => {
    const player = make();
    player.sync(1500, true);
    const el = byUrl("blob:voice")[0]! as HTMLAudioElement & { readyState: number };
    player.sync(1600, true); // 100ms behind
    expect(el.currentTime).toBeCloseTo(0.5);
    Object.assign(el, { readyState: 2 });
    player.sync(2200, true);
    expect(el.currentTime).toBeCloseTo(0.5);
    Object.assign(el, { readyState: 4 });
    player.sync(2200, true);
    expect(el.currentTime).toBeCloseTo(1.2);
  });

  it("follows an explicit seek exactly", () => {
    const player = make();
    player.sync(1500, true);
    player.sync(1700, true, true);
    expect(byUrl("blob:voice")[0]!.currentTime).toBeCloseTo(0.7);
  });

  it("reports source duration and load failures", () => {
    make();
    const probe = created.find((el) => el.preload === "metadata" && el.src === "blob:music")!;
    probe.dispatchEvent(new Event("loadedmetadata"));
    expect(onSourceMetadata).toHaveBeenCalledWith("music", 4500);
    probe.dispatchEvent(new Event("error"));
    expect(onError).toHaveBeenCalledOnce();
  });

  it("releases elements when a clip goes away", () => {
    const player = make();
    player.sync(1500, true);
    const el = byUrl("blob:voice")[0]!;
    const p = project();
    p.tracks[2]!.clips = [];
    player.setProject(p);
    expect(el.paused).toBe(true);
    expect(el.hasAttribute("src")).toBe(false);
  });

  it.each([
    ["canvas", CanvasCompositorEngine],
    ["html", HtmlVideoEngine],
  ])("%s engine: audio extends the project and plays with it", (_n, Engine) => {
    const host = document.createElement("div");
    const engine = new Engine({ host, project: project() });
    engine.seek(4000); // past the 2s video, inside the music
    expect(engine.getTime()).toBe(4000);
    engine.play();
    expect(engine.getTime()).toBe(4000); // no skip over the video gap
    expect(byUrl("blob:music")[0]!.paused).toBe(false);
    engine.pause();
    expect(byUrl("blob:music")[0]!.paused).toBe(true);
    engine.destroy();
  });
});

describe("hasAudioAt", () => {
  it("only looks at audio tracks", () => {
    expect(hasAudioAt(project(), 500)).toBe(false);
    expect(hasAudioAt(project(), 1500)).toBe(true);
  });
});
