/**
 * Domain types for the shared knowledge-assembly cache.
 *
 * A "document" (资料) is a piece of source material identified by a stable
 * {@linkcode DocumentId}. Its assembled form (the context handed to a
 * front-end) is expensive to rebuild, so the cache stores one
 * {@linkcode AssemblyRecord} per document in a location every service
 * instance can see.
 *
 * Two versioning axes keep every instance honest without a notification bus:
 *
 * - {@linkcode SourceRevision} answers "has the source material itself
 *   changed?". The cache only reassembles when the revision it stored no
 *   longer matches the one the store reports, so an untouched document is
 *   never rebuilt (incremental, not full-rebuild, behaviour).
 * - {@linkcode Generation} answers "did another instance overwrite the
 *   shared copy since we last looked?". A generation mismatch means the
 *   shared location moved on, so the local in-memory copy is discarded and
 *   recomputed.
 */

/** Stable identifier of one source document (资料). */
export type DocumentId = string;

/**
 * Opaque revision token for a document's source material. Any unequal value
 * means the source changed; equality means it did not and the cached assembly
 * stays valid.
 */
export type SourceRevision = string;

/** Monotonic version of the shared record itself, bumped on every write. */
export type Generation = number;

/** The assembled context a front-end consumes. Kept opaque on purpose. */
export type AssembledContext = unknown;

/**
 * One changed fragment of a document, fed to an incremental assembler. The
 * cache does not interpret it; it only forwards the delta that applies on
 * top of the previously assembled base.
 */
export interface AssemblyChange {
    readonly revision: SourceRevision;
    readonly path: string;
    readonly payload: unknown;
}

/** What a store reads back for one document. */
export interface StoredRecord {
    readonly generation: Generation;
    readonly sourceRevision: SourceRevision;
    readonly status: RecordStatus;
    /** Present once a record has reached {@linkcode RecordStatus.Ready}. */
    readonly context?: AssembledContext;
    /** The revision the assembled context was built from. */
    readonly baseRevision?: SourceRevision;
    /** Changes applied on top of {@linkcode baseRevision}, oldest first. */
    readonly pendingChanges?: readonly AssemblyChange[];
    /** Set when the last assembly failed; never blocks a later retry. */
    readonly error?: string;
}

/**
 * Lifecycle of a shared record. A record is only ever served from
 * {@linkcode Ready}. {@linkcode Building} is the crash marker: an interrupted
 * write leaves it behind, and the next opener treats it as "no usable copy".
 */
export enum RecordStatus {
    Building = 'building',
    Ready = 'ready',
    Failed = 'failed'
}

/** Result of a successful assembly: the context and the changes folded in. */
export interface AssemblyResult {
    readonly context: AssembledContext;
    readonly changesApplied: readonly AssemblyChange[];
}

/**
 * Builds (or patches) the assembled context for a document.
 *
 * `assemble` runs only for a document whose source revision moved. It
 * receives the previous ready context (when one exists) and exactly the
 * changes between the old and new revision, so an implementation can patch
 * the delta instead of rebuilding the whole document. Throwing marks the
 * record {@linkcode RecordStatus.Failed} without destroying the previous
 * ready copy.
 */
export interface DocumentAssembler {
    assemble(input: {
        readonly id: DocumentId;
        readonly previous?: AssembledContext;
        readonly changes: readonly AssemblyChange[];
    }): Promise<AssemblyResult> | AssemblyResult;
}

/**
 * The delta a source adapter reports for a document. `revision` is the
 * current source revision; `changes` is empty when nothing moved.
 */
export interface SourceDelta {
    readonly revision: SourceRevision;
    readonly changes: readonly AssemblyChange[];
}

/** Supplies the current source revision and the changes since a base. */
export interface DocumentSource {
    /** Current revision of the document in the backing store (库). */
    currentRevision(id: DocumentId): Promise<SourceRevision> | SourceRevision;
    /** Changes from `baseRevision` up to the current revision, oldest first. */
    changesSince(id: DocumentId, baseRevision: SourceRevision | undefined): Promise<SourceDelta> | SourceDelta;
}
