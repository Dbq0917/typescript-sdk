import type { DocumentId, Generation, StoredRecord } from './types';

/**
 * The shared location every service instance reads and writes through.
 *
 * The contract is deliberately tiny and runtime-neutral: an in-memory map
 * backs a single process, and the Node-only disk adapter backs many
 * processes (and survives restarts) by implementing the same four calls.
 *
 * Implementations must give {@linkcode write} compare-and-swap semantics on
 * {@linkcode expectedGeneration}: the write succeeds only when the stored
 * generation still equals the expected one, and the returned generation is
 * the new value. That single rule is what lets concurrent instances detect
 * that another one moved first ("共享位置的代次对不上就重算") instead of
 * silently clobbering each other.
 */
export interface AssemblyStore {
    /**
     * Read one record. Resolves to `undefined` when the document has never
     * been stored. A record left in a non-ready state by a crash is still
     * returned; the cache decides it is not servable.
     */
    read(id: DocumentId): Promise<StoredRecord | undefined>;

    /**
     * Conditionally write one record.
     *
     * @param expectedGeneration the generation the caller based its work on.
     *   Use `0` when the record is expected not to exist yet.
     * @returns the new generation on success, or the generation currently
     *   stored when the compare-and-swap lost, so the caller can recompute.
     */
    write(
        id: DocumentId,
        record: Omit<StoredRecord, 'generation'>,
        expectedGeneration: Generation
    ): Promise<{ ok: true; generation: Generation } | { ok: false; current: StoredRecord | undefined }>;

    /** Remove a record (mainly used by tests and eviction). */
    delete(id: DocumentId): Promise<void>;
}

/**
 * Process-local {@linkcode AssemblyStore}. Good enough for a single instance
 * and for tests; it gives the same compare-and-swap guarantees the disk
 * adapter provides, just without cross-process visibility or persistence.
 */
export class InMemoryAssemblyStore implements AssemblyStore {
    readonly #records = new Map<DocumentId, StoredRecord>();

    async read(id: DocumentId): Promise<StoredRecord | undefined> {
        const record = this.#records.get(id);
        return record ? { ...record } : undefined;
    }

    async write(
        id: DocumentId,
        record: Omit<StoredRecord, 'generation'>,
        expectedGeneration: Generation
    ): Promise<{ ok: true; generation: Generation } | { ok: false; current: StoredRecord | undefined }> {
        const existing = this.#records.get(id);
        const existingGeneration = existing?.generation ?? 0;
        if (existingGeneration !== expectedGeneration) {
            return { ok: false, current: existing ? { ...existing } : undefined };
        }
        const generation = existingGeneration + 1;
        const next: StoredRecord = { ...record, generation };
        this.#records.set(id, next);
        return { ok: true, generation };
    }

    async delete(id: DocumentId): Promise<void> {
        this.#records.delete(id);
    }
}
