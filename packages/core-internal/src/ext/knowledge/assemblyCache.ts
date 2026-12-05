import type { AssemblyStore } from './store';
import type { AssembledContext, DocumentAssembler, DocumentId, DocumentSource, StoredRecord } from './types';
import { RecordStatus } from './types';

/** A served assembly plus the bookkeeping the cache keeps about it. */
export interface AssemblyHit {
    readonly id: DocumentId;
    readonly context: AssembledContext;
    /** Generation of the shared record this context came from. */
    readonly generation: number;
    /** Source revision the context reflects. */
    readonly sourceRevision: string;
    /** False when a fresh assembly ran; true when a cached copy was served. */
    readonly fromCache: boolean;
}

interface LocalEntry {
    generation: number;
    sourceRevision: string;
    context: AssembledContext;
}

/**
 * Shared, incrementally-maintained assembly cache.

 * One instance per service process, all pointing at the same
 * {@linkcode AssemblyStore}. It answers every requirement in turn:
 *
 * - untouched documents are never reassembled — a matching source revision
 *   is served straight from the local or shared copy;
 * - changed documents are patched through {@linkcode DocumentAssembler} with
 *   only the delta, never a full rebuild;
 * - writes from other instances are visible immediately because every read
 *   compares the shared generation against the local one;
 * - concurrent reads of the same document collapse onto one in-flight
 *   assembly (single-flight), so two front-ends can never compute twice and
 *   disagree;
 * - a failed assembly keeps the previous ready copy servable;
 * - a record found mid-{@linkcode RecordStatus.Building} (a crash interrupted
 *   the writer) is treated as unusable and rebuilt, not handed out.
 */
export class AssemblyCache {
    readonly #store: AssemblyStore;
    readonly #source: DocumentSource;
    readonly #assembler: DocumentAssembler;
    readonly #local = new Map<DocumentId, LocalEntry>();
    readonly #inFlight = new Map<DocumentId, Promise<AssemblyHit>>();

    constructor(store: AssemblyStore, source: DocumentSource, assembler: DocumentAssembler) {
        this.#store = store;
        this.#source = source;
        this.#assembler = assembler;
    }

    /**
     * Return the assembled context for `id`, reassembling only when needed.
     * Concurrent calls for the same document share one assembly run.
     */
    async get(id: DocumentId): Promise<AssemblyHit> {
        const running = this.#inFlight.get(id);
        if (running) return running;
        const promise = this.#getInternal(id);
        this.#inFlight.set(id, promise);
        try {
            return await promise;
        } finally {
            this.#inFlight.delete(id);
        }
    }

    /** Drop the local copy so the next read re-checks the shared location. */
    invalidate(id: DocumentId): void {
        this.#local.delete(id);
    }

    async #getInternal(id: DocumentId): Promise<AssemblyHit> {
        const currentRevision = await this.#source.currentRevision(id);
        const stored = await this.#store.read(id);
        const local = this.#local.get(id);

        // Fast path: a servable shared record that still matches the source.
        // The local copy is trusted only while its generation matches the
        // shared record — another instance bumping the generation invalidates
        // it without any notification.
        if (stored && this.#isServable(stored) && stored.sourceRevision === currentRevision) {
            if (local && local.generation === stored.generation) {
                return this.#hit(id, local, true);
            }
            const entry: LocalEntry = {
                generation: stored.generation,
                sourceRevision: stored.sourceRevision,
                context: stored.context
            };
            this.#local.set(id, entry);
            return this.#hit(id, entry, true);
        }

        return this.#reassemble(id, currentRevision, stored);
    }

    async #reassemble(id: DocumentId, currentRevision: string, stored: StoredRecord | undefined): Promise<AssemblyHit> {
        // A ready record is a base. A failed record is never *served*, but
        // when it still carries the previous ready context it remains a valid
        // incremental base, so a retry patches the same delta instead of
        // rebuilding. A bare building/crash record has nothing to patch.
        const base = stored && stored.context !== undefined ? stored : undefined;
        const expectedGeneration = stored?.generation ?? 0;
        const delta = await this.#source.changesSince(id, base?.baseRevision);

        // Claim the shared slot as building first. If another instance wins
        // the compare-and-swap, defer to its record instead of duplicating
        // the work.
        const claim = await this.#store.write(
            id,
            {
                status: RecordStatus.Building,
                sourceRevision: currentRevision,
                baseRevision: base?.baseRevision,
                pendingChanges: delta.changes
            },
            expectedGeneration
        );
        if (!claim.ok) {
            this.#local.delete(id);
            return this.#getInternal(id);
        }

        try {
            const result = await this.#assembler.assemble({
                id,
                previous: base?.context,
                changes: delta.changes
            });
            const committed = await this.#store.write(
                id,
                {
                    status: RecordStatus.Ready,
                    sourceRevision: currentRevision,
                    baseRevision: currentRevision,
                    context: result.context,
                    pendingChanges: []
                },
                claim.generation
            );
            if (!committed.ok) {
                // Another instance finished first; read what it published.
                this.#local.delete(id);
                return this.#getInternal(id);
            }
            const entry: LocalEntry = {
                generation: committed.generation,
                sourceRevision: currentRevision,
                context: result.context
            };
            this.#local.set(id, entry);
            return this.#hit(id, entry, false);
        } catch (error) {
            // Record the failure but never overwrite a servable context: the
            // next read can still serve the previous ready copy while
            // retrying against the new revision.
            const previousReady = base ? { context: base.context, baseRevision: base.baseRevision } : undefined;
            await this.#store
                .write(
                    id,
                    {
                        status: RecordStatus.Failed,
                        sourceRevision: currentRevision,
                        context: previousReady?.context,
                        baseRevision: previousReady?.baseRevision,
                        pendingChanges: delta.changes,
                        error: error instanceof Error ? error.message : String(error)
                    },
                    claim.generation
                )
                .catch(() => {});
            throw error;
        }
    }

    #isServable(record: StoredRecord): boolean {
        return record.status === RecordStatus.Ready && record.context !== undefined;
    }

    #hit(id: DocumentId, entry: LocalEntry, fromCache: boolean): AssemblyHit {
        return {
            id,
            context: entry.context,
            generation: entry.generation,
            sourceRevision: entry.sourceRevision,
            fromCache
        };
    }
}
