import { clipEnd } from "../model.js";
import type { Clip, Ms, Project, Track } from "../types.js";

/** A stretch of the timeline during which `clip` is heard. */
export interface AudioSegment {
  clip: Clip;
  from: Ms;
  to: Ms;
}

/**
 * Which clips are audible, and when — the same rule as the preview
 * engines: every audio track, plus the sound of whichever video clip is
 * topmost at that moment (lower video tracks are muted while covered).
 */
export function audibleSegments(project: Project): AudioSegment[] {
  const segments: AudioSegment[] = [];
  const above: Clip[] = [];
  for (const track of project.tracks) {
    if (track.kind === "audio") {
      for (const clip of track.clips) {
        segments.push({ clip, from: clip.start, to: clipEnd(clip) });
      }
      continue;
    }
    for (const clip of track.clips) {
      for (const [from, to] of uncovered(clip, above)) {
        segments.push({ clip, from, to });
      }
    }
    above.push(...track.clips);
  }
  return segments.filter((s) => s.to > s.from).sort((a, b) => a.from - b.from);
}

/** Video clips on screen at `timeMs`, bottom layer first. */
export function visibleClips(project: Project, timeMs: Ms): Clip[] {
  const clips: Clip[] = [];
  for (const track of videoTracks(project)) {
    const clip = track.clips.find(
      (c) => timeMs >= c.start && timeMs < clipEnd(c),
    );
    if (clip) clips.unshift(clip);
  }
  return clips;
}

/** Index of the first output frame on which `clip` is visible. */
export function firstFrameOf(clip: Clip, fps: number): number {
  let frame = Math.max(0, Math.floor((clip.start / 1000) * fps) - 1);
  // Same comparison as `visibleClips`, so the two can't disagree by one.
  while ((frame / fps) * 1000 < clip.start) frame++;
  return frame;
}

export function videoTracks(project: Project): Track[] {
  return project.tracks.filter((t) => t.kind === "video" && t.clips.length > 0);
}

/** Parts of `clip`'s timeline span that none of `covers` overlap. */
function uncovered(clip: Clip, covers: Clip[]): Array<[Ms, Ms]> {
  let spans: Array<[Ms, Ms]> = [[clip.start, clipEnd(clip)]];
  for (const cover of covers) {
    const end = clipEnd(cover);
    spans = spans.flatMap(([from, to]): Array<[Ms, Ms]> => {
      if (end <= from || cover.start >= to) return [[from, to]];
      const left: [Ms, Ms] = [from, cover.start];
      const right: [Ms, Ms] = [end, to];
      return [left, right].filter(([a, b]) => b > a);
    });
  }
  return spans;
}
