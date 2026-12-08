---
'@modelcontextprotocol/server': patch
'@modelcontextprotocol/core-internal': patch
---

Index registered resource templates by their literal URI prefix so `resources/read`, resource completion and template listing no longer slow down as more templates are registered. Reads walk a prefix trie and test only the matching buckets, `UriTemplate.match` compiles its regular expression once, and in-place template replacements re-index immediately while first-registration-wins ordering is preserved.
