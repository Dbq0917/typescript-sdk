---
'@modelcontextprotocol/client': patch
'@modelcontextprotocol/server': patch
---

Cache compiled JSON Schema validators by canonical schema content. Repeated structured results and elicitation responses reuse the first compilation, object-key order does not split the cache, and in-place content changes still compile a fresh validator. The cache is bounded to 500 entries and 32 MiB per provider.
