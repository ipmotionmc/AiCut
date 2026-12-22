import {
  ALL_FORMATS,
  AudioBufferSink,
  BlobSource,
  Input,
  UrlSource,
  VideoSampleSink,
  type InputAudioTrack,
  type InputVideoTrack,
  type VideoSample,
  type WrappedAudioBuffer,
} from "mediabunny";
import type { MediaSource } from "../types.js";

/** Per-file read cache. Bounds memory when many files are open. */
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

interface OpenFile {
  input: Input;
  video: InputVideoTrack | null;
  audio: InputAudioTrack | null;
}

/**
 * Opens source files on demand and closes each one as soon as nothing
 * uses it, so memory follows the number of clips playing at once rather
 * than the number of files in the project.
 */
export class MediaPool {
  private sources: Map<string, MediaSource>;
  private open = new Map<string, { file: Promise<OpenFile>; users: number }>();
  private closing = new AbortController();

  constructor(sources: MediaSource[]) {
    this.sources = new Map(sources.map((s) => [s.id, s]));
  }

  acquire(sourceId: string): Promise<OpenFile> {
    let entry = this.open.get(sourceId);
    if (!entry) {
      const src = this.sources.get(sourceId);
      if (!src) throw new Error(`Missing source ${sourceId}`);
      entry = { file: openFile(src, this.closing.signal), users: 0 };
      this.open.set(sourceId, entry);
    }
    entry.users += 1;
    return entry.file;
  }

  release(sourceId: string): void {
    const entry = this.open.get(sourceId);
    if (!entry || --entry.users > 0) return;
    this.open.delete(sourceId);
    void entry.file.then((f) => f.input.dispose(), () => {});
  }

  /** Close everything at once, failing reads that are still in flight. */
  destroy(): void {
    this.closing.abort();
    this.open.clear();
  }
}

async function openFile(
  src: MediaSource,
  closing: AbortSignal,
): Promise<OpenFile> {
  const label = src.name ?? src.id;
  const source = src.url.startsWith("blob:")
    ? new BlobSource(await (await fetch(src.url, { signal: closing })).blob())
    : new UrlSource(src.url, {
        maxCacheSize: MAX_CACHE_BYTES,
        // Picture and sound of this clip plus a later clip of the same file
        // each read at their own position.
        parallelism: 4,
        // The preview's <video> loads the same URL without an Origin; a
        // cached copy of that response has no CORS headers and would be
        // refused here.
        requestInit: { cache: "no-store" },
        getRetryDelay: (attempts) => (attempts < 3 ? 0.5 * 2 ** attempts : null),
      });
  closing.throwIfAborted();
  const input = new Input({ source, formats: ALL_FORMATS });
  closing.addEventListener("abort", () => input.dispose(), { once: true });
  try {
    const [video, audio] = await Promise.all([
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
    ]);
    const needed = src.kind === "video" ? video : audio;
    if (needed && !(await needed.canDecode())) {
      throw new Error("codec not supported by this browser");
    }
    const canHear = audio !== null && (await audio.canDecode());
    if (audio && !canHear) {
      throw new Error("audio codec not supported by this browser");
    }
    return { input, video, audio };
  } catch (err) {
    input.dispose();
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot read "${label}": ${reason}`, { cause: err });
  }
}

/**
 * Runs an async generator one step ahead, so that a reader opened early has
 * its first value waiting by the time it is needed.
 */
class Ahead<T> {
  private pending: Promise<IteratorResult<T, void>>;

  constructor(private source: AsyncGenerator<T, void, unknown>) {
    this.pending = this.pull();
  }

  async next(): Promise<IteratorResult<T, void>> {
    const result = await this.pending;
    if (!result.done) this.pending = this.pull();
    return result;
  }

  /** Stop, handing back the value nobody asked for. */
  async close(discard: (value: T) => void = () => {}): Promise<void> {
    const result = await this.pending.catch(() => null);
    if (result && !result.done) discard(result.value);
    await this.source.return();
  }

  private pull(): Promise<IteratorResult<T, void>> {
    const step = this.source.next();
    // A failure surfaces when the value is asked for, not before.
    step.catch(() => {});
    return step;
  }
}

/** Pulls one clip's frames in order, one per requested output frame. */
export class FrameReader {
  private constructor(private frames: Ahead<VideoSample | null> | null) {}

  /** `offsets`: ascending file timestamps in seconds — the same clock as
   *  `<video>.currentTime`, so clip in / out points mean the same thing. */
  static async create(
    pool: MediaPool,
    sourceId: string,
    offsets: number[],
  ): Promise<FrameReader> {
    const { video } = await pool.acquire(sourceId);
    return new FrameReader(
      video
        ? new Ahead(new VideoSampleSink(video).samplesAtTimestamps(offsets))
        : null,
    );
  }

  async next(): Promise<VideoSample | null> {
    const result = await this.frames?.next();
    return result?.value ?? null;
  }

  async close(): Promise<void> {
    await this.frames?.close((sample) => sample?.close());
  }
}

/** Extra audio kept around each window so resampling stays seamless. */
const PAD_SEC = 0.01;

/** Reads one clip's sound as consecutive windows of continuous samples. */
export class SoundReader {
  private pending: WrappedAudioBuffer[] = [];
  private done = false;

  private constructor(
    private buffers: Ahead<WrappedAudioBuffer> | null,
  ) {}

  static async create(
    pool: MediaPool,
    sourceId: string,
    from: number,
    to: number,
  ): Promise<SoundReader> {
    const { audio } = await pool.acquire(sourceId);
    const start = Math.max(0, from - PAD_SEC);
    return new SoundReader(
      audio
        ? new Ahead(new AudioBufferSink(audio).buffers(start, to + PAD_SEC))
        : null,
    );
  }

  /**
   * Samples covering `[from, to)` seconds of the file, plus padding.
   * `offset` is where `from` sits inside the returned buffer.
   */
  async read(
    from: number,
    to: number,
  ): Promise<{ buffer: AudioBuffer; offset: number } | null> {
    const a = Math.max(0, from - PAD_SEC);
    const b = to + PAD_SEC;
    while (!this.done && endOf(this.pending.at(-1)) < b) {
      const next = await this.buffers?.next();
      if (!next || next.done) this.done = true;
      else this.pending.push(next.value);
    }
    this.pending = this.pending.filter((p) => endOf(p) > a);
    const first = this.pending[0];
    if (!first) return null;

    const { sampleRate, numberOfChannels } = first.buffer;
    const buffer = new AudioBuffer({
      sampleRate,
      numberOfChannels,
      length: Math.ceil((b - a) * sampleRate),
    });
    for (const { buffer: part, timestamp } of this.pending) {
      const at = Math.round((timestamp - a) * sampleRate);
      const skip = Math.max(0, -at);
      if (skip >= part.length || at >= buffer.length) continue;
      for (let ch = 0; ch < numberOfChannels; ch++) {
        const data = part.getChannelData(Math.min(ch, part.numberOfChannels - 1));
        buffer.copyToChannel(data.subarray(skip), ch, Math.max(0, at));
      }
    }
    return { buffer, offset: from - a };
  }

  async close(): Promise<void> {
    await this.buffers?.close();
  }
}

function endOf(b: WrappedAudioBuffer | undefined): number {
  return b ? b.timestamp + b.duration : -Infinity;
}
