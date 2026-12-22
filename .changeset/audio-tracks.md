---
"@iplex/aicut-core": minor
"@iplex/aicut-react": minor
"@iplex/aicut-vue": minor
---

Audio tracks. `editor.addSource({ kind: "audio", … })` now places the file on an audio track; every audio track plays on top of the video's own sound in the HTML5 and canvas engines, shows a waveform on the timeline, and is mixed into the ts-backend export. Audio past the last video clip extends the project (black frames). The WebCodecs engine still has no sound.
