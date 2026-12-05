import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FeedbackLedger } from '../../../src/ext/feedback/archive';
import { fingerprintParameters } from '../../../src/ext/feedback/fingerprint';
import {
    DurableFeedbackProcessor,
    FeedbackArchiveIntegrityError,
    FeedbackConcurrencyQueue,
    FeedbackParameterMismatchError
} from '../../../src/ext/feedback/index';

interface FeedbackParams {
    readonly feedbackId: string;
    readonly channel: string;
    readonly amount?: number;
}

function createTempDirectory(): string {
    return mkdtempSync(path.join(tmpdir(), 'feedback-idempotency-'));
}

function archiveFile(directory: string): string {
    return path.join(directory, 'feedback-ledger.jsonl');
}

describe('DurableFeedbackProcessor', () => {
    let directory: string;
    const processors: DurableFeedbackProcessor[] = [];

    beforeEach(() => {
        directory = createTempDirectory();
    });

    afterEach(async () => {
        await Promise.all(processors.splice(0).map(processor => processor.close().catch(() => {})));
        rmSync(directory, { recursive: true, force: true });
    });

    function createProcessor(options: Partial<ConstructorParameters<typeof DurableFeedbackProcessor>[0]> = {}): DurableFeedbackProcessor {
        const processor = new DurableFeedbackProcessor({
            directory,
            leaseTtlMs: 5000,
            peerPollIntervalMs: 5,
            ...options
        });
        processors.push(processor);
        return processor;
    }

    it('charges once for retries and replays the result after a new instance', async () => {
        const params: FeedbackParams = { feedbackId: 'fb-1', channel: 'web', amount: 12 };
        const paidCalls = vi.fn(async (_feedbackId: string) => ({ charged: true }));
        const handler = vi.fn(async (request: FeedbackParams) => {
            await paidCalls(request.feedbackId);
            return { feedbackId: request.feedbackId, answer: 'refund accepted', charges: 1 };
        });

        const first = createProcessor();
        const firstResult = await first.run({ key: 'feedback:fb-1', params, handler });
        const retryResult = await first.run({ key: 'feedback:fb-1', params, handler });

        expect(firstResult).toEqual({ feedbackId: 'fb-1', answer: 'refund accepted', charges: 1 });
        expect(retryResult).toEqual(firstResult);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(paidCalls).toHaveBeenCalledTimes(1);

        await first.close();
        const restarted = createProcessor();
        const restartResult = await restarted.run({ key: 'feedback:fb-1', params, handler });

        expect(restartResult).toEqual(firstResult);
        expect(handler).toHaveBeenCalledTimes(1);
        expect(paidCalls).toHaveBeenCalledTimes(1);

        const snapshot = await restarted.snapshot();
        expect(snapshot.succeededCount).toBe(1);
        expect(snapshot.eventCount).toBe(2);
    });

    it('shares one execution for concurrent retries in the same process', async () => {
        const params: FeedbackParams = { feedbackId: 'fb-concurrent', channel: 'mobile' };
        let resolveExecution: (value: { answer: string }) => void = () => {};
        const handlerCalls = vi.fn(
            () =>
                new Promise<{ answer: string }>(resolve => {
                    resolveExecution = resolve;
                })
        );
        const handler = vi.fn(async () => handlerCalls());
        const processor = createProcessor({ concurrency: 4 });

        const first = processor.run({ key: 'feedback:fb-concurrent', params, handler });
        const second = processor.run({ key: 'feedback:fb-concurrent', params, handler });

        await vi.waitFor(() => expect(handlerCalls).toHaveBeenCalledTimes(1));
        resolveExecution({ answer: 'one charge' });

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(firstResult).toEqual({ answer: 'one charge' });
        expect(secondResult).toEqual({ answer: 'one charge' });
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('coalesces the same key across two processor instances through the shared archive', async () => {
        const params: FeedbackParams = { feedbackId: 'fb-cross-instance', channel: 'batch' };
        let resolveExecution: (value: { answer: string }) => void = () => {};
        const executionCalls = vi.fn(
            () =>
                new Promise<{ answer: string }>(resolve => {
                    resolveExecution = resolve;
                })
        );
        const handler = vi.fn(async () => executionCalls());
        const web = createProcessor({ ownerId: 'web-instance', concurrency: 4 });
        const batch = createProcessor({ ownerId: 'batch-instance', concurrency: 4 });

        const webRun = web.run({ key: 'feedback:fb-cross-instance', params, handler });
        const batchRun = batch.run({ key: 'feedback:fb-cross-instance', params, handler });

        await vi.waitFor(() => expect(executionCalls).toHaveBeenCalledTimes(1));
        resolveExecution({ answer: 'shared durable result' });

        await expect(Promise.all([webRun, batchRun])).resolves.toEqual([
            { answer: 'shared durable result' },
            { answer: 'shared durable result' }
        ]);
        expect(executionCalls).toHaveBeenCalledTimes(1);
    });

    it('binds the parameter fingerprint to the idempotency key and rejects changed parameters', async () => {
        const originalParams: FeedbackParams = { feedbackId: 'fb-key-reuse', channel: 'web', amount: 10 };
        const changedParams: FeedbackParams = { feedbackId: 'fb-key-reuse', channel: 'web', amount: 20 };
        const originalHandler = vi.fn(async () => ({ amount: 10, answer: 'old answer' }));
        const changedHandler = vi.fn(async () => ({ amount: 20, answer: 'new answer' }));
        const processor = createProcessor();

        await expect(processor.run({ key: 'feedback:key-reuse', params: originalParams, handler: originalHandler })).resolves.toEqual({
            amount: 10,
            answer: 'old answer'
        });

        await expect(processor.run({ key: 'feedback:key-reuse', params: changedParams, handler: changedHandler })).rejects.toBeInstanceOf(
            FeedbackParameterMismatchError
        );
        expect(changedHandler).not.toHaveBeenCalled();

        const replay = await processor.run({ key: 'feedback:key-reuse', params: originalParams, handler: originalHandler });
        expect(replay).toEqual({ amount: 10, answer: 'old answer' });
        expect(originalHandler).toHaveBeenCalledTimes(1);

        expect(fingerprintParameters({ a: 1, b: 2 })).toBe(fingerprintParameters({ b: 2, a: 1 }));
        expect(fingerprintParameters({ amount: 10 })).not.toBe(fingerprintParameters({ amount: 20 }));
    });

    it('detects a one-character edit in the signed archive after restart', async () => {
        const params: FeedbackParams = { feedbackId: 'fb-tamper', channel: 'web' };
        const handler = vi.fn(async () => ({ answer: 'trusted' }));
        const processor = createProcessor();
        await processor.run({ key: 'feedback:fb-tamper', params, handler });
        await processor.close();
        processors.splice(processors.indexOf(processor), 1);

        const file = archiveFile(directory);
        const original = readFileSync(file, 'utf8');
        const tampered = original.replace(/"mac":"([0-9a-f])/, (_match, firstHex: string) => `"mac":"${firstHex === '0' ? '1' : '0'}`);
        expect(tampered).not.toBe(original);
        writeFileSync(file, tampered, 'utf8');

        const restarted = createProcessor();
        const tamperHandler = vi.fn(async () => ({ answer: 'must not run' }));
        await expect(restarted.run({ key: 'feedback:fb-tamper', params, handler: tamperHandler })).rejects.toBeInstanceOf(
            FeedbackArchiveIntegrityError
        );
        expect(tamperHandler).not.toHaveBeenCalled();
    });

    it('resumes from persisted step checkpoints and never repeats completed charged steps', async () => {
        const params: FeedbackParams = { feedbackId: 'fb-resume', channel: 'support' };
        const key = 'feedback:fb-resume';
        const fingerprint = fingerprintParameters(params);
        const seededLedger = new FeedbackLedger({ directory, lockWaitMs: 1000 });
        await seededLedger.ready();
        const now = Date.now();
        await seededLedger.append({
            kind: 'started',
            key,
            fingerprint,
            attempt: 1,
            ownerId: 'crashed-instance',
            pid: 4242,
            leaseExpiresAt: now - 1000
        });
        await seededLedger.append({
            kind: 'step-completed',
            key,
            fingerprint,
            stepId: 'fetch-order',
            result: { orderId: 'order-1' },
            completedAt: now - 900
        });
        await seededLedger.append({
            kind: 'step-completed',
            key,
            fingerprint,
            stepId: 'charge-refund',
            result: { chargeId: 'charge-1', amount: 5 },
            completedAt: now - 800
        });

        const fetchOrder = vi.fn(async () => ({ orderId: 'order-1' }));
        const chargeRefund = vi.fn(async () => ({ chargeId: 'charge-1', amount: 5 }));
        const sendNotice = vi.fn(async () => ({ sent: true }));
        const processor = createProcessor({ ownerId: 'resumed-instance' });

        const result = await processor.run({
            key,
            params,
            handler: async (_request, context) => {
                const order = await context.runStep('fetch-order', fetchOrder);
                const charge = await context.runStep('charge-refund', chargeRefund);
                const notice = await context.runStep('send-notice', sendNotice);
                return { order, charge, notice };
            }
        });

        expect(result).toEqual({
            order: { orderId: 'order-1' },
            charge: { chargeId: 'charge-1', amount: 5 },
            notice: { sent: true }
        });
        expect(fetchOrder).not.toHaveBeenCalled();
        expect(chargeRefund).not.toHaveBeenCalled();
        expect(sendNotice).toHaveBeenCalledTimes(1);

        const restarted = createProcessor({ ownerId: 'completed-instance' });
        const replayHandler = vi.fn(async () => ({ rerun: true }));
        const replay = await restarted.run({ key, params, handler: replayHandler });
        expect(replay).toEqual(result);
        expect(replayHandler).not.toHaveBeenCalled();
        expect(sendNotice).toHaveBeenCalledTimes(1);
    });

    it('fails fast when the in-process queue has no waiting capacity', async () => {
        const queue = new FeedbackConcurrencyQueue(1, 1);
        const first = await queue.acquire();

        const queued = queue.acquire();
        await vi.waitFor(() => expect(queue.waiting).toBe(1));
        await expect(queue.acquire()).rejects.toMatchObject({ code: 'FEEDBACK_QUEUE_FULL' });

        first.release();
        const slot = await queued;
        expect(queue.waiting).toBe(0);
        slot.release();
    });

    it('runs distinct feedbacks through the same bounded queue without overlapping handlers', async () => {
        const processor = createProcessor({ concurrency: 1, maxQueued: 10 });
        const activeIds = new Set<number>();
        let maxActive = 0;
        const handler = vi.fn(async (params: { readonly id: number }) => {
            activeIds.add(params.id);
            maxActive = Math.max(maxActive, activeIds.size);
            await new Promise(resolve => setTimeout(resolve, 10));
            activeIds.delete(params.id);
            return { id: params.id };
        });

        const results = await Promise.all([1, 2, 3].map(id => processor.run({ key: `feedback:distinct-${id}`, params: { id }, handler })));

        expect(handler).toHaveBeenCalledTimes(3);
        expect(maxActive).toBe(1);
        expect(results).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    });
});

describe('feedback archive helpers', () => {
    it('creates the archive directory when it is missing', async () => {
        const directory = path.join(createTempDirectory(), 'nested', 'archive');
        const ledger = new FeedbackLedger({ directory });
        await ledger.ready();
        expect(readFileSync(path.join(directory, 'feedback-ledger.key'), 'utf8')).toMatch(/^[0-9a-f]{64}\n$/);
    });
});
