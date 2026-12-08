/** Default interval between SSE keep-alive comment frames. */
export const DEFAULT_SSE_KEEP_ALIVE_MS = 15_000;

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Opaque handle for an armed keep-alive. Pass to
 * {@linkcode disarmSseKeepAlive}; not public API.
 */
export interface SseKeepAlive {
    intervalMs: number;
    onTick: () => void;
    nextFireAt: number;
    cancelled: boolean;
    heapIndex: number;
}

// Every armed keep-alive shares a single process-wide timer: entries sit in
// a min-heap on nextFireAt and the timer is always armed for the earliest
// entry, so N streams cost one timer instead of N.
const heap: SseKeepAlive[] = [];
let sharedTimer: ReturnType<typeof setTimeout> | undefined;

function swapEntries(a: number, b: number): void {
    const entryA = heap[a]!;
    heap[a] = heap[b]!;
    heap[b] = entryA;
    heap[a]!.heapIndex = a;
    heap[b]!.heapIndex = b;
}

function siftUp(index: number): void {
    while (index > 0) {
        const parent = (index - 1) >> 1;
        if (heap[parent]!.nextFireAt <= heap[index]!.nextFireAt) return;
        swapEntries(parent, index);
        index = parent;
    }
}

function siftDown(index: number): void {
    for (;;) {
        let smallest = index;
        const left = 2 * index + 1;
        const right = left + 1;
        if (left < heap.length && heap[left]!.nextFireAt < heap[smallest]!.nextFireAt) smallest = left;
        if (right < heap.length && heap[right]!.nextFireAt < heap[smallest]!.nextFireAt) smallest = right;
        if (smallest === index) return;
        swapEntries(index, smallest);
        index = smallest;
    }
}

function insertEntry(entry: SseKeepAlive): void {
    entry.heapIndex = heap.length;
    heap.push(entry);
    siftUp(entry.heapIndex);
}

function removeEntry(entry: SseKeepAlive): void {
    const last = heap.pop()!;
    if (last === entry) return;
    heap[entry.heapIndex] = last;
    last.heapIndex = entry.heapIndex;
    siftDown(last.heapIndex);
    siftUp(last.heapIndex);
}

function reschedule(): void {
    if (sharedTimer !== undefined) {
        clearTimeout(sharedTimer);
        sharedTimer = undefined;
    }
    const earliest = heap[0];
    if (earliest === undefined) return;
    const delay = Math.min(Math.max(earliest.nextFireAt - Date.now(), 0), MAX_TIMER_DELAY_MS);
    sharedTimer = setTimeout(onSharedWake, delay);
    (sharedTimer as { unref?: () => void }).unref?.();
}

function onSharedWake(): void {
    sharedTimer = undefined;
    const now = Date.now();
    let firstError: unknown;
    let earliest = heap[0];
    while (earliest !== undefined && earliest.nextFireAt <= now) {
        removeEntry(earliest);
        if (!earliest.cancelled) {
            try {
                earliest.onTick();
            } catch (error) {
                firstError ??= error;
            }
            if (!earliest.cancelled) {
                // Schedule from the previous fire time (not `now`) so beats
                // don't drift; beats missed while the loop was busy are
                // skipped rather than burst.
                earliest.nextFireAt += earliest.intervalMs;
                if (earliest.nextFireAt <= now) earliest.nextFireAt = now + earliest.intervalMs;
                insertEntry(earliest);
            }
        }
        earliest = heap[0];
    }
    reschedule();
    if (firstError !== undefined) throw firstError;
}

/**
 * Arms a keep-alive on the shared scheduler and returns its handle, or
 * disables keep-alive for invalid delays (`undefined`).
 */
export function armSseKeepAlive(intervalMs: number, onTick: () => void): SseKeepAlive | undefined {
    if (!Number.isFinite(intervalMs) || intervalMs < 1) {
        return undefined;
    }

    const entry: SseKeepAlive = {
        intervalMs,
        onTick,
        nextFireAt: Date.now() + intervalMs,
        cancelled: false,
        heapIndex: -1
    };
    insertEntry(entry);
    reschedule();
    return entry;
}

/** Disarms a keep-alive previously armed with {@linkcode armSseKeepAlive}. */
export function disarmSseKeepAlive(handle: SseKeepAlive): void {
    if (handle.cancelled) return;
    handle.cancelled = true;
    removeEntry(handle);
    reschedule();
}
