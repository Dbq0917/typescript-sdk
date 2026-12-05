---
'@modelcontextprotocol/core-internal': minor
---

Add an opt-in durable feedback reliability extension under `@modelcontextprotocol/core-internal/ext/feedback`. `DurableFeedbackProcessor` binds each idempotency key to a SHA-256 fingerprint of its parameters, replays signed completed results from a shared HMAC-chained JSONL archive, coalesces concurrent same-key runs, bounds in-process queueing, and persists named step checkpoints so a restarted or replacement instance can resume without repeating completed charged steps. Tampered or broken archive records are rejected instead of being replayed.
