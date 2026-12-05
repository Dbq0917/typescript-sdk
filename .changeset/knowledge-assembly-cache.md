---
'@modelcontextprotocol/core-internal': minor
---

Add a shared knowledge-assembly cache on the opt-in `./ext/knowledge` and `./ext/knowledge/node` subpaths. It serves untouched documents from cache, patches changed documents through an incremental assembler, collapses concurrent reads into one in-flight assembly, detects another instance's write via a shared generation with compare-and-swap storage, persists records to disk across restarts with atomic writes, treats interrupted/corrupt files as rebuildable, and migrates legacy on-disk record formats on read.
