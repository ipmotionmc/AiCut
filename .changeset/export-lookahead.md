---
"@iplex/aicut-core": patch
---

Browser export is faster on remote files: the next three clips are opened before they are reached, and clips cut from the same file share it. Cancelling an export no longer waits for reads in flight.
