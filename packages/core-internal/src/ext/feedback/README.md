# Durable feedback idempotency

This extension provides a small durability layer for customer-service feedback pipelines that call billable APIs. It is opt-in and stores its state in a local directory shared by the processes or instances that handle the same feedback stream.

```ts
import { DurableFeedbackProcessor } from '@modelcontextprotocol/core-internal/ext/feedback';

const feedback = new DurableFeedbackProcessor({
    directory: '/var/lib/customer-bot/feedback',
    concurrency: 4,
    leaseTtlMs: 30_000
});

const result = await feedback.run({
    key: `feedback:${feedbackId}`,
    params: { feedbackId, channel: 'web', message },
    handler: async (params, context) => {
        const order = await context.runStep('lookup-order', () => billingApi.lookupOrder(params.feedbackId));
        const refund = await context.runStep('charge-refund', () => billingApi.refund(order.id));
        const notification = await context.runStep('send-notification', () => notifyUser(params.feedbackId));
        return { order, refund, notification };
    }
});
```

Behavior guarantees:

- Retries and concurrent callers with the same key and parameters share one execution in the same process; a completed result is replayed from the archive after restart or from another instance using the same directory.
- The key is bound to a SHA-256 fingerprint of the normalized parameters. Reusing a key with different parameters throws `FeedbackParameterMismatchError` instead of returning the previous result.
- Each named `runStep` result is appended as a signed checkpoint. A resumed handler skips completed steps and reruns only the interrupted step.
- The JSONL archive is HMAC-signed and chained by event MAC. A changed character, missing line, reordered event, or invalid signature makes loading fail with `FeedbackArchiveIntegrityError`; the archive is not replayed.
- `concurrency` and `maxQueued` bound one process's local queue. Cross-process coordination uses a cooperative lock and renewable leases; completed records remain the durable dedupe authority.

The archive key is stored as `feedback-ledger.key` next to `feedback-ledger.jsonl` when no explicit `secret` is supplied. Share the directory (including that key file) across replacement instances, or pass the same `secret` to every instance.
