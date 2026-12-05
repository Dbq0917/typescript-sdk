// @modelcontextprotocol/core-internal/ext/knowledge/node
//
// Node-only persistent {@linkcode AssemblyStore}. The only module of the
// knowledge cache that imports Node built-ins, mirroring the skills
// extension's runtime-neutral core + Node adapter split.

import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AssemblyStore } from '../store';
import type { AssemblyChange, DocumentId, Generation, StoredRecord } from '../types';
import { RecordStatus } from '../types';

const FILE_SUFFIX = '.assembly.json';
const LOCK_SUFFIX = '.lock';
const LOCK_STALE_MS = 30_000;

/** On-disk envelope. `version` lets older formats be recognised and upgraded. */
interface DiskEnvelope {
    version: number;
    generation: Generation;
    record: Omit<StoredRecord, 'generation'>;
}

/**
 * Tolerant read of an envelope written by any past format. Older files used
 * loose field names and a flat shape; we accept what we can and default the
 * rest rather than refusing ("旧格式留下的也得认").
 */
function migrateEnvelope(raw: unknown): DiskEnvelope {
    if (typeof raw !== 'object' || raw === null) {
        throw new Error('assembly record is not an object');
    }
    const value = raw as Record<string, unknown>;

    // Current (versioned) shape.
    if (typeof value.version === 'number' && typeof value.record === 'object' && value.record !== null) {
        return {
            version: value.version,
            generation: typeof value.generation === 'number' ? value.generation : 0,
            record: normalizeRecord(value.record as Record<string, unknown>)
        };
    }

    // Legacy flat shape: { gen, rev, status, data, ... } with no envelope.
    const generation = typeof value.generation === 'number' ? value.generation : typeof value.gen === 'number' ? value.gen : 0;
    const sourceRevision = stringField(value.sourceRevision) ?? stringField(value.rev) ?? stringField(value.revision) ?? '';
    const status = parseStatus(stringField(value.status));
    return {
        version: 1,
        generation,
        record: {
            status,
            sourceRevision,
            context: value.context ?? value.data,
            baseRevision: stringField(value.baseRevision),
            pendingChanges: normalizeChanges(value.pendingChanges ?? value.changes),
            error: stringField(value.error)
        }
    };
}

function normalizeRecord(value: Record<string, unknown>): Omit<StoredRecord, 'generation'> {
    return {
        status: parseStatus(stringField(value.status)),
        sourceRevision: stringField(value.sourceRevision) ?? '',
        context: value.context,
        baseRevision: stringField(value.baseRevision),
        pendingChanges: normalizeChanges(value.pendingChanges),
        error: stringField(value.error)
    };
}

function normalizeChanges(value: unknown): readonly AssemblyChange[] | undefined {
    if (!Array.isArray(value)) return undefined;
    return value
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map(item => ({
            revision: stringField(item.revision) ?? '',
            path: stringField(item.path) ?? '',
            payload: item.payload
        }));
}

function stringField(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

function parseStatus(value: string | undefined): RecordStatus {
    if (value === RecordStatus.Ready) return RecordStatus.Ready;
    if (value === RecordStatus.Failed) return RecordStatus.Failed;
    // Unknown/legacy/interrupted markers all collapse to the crash state.
    return RecordStatus.Building;
}

function safeFileName(id: DocumentId): string {
    // Keep the key reversible-ish while never producing a path traversal.
    const sanitized = id.replaceAll(/[^a-zA-Z0-9._-]+/g, '_');
    return `${sanitized}${FILE_SUFFIX}`;
}

/**
 * Persistent store backed by a directory of per-document JSON files.
 *
 * Writes are crash-safe: a new envelope is written to a temp file and
 * atomically renamed over the old one, so a process killed mid-write leaves
 * either the previous complete file or a temp file — never a truncated
 * record. A lock file (with stale-lock reclaim) serialises writers across
 * processes so the compare-and-swap is honest even with several instances.
 */
export class DiskAssemblyStore implements AssemblyStore {
    readonly #dir: string;

    constructor(dir: string) {
        this.#dir = path.resolve(dir);
    }

    async read(id: DocumentId): Promise<StoredRecord | undefined> {
        const file = this.#pathFor(id);
        let contents: string;
        try {
            contents = await readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
        try {
            const envelope = migrateEnvelope(JSON.parse(contents));
            return { ...envelope.record, generation: envelope.generation };
        } catch {
            // A corrupt or half-written file is treated as absent and rebuilt,
            // never as a hard failure that blocks the document forever.
            return undefined;
        }
    }

    async write(
        id: DocumentId,
        record: Omit<StoredRecord, 'generation'>,
        expectedGeneration: Generation
    ): Promise<{ ok: true; generation: Generation } | { ok: false; current: StoredRecord | undefined }> {
        await mkdir(this.#dir, { recursive: true });
        return this.#withLock(id, async () => {
            const current = await this.read(id);
            const currentGeneration = current?.generation ?? 0;
            if (currentGeneration !== expectedGeneration) {
                return { ok: false as const, current };
            }
            const nextGeneration = currentGeneration + 1;
            const envelope: DiskEnvelope = { version: 1, generation: nextGeneration, record };
            const target = this.#pathFor(id);
            const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
            await writeFile(temp, `${JSON.stringify(envelope)}\n`, 'utf8');
            await rename(temp, target);
            return { ok: true as const, generation: nextGeneration };
        });
    }

    async delete(id: DocumentId): Promise<void> {
        await rm(this.#pathFor(id), { force: true });
    }

    #pathFor(id: DocumentId): string {
        return path.join(this.#dir, safeFileName(id));
    }

    /** Best-effort cross-process mutex via an exclusive lock file. */
    async #withLock<T>(id: DocumentId, fn: () => Promise<T>): Promise<T> {
        const lockPath = path.join(this.#dir, `${safeFileName(id)}${LOCK_SUFFIX}`);
        await this.#acquire(lockPath);
        try {
            return await fn();
        } finally {
            await rm(lockPath, { force: true }).catch(() => {});
        }
    }

    async #acquire(lockPath: string): Promise<void> {
        const start = Date.now();
        for (;;) {
            try {
                const handle = await open(lockPath, 'wx');
                await handle.close();
                return;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                // Reclaim a lock a crashed process never released.
                if (Date.now() - start > LOCK_STALE_MS) {
                    await rm(lockPath, { force: true }).catch(() => {});
                    continue;
                }
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        }
    }
}

/** List every document id currently on disk (handy for warm-up after restart). */
export async function listStoredDocuments(dir: string): Promise<readonly DocumentId[]> {
    let entries: string[];
    try {
        entries = await readdir(path.resolve(dir));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    return entries.filter(name => name.endsWith(FILE_SUFFIX)).map(name => name.slice(0, -FILE_SUFFIX.length));
}
