import { FeedbackQueueFullError } from './errors';

export interface QueueRelease {
    release(): void;
}

interface QueueWaiter {
    readonly resolve: (release: QueueRelease) => void;
    readonly reject: (error: Error) => void;
    readonly signal?: AbortSignal;
    onAbort?: () => void;
}

class QueueSlot implements QueueRelease {
    private released = false;

    constructor(private readonly onRelease: () => void) {}

    release(): void {
        if (this.released) {
            return;
        }
        this.released = true;
        this.onRelease();
    }
}

/** Bounded FIFO concurrency gate for one process instance. */
export class FeedbackConcurrencyQueue {
    private activeCount = 0;
    private readonly waiters: QueueWaiter[] = [];
    private disposed = false;

    constructor(
        private readonly maxConcurrent: number,
        private readonly maxQueued: number
    ) {
        if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0) {
            throw new RangeError('maxConcurrent must be a positive integer');
        }
        if (!Number.isInteger(maxQueued) || maxQueued < 0) {
            throw new RangeError('maxQueued must be a non-negative integer');
        }
    }

    get active(): number {
        return this.activeCount;
    }

    get waiting(): number {
        return this.waiters.length;
    }

    async acquire(signal?: AbortSignal): Promise<QueueRelease> {
        if (this.disposed) {
            throw new Error('Feedback concurrency queue is disposed');
        }
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        if (this.activeCount < this.maxConcurrent) {
            this.activeCount += 1;
            return new QueueSlot(() => this.releaseSlot());
        }
        if (this.waiters.length >= this.maxQueued) {
            throw new FeedbackQueueFullError(this.maxQueued);
        }

        return new Promise<QueueRelease>((resolve, reject) => {
            const waiter: QueueWaiter = { resolve, reject, signal };
            const onAbort = (): void => {
                const index = this.waiters.indexOf(waiter);
                if (index !== -1) {
                    this.waiters.splice(index, 1);
                }
                signal?.removeEventListener('abort', onAbort);
                reject(createAbortError(signal));
            };
            waiter.onAbort = onAbort;
            signal?.addEventListener('abort', onAbort, { once: true });
            this.waiters.push(waiter);
        });
    }

    async run<T>(task: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
        const slot = await this.acquire(signal);
        try {
            return await task();
        } finally {
            slot.release();
        }
    }

    dispose(): void {
        this.disposed = true;
        const pending = this.waiters.splice(0);
        for (const waiter of pending) {
            if (waiter.onAbort && waiter.signal) {
                waiter.signal.removeEventListener('abort', waiter.onAbort);
            }
            waiter.reject(new Error('Feedback concurrency queue was disposed'));
        }
    }

    private releaseSlot(): void {
        this.activeCount -= 1;
        const next = this.waiters.shift();
        if (next === undefined) {
            return;
        }
        if (next.onAbort && next.signal) {
            next.signal.removeEventListener('abort', next.onAbort);
        }
        this.activeCount += 1;
        next.resolve(new QueueSlot(() => this.releaseSlot()));
    }
}

function createAbortError(signal?: AbortSignal): Error {
    const error = new Error(signal?.reason instanceof Error ? signal.reason.message : 'Feedback operation aborted');
    error.name = 'AbortError';
    return error;
}
