---
'@modelcontextprotocol/server': patch
---

SSE keep-alive heartbeats now share a single process-wide timer instead of one interval per open stream, so thousands of concurrent subscription/SSE streams no longer pin thousands of timers. Per-stream intervals and the keep-alive frame bytes are unchanged.
