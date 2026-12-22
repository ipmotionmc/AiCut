---
"@iplex/aicut-core": minor
"@iplex/aicut-react": minor
---

Browser export. `exportProject(project, { signal, onProgress })` from the new `@iplex/aicut-core/export` (or `@iplex/aicut-react/export`) entry renders a project to an H.264/AAC MP4 with WebCodecs — no backend. Files are read with range requests and closed as soon as their clips end, so memory follows the clips on screen, not the number of sources. `canExportProject()` tells whether the browser can encode it.
