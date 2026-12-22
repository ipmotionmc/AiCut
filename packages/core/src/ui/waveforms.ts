import type { MediaSource } from "../types.js";

/** Peak resolution. Fine enough that bars stay distinct at max zoom. */
const PEAKS_PER_SEC = 50;
/** Decoding at a low rate keeps memory flat; peaks don't need more. */
const DECODE_SAMPLE_RATE = 8000;
/** Skip the waveform for files too large to decode in one go. */
const MAX_DECODE_BYTES = 50 * 1024 * 1024;

const BAR_WIDTH = 2;
const BAR_STEP = 3;

interface WaveformState {
  url: string;
  abort: AbortController;
  /** 0–1 peak per bucket; null until decoded, or if decoding failed. */
  peaks: Float32Array | null;
}

/**
 * Decodes audio sources once and paints their waveform into timeline
 * clips. Reading the samples needs a CORS-readable URL (plain playback
 * does not), so a source that can't be fetched just keeps a flat line.
 */
export class Waveforms {
  private sources = new Map<string, WaveformState>();

  constructor(private onUpdate: () => void) {}

  syncSources(sources: MediaSource[]): void {
    const wanted = new Map(
      sources
        .filter((s) => s.kind === "audio" && s.url)
        .map((s) => [s.id, s.url]),
    );
    for (const [id, st] of this.sources) {
      if (wanted.get(id) === st.url) continue;
      st.abort.abort();
      this.sources.delete(id);
    }
    for (const [id, url] of wanted) {
      if (this.sources.has(id)) continue;
      const st: WaveformState = {
        url,
        abort: new AbortController(),
        peaks: null,
      };
      this.sources.set(id, st);
      void this.load(st);
    }
  }

  /** Paint the `[inMs, outMs)` window of a source into a w×h box at 0,0.
   *  `visibleFrom` / `visibleTo` bound the work to on-screen pixels. */
  paint(
    ctx: CanvasRenderingContext2D,
    sourceId: string,
    inMs: number,
    outMs: number,
    w: number,
    h: number,
    visibleFrom: number,
    visibleTo: number,
  ): void {
    const peaks = this.sources.get(sourceId)?.peaks ?? null;
    const mid = h / 2;
    if (!peaks || outMs <= inMs) {
      ctx.fillRect(0, mid - 0.5, w, 1);
      return;
    }
    const pxToBucket = (((outMs - inMs) / 1000) * PEAKS_PER_SEC) / w;
    const firstBucket = (inMs / 1000) * PEAKS_PER_SEC;
    const start = Math.max(0, Math.floor(visibleFrom / BAR_STEP) * BAR_STEP);
    for (let x = start; x < Math.min(w, visibleTo); x += BAR_STEP) {
      const from = Math.floor(firstBucket + x * pxToBucket);
      const to = Math.max(
        from + 1,
        Math.floor(firstBucket + (x + BAR_STEP) * pxToBucket),
      );
      const barH = Math.max(1, maxPeak(peaks, from, to) * h);
      ctx.fillRect(x, mid - barH / 2, BAR_WIDTH, barH);
    }
  }

  destroy(): void {
    for (const st of this.sources.values()) st.abort.abort();
    this.sources.clear();
  }

  private async load(st: WaveformState): Promise<void> {
    if (typeof OfflineAudioContext === "undefined") return;
    try {
      // `no-store`: the <audio> element loads the same URL without an
      // Origin, and a cached response from that has no CORS headers — a
      // plain fetch would reuse it and be blocked.
      const res = await fetch(st.url, {
        signal: st.abort.signal,
        cache: "no-store",
      });
      const size = Number(res.headers.get("content-length") ?? 0);
      if (!res.ok || size > MAX_DECODE_BYTES) {
        st.abort.abort();
        return;
      }
      const bytes = await res.arrayBuffer();
      const audio = await new OfflineAudioContext(
        1,
        1,
        DECODE_SAMPLE_RATE,
      ).decodeAudioData(bytes);
      if (st.abort.signal.aborted) return;
      const channels = Array.from({ length: audio.numberOfChannels }, (_, i) =>
        audio.getChannelData(i),
      );
      st.peaks = computePeaks(channels, audio.sampleRate);
      this.onUpdate();
    } catch {
      // No CORS, unsupported codec, aborted: keep the flat line.
    }
  }
}

/** Per-bucket absolute peak across channels, scaled so the loudest = 1. */
export function computePeaks(
  channels: Float32Array[],
  sampleRate: number,
): Float32Array {
  const perBucket = sampleRate / PEAKS_PER_SEC;
  const length = channels[0]?.length ?? 0;
  const peaks = new Float32Array(Math.ceil(length / perBucket));
  let loudest = 0;
  for (const data of channels) {
    for (let i = 0; i < data.length; i++) {
      const bucket = Math.floor(i / perBucket);
      const v = Math.abs(data[i]!);
      if (v > peaks[bucket]!) peaks[bucket] = v;
      if (v > loudest) loudest = v;
    }
  }
  if (loudest > 0) {
    for (let i = 0; i < peaks.length; i++) peaks[i] = peaks[i]! / loudest;
  }
  return peaks;
}

function maxPeak(peaks: Float32Array, from: number, to: number): number {
  let max = 0;
  for (let i = from; i < to && i < peaks.length; i++) {
    if (peaks[i]! > max) max = peaks[i]!;
  }
  return max;
}
