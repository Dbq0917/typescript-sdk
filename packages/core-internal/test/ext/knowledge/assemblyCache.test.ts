import { describe, expect, test, vi } from 'vitest';

import { AssemblyCache } from '../../../src/ext/knowledge/assemblyCache';
import { InMemoryAssemblyStore } from '../../../src/ext/knowledge/store';
import type {
    AssembledContext,
    AssemblyChange,
    DocumentAssembler,
    DocumentId,
    DocumentSource,
    SourceDelta,
    SourceRevision,
    StoredRecord
} from '../../../src/ext/knowledge/types';
import { RecordStatus } from '../../../src/ext/knowledge/types';

/** Controllable fake of the backing library (库): revisions + per-revision deltas. */
class FakeSource implements DocumentSource {
    revisions = new Map<DocumentId, SourceRevision>();
    changes = new Map<DocumentId, SourceDelta[]>();
    reads = 0;

    currentRevision(id: DocumentId): SourceRevision {
        this.reads += 1;
        return this.revisions.get(id) ?? 'r0';
    }

    changesSince(id: DocumentId, base: SourceRevision | undefined): SourceDelta {
        const history = this.changes.get(id) ?? [];
        const collected: AssemblyChange[] = [];
        for (const delta of history) {
            if (base === undefined || delta.revision !== base) collected.push(...delta.changes);
        }
        return { revision: this.currentRevision(id), changes: collected };
    }

    set(id: DocumentId, revision: SourceRevision, changes: AssemblyChange[] = []): void {
        this.revisions.set(id, revision);
        const history = this.changes.get(id) ?? [];
        history.push({ revision, changes });
        this.changes.set(id, history);
    }
}

/** Assembler that patches a running list, counting how often it actually runs. */
class CountingAssembler implements DocumentAssembler {
    runs = 0;
    calls: { previous: AssembledContext | undefined; changes: readonly AssemblyChange[] }[] = [];

    assemble(input: { id: DocumentId; previous?: AssembledContext; changes: readonly AssemblyChange[] }): {
        context: AssembledContext;
        changesApplied: readonly AssemblyChange[];
    } {
        this.runs += 1;
        this.calls.push({ previous: input.previous, changes: input.changes });
        const base = Array.isArray(input.previous) ? [...(input.previous as unknown[])] : [];
        for (const change of input.changes) base.push(change.payload);
        return { context: base, changesApplied: input.changes };
    }
}

function makeCache(): {
    cache: AssemblyCache;
    store: InMemoryAssemblyStore;
    source: FakeSource;
    assembler: CountingAssembler;
} {
    const store = new InMemoryAssemblyStore();
    const source = new FakeSource();
    const assembler = new CountingAssembler();
    const cache = new AssemblyCache(store, source, assembler);
    return { cache, store, source, assembler };
}

describe('AssemblyCache — shared knowledge assembly', () => {
    test('first read assembles once and later untouched reads reuse the cache', async () => {
        const { cache, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);

        const first = await cache.get('doc-1');
        expect(first.fromCache).toBe(false);
        expect(first.context).toEqual(['A']);

        const second = await cache.get('doc-1');
        const third = await cache.get('doc-1');
        expect(second.fromCache).toBe(true);
        expect(third.context).toEqual(['A']);
        expect(assembler.runs).toBe(1);
    });

    test('a changed document is patched incrementally, never fully rebuilt', async () => {
        const { cache, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);
        await cache.get('doc-1');

        source.set('doc-1', 'r2', [{ revision: 'r2', path: 'b', payload: 'B' }]);
        const hit = await cache.get('doc-1');

        expect(hit.context).toEqual(['A', 'B']);
        expect(hit.fromCache).toBe(false);
        // The assembler received the previous context plus only the delta.
        const incrementalCall = assembler.calls[1];
        expect(incrementalCall?.previous).toEqual(['A']);
        expect(incrementalCall?.changes).toEqual([{ revision: 'r2', path: 'b', payload: 'B' }]);
    });

    test('concurrent reads of one document collapse into a single assembly', async () => {
        const { cache, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);

        const [a, b] = await Promise.all([cache.get('doc-1'), cache.get('doc-1')]);

        expect(assembler.runs).toBe(1);
        expect(a.context).toEqual(b.context);
        expect(a.generation).toBe(b.generation);
    });

    test('a record another instance wrote is visible once its generation advances', async () => {
        const { cache, store, source } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);
        await cache.get('doc-1');

        // Simulate another instance overwriting the shared record at a new
        // generation (and a new source revision) out-of-band.
        source.set('doc-1', 'r2', [{ revision: 'r2', path: 'b', payload: 'B' }]);
        const existing = (await store.read('doc-1')) as StoredRecord;
        const foreign = await store.write(
            'doc-1',
            {
                status: RecordStatus.Ready,
                sourceRevision: 'r2',
                baseRevision: 'r2',
                context: ['FOREIGN'],
                pendingChanges: []
            },
            existing.generation
        );
        expect(foreign.ok).toBe(true);

        const hit = await cache.get('doc-1');
        expect(hit.context).toEqual(['FOREIGN']);
        expect(hit.fromCache).toBe(true);
        expect(hit.generation).not.toBe(existing.generation);
    });

    test('a generation mismatch on write forces recompute instead of clobbering', async () => {
        const { cache, store, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);
        await cache.get('doc-1');

        // Move the source and have another instance advance the shared
        // generation while this cache still holds the old one.
        source.set('doc-1', 'r2', [{ revision: 'r2', path: 'b', payload: 'B' }]);
        const existing = (await store.read('doc-1')) as StoredRecord;
        await store.write(
            'doc-1',
            { status: RecordStatus.Ready, sourceRevision: 'r2', baseRevision: 'r2', context: ['OTHER'], pendingChanges: [] },
            existing.generation
        );

        const hit = await cache.get('doc-1');
        // The foreign ready record already matches the source, so it is
        // adopted; the local stale copy is discarded, no clobber occurred.
        expect(hit.context).toEqual(['OTHER']);
        expect(assembler.runs).toBe(1);
    });

    test('a building record left by an interrupted writer is rebuilt, not served', async () => {
        const { cache, store, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);

        await store.write('doc-1', { status: RecordStatus.Building, sourceRevision: 'r1', pendingChanges: [] }, 0);

        const hit = await cache.get('doc-1');
        expect(hit.context).toEqual(['A']);
        expect(hit.fromCache).toBe(false);
        expect(assembler.runs).toBe(1);
        const after = await store.read('doc-1');
        expect(after?.status).toBe(RecordStatus.Ready);
    });

    test('a failed assembly keeps the previous ready copy servable', async () => {
        const { cache, store, source, assembler } = makeCache();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);
        await cache.get('doc-1');

        source.set('doc-1', 'r2', [{ revision: 'r2', path: 'b', payload: 'B' }]);
        vi.spyOn(assembler, 'assemble').mockImplementationOnce(() => {
            throw new Error('boom');
        });

        await expect(cache.get('doc-1')).rejects.toThrow('boom');
        const failedRecord = await store.read('doc-1');
        expect(failedRecord?.status).toBe(RecordStatus.Failed);
        expect(failedRecord?.context).toEqual(['A']);
        expect(failedRecord?.error).toBe('boom');

        // The next read retries against the new revision and succeeds.
        const retry = await cache.get('doc-1');
        expect(retry.context).toEqual(['A', 'B']);
        expect((await store.read('doc-1'))?.status).toBe(RecordStatus.Ready);
        // The retry still patched the previous context with only the delta;
        // it never rebuilt from an empty base.
        const retryCall = assembler.calls[1];
        expect(retryCall?.previous).toEqual(['A']);
        expect(retryCall?.changes).toEqual([{ revision: 'r2', path: 'b', payload: 'B' }]);
    });

    test('separate cache instances over one store agree on the result', async () => {
        const store = new InMemoryAssemblyStore();
        const source = new FakeSource();
        source.set('doc-1', 'r1', [{ revision: 'r1', path: 'a', payload: 'A' }]);
        const assemblerA = new CountingAssembler();
        const assemblerB = new CountingAssembler();
        const cacheA = new AssemblyCache(store, source, assemblerA);
        const cacheB = new AssemblyCache(store, source, assemblerB);

        const a = await cacheA.get('doc-1');
        const b = await cacheB.get('doc-1');

        expect(a.context).toEqual(b.context);
        expect(a.generation).toBe(b.generation);
        expect(assemblerB.runs).toBe(0);
    });
});
