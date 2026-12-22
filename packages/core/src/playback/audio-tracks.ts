import type { Clip, Ms, Project } from "../types.js";

/**
 * While playing, tolerate this much drift between an audio element and
 * the engine clock before seeking it back. Every seek is audible, so
 * the bound is loose; sub-300ms offsets come from decode start-up and
 * settle on their own.
 */
const PLAYING_DRIFT_SEC = 0.3;
/** Tolerance right after an explicit seek / clip start. */
const EXACT_DRIFT_SEC = 0.05;

interface AudioSlot {
  el: HTMLAudioElement;
  url: string;
  /** Clip currently driving the element; null = idle. */
  clipId: string | null;
}

/**
 * Plays the project's `kind: "audio"` tracks alongside whatever the
 * engine does for video. Every audio track is audible at once (music +
 * voice-over + effects), on top of the video track's own sound.
 *
 * The engine owns the clock: it calls `sync()` with the playhead and
 * this class makes the elements follow. One element per (track, source)
 * pair — clips on one track never overlap, so they can share it, while
 * the same file on two tracks still gets independent playheads.
 */
export class AudioTrackPlayer {
  private project: Project;
  private slots = new Map<string, AudioSlot>();
  /** Metadata-only elements that report each source's duration. */
  private probes = new Map<string, HTMLAudioElement>();

  constructor(
    project: Project,
    private hooks: {
      onError: (err: Error) => void;
      onSourceMetadata: (sourceId: string, durationMs: Ms) => void;
    },
  ) {
    this.project = project;
    this.reconcile();
  }

  setProject(project: Project): void {
    this.project = project;
    this.reconcile();
  }

  /**
   * Bring every audio track in line with the playhead. `exact` tightens
   * the drift tolerance — pass it after a user seek.
   */
  sync(timeMs: Ms, playing: boolean, exact = false): void {
    const activeKeys = new Set<string>();
    if (playing) {
      for (const track of this.project.tracks) {
        if (track.kind !== "audio") continue;
        const clip = clipAt(track.clips, timeMs);
        if (!clip) continue;
        const key = slotKey(track.id, clip.sourceId);
        const slot = this.slots.get(key);
        if (!slot) continue;
        activeKeys.add(key);
        this.follow(slot, clip, timeMs, exact);
      }
    }
    for (const [key, slot] of this.slots) {
      if (!activeKeys.has(key)) idle(slot);
    }
  }

  destroy(): void {
    for (const slot of this.slots.values()) release(slot.el);
    for (const el of this.probes.values()) release(el);
    this.slots.clear();
    this.probes.clear();
  }

  // --- internals -------------------------------------------------------

  private follow(
    slot: AudioSlot,
    clip: Clip,
    timeMs: Ms,
    exact: boolean,
  ): void {
    const { el } = slot;
    const target = (clip.in + (timeMs - clip.start)) / 1000;
    const starting = slot.clipId === null;
    const drift = Math.abs(el.currentTime - target);
    const limit =
      starting || exact || slot.clipId !== clip.id
        ? EXACT_DRIFT_SEC
        : PLAYING_DRIFT_SEC;
    // Never re-seek an element that is still seeking or buffering: the
    // clock keeps running, so each correction would restart the load and
    // the element would never catch up.
    const settled = !el.seeking && el.readyState >= 3;
    if (drift > limit && (starting || exact || settled)) {
      el.currentTime = target;
    }
    slot.clipId = clip.id;
    // Only on activation — retrying a rejected play() each frame would
    // flood the host with errors.
    if (starting) {
      void el.play()?.catch((err: Error) => {
        // pause() before the element started; not a failure.
        if (err.name !== "AbortError") this.hooks.onError(err);
      });
    }
  }

  private reconcile(): void {
    const sources = new Map(
      this.project.sources
        .filter((s) => s.kind === "audio" && s.url)
        .map((s) => [s.id, s]),
    );

    const wanted = new Map<string, string>();
    for (const track of this.project.tracks) {
      if (track.kind !== "audio") continue;
      for (const clip of track.clips) {
        const src = sources.get(clip.sourceId);
        if (src) wanted.set(slotKey(track.id, clip.sourceId), src.url);
      }
    }
    for (const [key, slot] of this.slots) {
      if (wanted.get(key) === slot.url) continue;
      release(slot.el);
      this.slots.delete(key);
    }
    for (const [key, url] of wanted) {
      if (this.slots.has(key)) continue;
      const el = document.createElement("audio");
      el.preload = "auto";
      el.src = url;
      this.slots.set(key, { el, url, clipId: null });
    }

    for (const [id, el] of this.probes) {
      if (sources.has(id)) continue;
      release(el);
      this.probes.delete(id);
    }
    for (const [id, src] of sources) {
      if (this.probes.has(id)) continue;
      const el = document.createElement("audio");
      el.preload = "metadata";
      el.addEventListener("error", () =>
        this.hooks.onError(new Error(`Failed to load ${src.url}`)),
      );
      el.addEventListener("loadedmetadata", () => {
        const durMs = Math.round(el.duration * 1000);
        if (Number.isFinite(durMs) && durMs > 0) {
          this.hooks.onSourceMetadata(id, durMs);
        }
      });
      el.src = src.url;
      this.probes.set(id, el);
    }
  }
}

/** Is any audio track sounding at `timeMs`? Engines use this to keep
 *  playing through a video gap instead of skipping over the sound. */
export function hasAudioAt(project: Project, timeMs: Ms): boolean {
  return project.tracks.some(
    (t) => t.kind === "audio" && clipAt(t.clips, timeMs) !== null,
  );
}

function clipAt(clips: Clip[], timeMs: Ms): Clip | null {
  return (
    clips.find(
      (c) => timeMs >= c.start && timeMs < c.start + (c.out - c.in),
    ) ?? null
  );
}

function slotKey(trackId: string, sourceId: string): string {
  return `${trackId}\n${sourceId}`;
}

function idle(slot: AudioSlot): void {
  slot.clipId = null;
  if (!slot.el.paused) slot.el.pause();
}

function release(el: HTMLAudioElement): void {
  el.pause();
  el.removeAttribute("src");
  el.load();
}
