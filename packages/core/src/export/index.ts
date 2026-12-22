import {
  AudioBufferSource,
  BufferTarget,
  canEncodeAudio,
  canEncodeVideo,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
} from "mediabunny";
import { getEffectiveTransform } from "../keyframes/index.js";
import {
  clipEnd,
  normalizeProject,
  projectDuration,
  projectFps,
} from "../model.js";
import type { Clip, Project } from "../types.js";
import { createLimiter } from "./limiter.js";
import { FrameReader, MediaPool, SoundReader } from "./media.js";
import {
  audibleSegments,
  videoTracks,
  visibleClips,
  type AudioSegment,
} from "./plan.js";

const SAMPLE_RATE = 48_000;
/** Audio is mixed in chunks this long, interleaved with the frames. */
const CHUNK_SEC = 1;
/** Timestamps in files are rounded to their time base; looking this far
 *  ahead keeps a frame that starts "now" from being read as the last one. */
const FRAME_EPSILON_SEC = 0.001;

export interface ExportOptions {
  /** Output size. Defaults to `project.output`, then the first clip's own
   *  size, then 1920×1080. */
  width?: number;
  height?: number;
  fps?: number;
  signal?: AbortSignal;
  /** 0–1. */
  onProgress?: (progress: number) => void;
}

export interface ExportResult {
  /** The finished MP4 (H.264 + AAC). */
  blob: Blob;
  width: number;
  height: number;
  fps: number;
  durationMs: number;
}

/** Can this browser encode the export format at this size? */
export async function canExportProject(
  size: { width: number; height: number } = { width: 1920, height: 1080 },
): Promise<boolean> {
  if (
    typeof OffscreenCanvas === "undefined" ||
    typeof OfflineAudioContext === "undefined"
  ) {
    return false;
  }
  const [video, audio] = await Promise.all([
    canEncodeVideo("avc", { ...size, quality: new Quality("high") }),
    canEncodeAudio("aac", {
      numberOfChannels: 2,
      sampleRate: SAMPLE_RATE,
      quality: new Quality("high"),
    }),
  ]);
  return video && audio;
}

/**
 * Render a project to MP4 in the browser. Same picture and sound rules as
 * the canvas preview, but frame by frame instead of in real time.
 *
 * Source URLs must be readable with `fetch` (CORS) and should support
 * range requests, so only the parts of each file in use are downloaded.
 */
export async function exportProject(
  input: Project,
  opts: ExportOptions = {},
): Promise<ExportResult> {
  const project = normalizeProject(input);
  if (videoTracks(project).length === 0) {
    throw new Error("Project has no video clips to export");
  }
  const { signal } = opts;
  signal?.throwIfAborted();

  const durationMs = projectDuration(project);
  const fps = opts.fps ?? projectFps(project);
  const pool = new MediaPool(project.sources);
  let output: Output | null = null;
  const picture = new Picture(pool, project, fps);
  const sound = new Sound(pool, project);

  try {
    const { width, height } = await outputSize(project, pool, opts);
    if (!(await canExportProject({ width, height }))) {
      throw new Error(`This browser cannot encode ${width}×${height} H.264/AAC`);
    }

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2d context unavailable");
    ctx.imageSmoothingQuality = "high";

    const target = new BufferTarget();
    output = new Output({
      format: new Mp4OutputFormat({ fastStart: "in-memory" }),
      target,
    });
    const quality = new Quality("high");
    const videoOut = new CanvasSource(canvas, { codec: "avc", quality });
    output.addVideoTrack(videoOut, { frameRate: fps });
    const audioOut = sound.isSilent
      ? null
      : new AudioBufferSource({ codec: "aac", quality });
    if (audioOut) output.addAudioTrack(audioOut);
    await output.start();

    const durationSec = durationMs / 1000;
    const totalFrames = Math.max(1, Math.ceil(durationSec * fps - 1e-6));
    let mixedSec = 0;
    for (let i = 0; i < totalFrames; i++) {
      signal?.throwIfAborted();
      // Keep sound level with the picture so the muxer can interleave.
      while (audioOut && mixedSec < durationSec && mixedSec <= i / fps) {
        const to = Math.min(durationSec, mixedSec + CHUNK_SEC);
        await audioOut.add(await sound.mix(mixedSec, to));
        mixedSec = to;
      }
      await picture.paint(ctx, i);
      await videoOut.add(i / fps, 1 / fps);
      opts.onProgress?.((i + 1) / totalFrames);
    }
    await output.finalize();
    return {
      blob: new Blob([target.buffer!], { type: "video/mp4" }),
      width,
      height,
      fps,
      durationMs,
    };
  } catch (err) {
    if (output && output.state !== "finalized") await output.cancel();
    throw err;
  } finally {
    await Promise.allSettled([picture.close(), sound.close()]);
    pool.destroy();
  }
}

/** Composites the visible clips of each output frame. */
class Picture {
  private readers = new Map<string, { clip: Clip; reader: Promise<FrameReader> }>();

  constructor(
    private pool: MediaPool,
    private project: Project,
    private fps: number,
  ) {}

  async paint(
    ctx: OffscreenCanvasRenderingContext2D,
    frame: number,
  ): Promise<void> {
    const { width, height } = ctx.canvas;
    const timeMs = (frame / this.fps) * 1000;
    const clips = visibleClips(this.project, timeMs);
    await this.closeExcept(clips);
    const samples = await Promise.all(
      clips.map(async (clip) => (await this.reader(clip, frame)).next()),
    );

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);
    clips.forEach((clip, i) => {
      const sample = samples[i];
      if (!sample) return;
      const t = getEffectiveTransform(clip, timeMs - clip.start);
      const fit =
        Math.min(width / sample.displayWidth, height / sample.displayHeight) *
        t.scale;
      const w = sample.displayWidth * fit;
      const h = sample.displayHeight * fit;
      if (w > 0 && h > 0) {
        sample.draw(
          ctx,
          width / 2 + t.panX - w / 2,
          height / 2 + t.panY - h / 2,
          w,
          h,
        );
      }
      sample.close();
    });
  }

  close(): Promise<void> {
    return this.closeExcept([]);
  }

  private reader(clip: Clip, frame: number): Promise<FrameReader> {
    let entry = this.readers.get(clip.id);
    if (!entry) {
      const offsets: number[] = [];
      for (let f = frame; (f / this.fps) * 1000 < clipEnd(clip); f++) {
        const local = (clip.in - clip.start) / 1000 + f / this.fps;
        offsets.push(local + FRAME_EPSILON_SEC);
      }
      entry = {
        clip,
        reader: FrameReader.create(this.pool, clip.sourceId, offsets),
      };
      this.readers.set(clip.id, entry);
    }
    return entry.reader;
  }

  private async closeExcept(keep: Clip[]): Promise<void> {
    for (const [id, { clip, reader }] of this.readers) {
      if (keep.some((c) => c.id === id)) continue;
      this.readers.delete(id);
      try {
        await (await reader).close();
      } finally {
        this.pool.release(clip.sourceId);
      }
    }
  }
}

/** Mixes the audible segments chunk by chunk. */
class Sound {
  private segments: AudioSegment[];
  private readers = new Map<AudioSegment, Promise<SoundReader>>();
  private limit = createLimiter(SAMPLE_RATE);

  constructor(
    private pool: MediaPool,
    project: Project,
  ) {
    this.segments = audibleSegments(project);
  }

  get isSilent(): boolean {
    return this.segments.length === 0;
  }

  /** Mix `[from, to)` seconds of the timeline. */
  async mix(from: number, to: number): Promise<AudioBuffer> {
    const start = Math.round(from * SAMPLE_RATE);
    const length = Math.max(1, Math.round(to * SAMPLE_RATE) - start);
    const ctx = new OfflineAudioContext(2, length, SAMPLE_RATE);
    for (const segment of this.segments) {
      const a = Math.max(from, segment.from / 1000);
      const b = Math.min(to, segment.to / 1000);
      if (b <= a) continue;
      const toSource = (segment.clip.in - segment.clip.start) / 1000;
      const piece = await (await this.reader(segment)).read(a + toSource, b + toSource);
      if (piece) {
        const node = ctx.createBufferSource();
        node.buffer = piece.buffer;
        node.connect(ctx.destination);
        node.start(a - from, piece.offset, b - a);
      }
      if (segment.to / 1000 <= to) await this.finish(segment);
    }
    const mixed = await ctx.startRendering();
    this.limit([mixed.getChannelData(0), mixed.getChannelData(1)]);
    return mixed;
  }

  async close(): Promise<void> {
    for (const segment of [...this.readers.keys()]) await this.finish(segment);
  }

  private reader(segment: AudioSegment): Promise<SoundReader> {
    let reader = this.readers.get(segment);
    if (!reader) {
      const { clip, from, to } = segment;
      reader = SoundReader.create(
        this.pool,
        clip.sourceId,
        (clip.in + from - clip.start) / 1000,
        (clip.in + to - clip.start) / 1000,
      );
      this.readers.set(segment, reader);
    }
    return reader;
  }

  private async finish(segment: AudioSegment): Promise<void> {
    const reader = this.readers.get(segment);
    if (!reader) return;
    this.readers.delete(segment);
    try {
      await (await reader).close();
    } finally {
      this.pool.release(segment.clip.sourceId);
    }
  }
}

async function outputSize(
  project: Project,
  pool: MediaPool,
  opts: ExportOptions,
): Promise<{ width: number; height: number }> {
  let width = opts.width ?? project.output?.width;
  let height = opts.height ?? project.output?.height;
  if (!width || !height) {
    const anchor = videoTracks(project)[0]!.clips[0]!;
    const { video } = await pool.acquire(anchor.sourceId);
    width ||= (await video?.getDisplayWidth()) ?? 1920;
    height ||= (await video?.getDisplayHeight()) ?? 1080;
    pool.release(anchor.sourceId);
  }
  // H.264 needs even dimensions.
  return { width: width - (width % 2), height: height - (height % 2) };
}
