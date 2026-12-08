import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { armSseKeepAlive, disarmSseKeepAlive } from '../../src/server/sseKeepAlive';

describe('armSseKeepAlive', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it.each([0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])('disables invalid delay %s', delay => {
        expect(armSseKeepAlive(delay, () => {})).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('ticks at the configured interval', async () => {
        const tick = vi.fn();
        const timer = armSseKeepAlive(1_000, tick)!;
        await vi.advanceTimersByTimeAsync(3_000);
        expect(tick).toHaveBeenCalledTimes(3);
        disarmSseKeepAlive(timer);
    });

    it('clamps overflowing delays instead of creating a 1ms timer', async () => {
        const tick = vi.fn();
        const timer = armSseKeepAlive(2 ** 31, tick)!;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(tick).not.toHaveBeenCalled();
        disarmSseKeepAlive(timer);
    });

    it('keeps the timer count bounded with 5000 idle streams armed', () => {
        const handles = Array.from({ length: 5_000 }, (_, i) => armSseKeepAlive(15_000 + (i % 7), () => {})!);
        // One shared scheduler timer, far under 10% of the stream count.
        expect(vi.getTimerCount()).toBeLessThanOrEqual(500);
        expect(vi.getTimerCount()).toBe(1);
        for (const handle of handles) disarmSseKeepAlive(handle);
        // Disarmed streams leave no timer behind.
        expect(vi.getTimerCount()).toBe(0);
    });

    it('ticks each stream at its own interval from the shared timer', async () => {
        const fast = vi.fn();
        const slow = vi.fn();
        const fastHandle = armSseKeepAlive(1_000, fast)!;
        const slowHandle = armSseKeepAlive(2_500, slow)!;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fast).toHaveBeenCalledTimes(5);
        expect(slow).toHaveBeenCalledTimes(2);
        disarmSseKeepAlive(fastHandle);
        disarmSseKeepAlive(slowHandle);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('armSseKeepAlive timing accuracy', () => {
    it('keeps a 1s heartbeat within 50ms alongside thousands of idle streams', async () => {
        const idle = Array.from({ length: 4_999 }, () => armSseKeepAlive(60_000, () => {})!);
        const ticks: number[] = [];
        const handle = armSseKeepAlive(1_000, () => ticks.push(Date.now()))!;
        try {
            await new Promise(resolve => setTimeout(resolve, 3_300));
        } finally {
            disarmSseKeepAlive(handle);
            for (const h of idle) disarmSseKeepAlive(h);
        }
        expect(ticks.length).toBeGreaterThanOrEqual(3);
        for (let i = 1; i < ticks.length; i++) {
            const gap = ticks[i]! - ticks[i - 1]!;
            expect(gap).toBeGreaterThanOrEqual(950);
            expect(gap).toBeLessThanOrEqual(1_050);
        }
    }, 15_000);
});
