import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Project } from "@iplex/aicut-core";
import { renderProject } from "./render.js";

/**
 * Audio mixing against REAL ffmpeg. Every source is a pure tone, so
 * band-passing the export tells us which sources are audible when.
 */
const have = ["ffmpeg", "ffprobe"].every(
  (b) => spawnSync(b, ["-version"]).status === 0,
);

(have ? describe : describe.skip)("renderProject audio tracks", () => {
  let dir = "";
  const file = (n: string) => path.join(dir, n);

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "aicut-audio-it-"));
    await ffmpeg([
      "-f", "lavfi", "-i", "color=blue:size=320x180:rate=30:duration=2",
      "-f", "lavfi", "-i", "sine=frequency=400:duration=2",
      "-pix_fmt", "yuv420p", file("video.mp4"),
    ]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=1500:duration=4", file("music.mp3")]);
    await ffmpeg(["-f", "lavfi", "-i", "sine=frequency=5000:duration=1", file("voice.wav")]);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("mixes every audio track with the top video track at its position", async () => {
    const project: Project = {
      version: 1,
      sources: [
        { id: "v", url: file("video.mp4"), kind: "video" },
        { id: "m", url: file("music.mp3"), kind: "audio" },
        { id: "s", url: file("voice.wav"), kind: "audio" },
      ],
      tracks: [
        { id: "tv", kind: "video", clips: [{ id: "1", sourceId: "v", in: 0, out: 2000, start: 0 }] },
        { id: "ta", kind: "audio", clips: [{ id: "2", sourceId: "m", in: 0, out: 3000, start: 0 }] },
        { id: "tb", kind: "audio", clips: [{ id: "3", sourceId: "s", in: 0, out: 1000, start: 1000 }] },
      ],
    };
    const out = file("out.mp4");
    await renderProject(project, { outputPath: out, width: 320, height: 180 });

    // [400 Hz video, 1500 Hz music, 5000 Hz voice] in each second.
    expect(await audible(out, 0.2)).toEqual([true, true, false]);
    expect(await audible(out, 1.2)).toEqual([true, true, true]);
    expect(await audible(out, 2.2)).toEqual([false, true, false]);
  });

  async function audible(f: string, at: number): Promise<boolean[]> {
    return Promise.all(
      [400, 1500, 5000].map(async (hz) => {
        const band = `bandpass=f=${hz}:width_type=h:w=100`;
        const log = await ffmpeg([
          "-ss", String(at), "-t", "0.6", "-i", f, "-vn",
          "-af", `${band},${band},${band},volumedetect`, "-f", "null", "-",
        ]);
        return Number(/mean_volume: (-?[\d.]+) dB/.exec(log)![1]) > -40;
      }),
    );
  }
});

function ffmpeg(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (b: Buffer) => { err += b.toString(); });
    p.on("error", reject);
    p.on("close", (c) => (c === 0 ? resolve(err) : reject(new Error(err.slice(-800)))));
  });
}
