import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Editor } from "./editor.js";

describe("Editor audio tracks", () => {
  let editor: Editor;
  const kinds = () => editor.getProject().tracks.map((t) => t.kind);
  const audioClip = () =>
    editor.getProject().tracks.find((t) => t.kind === "audio")!.clips[0]!;

  beforeEach(() => {
    editor = Editor.create({ container: document.createElement("div") });
    editor.addSource({ id: "v", url: "blob:v", kind: "video", duration: 5000 });
    editor.addSource({ id: "a", url: "blob:a", kind: "audio", duration: 3000 });
  });
  afterEach(() => editor.destroy());

  it("addSource puts audio at the start of its own track", () => {
    expect(kinds()).toEqual(["video", "audio"]);
    expect(audioClip()).toMatchObject({ sourceId: "a", start: 0, out: 3000 });
  });

  it("keeps new video tracks above the audio rows", () => {
    editor.addTrack("video");
    expect(kinds()).toEqual(["video", "video", "audio"]);
  });

  it("never moves a clip onto a track of the other kind", () => {
    const [video, audio] = editor.getProject().tracks;
    const id = audioClip().id;
    expect(editor.previewMoveTarget(id, 6000, video!.id)?.trackId).toBe(audio!.id);
    editor.moveClip(id, { start: 6000, trackId: video!.id });
    expect(editor.getProject().tracks[0]!.clips).toHaveLength(1);
    expect(audioClip().start).toBe(6000);
  });

  it("splits audio clips but refuses visual transforms on them", () => {
    const id = audioClip().id;
    editor.setSelection(id);
    expect(editor.addKeyframe(id, "scale")).toBeNull();
    expect(editor.setValueAtPlayhead(id, "scale", 2)).toBe(false);
    expect(editor.toggleKeyframeAtPlayhead()).toBe(false);
    expect(editor.split(1000)).toHaveLength(2);
    expect(editor.getProject().tracks[1]!.clips).toHaveLength(2);
  });

  it("reset keeps audio", () => {
    editor.moveClip(audioClip().id, { start: 9000 });
    editor.reset();
    expect(kinds()).toEqual(["video", "audio"]);
    expect(audioClip().start).toBe(0);
  });
});
