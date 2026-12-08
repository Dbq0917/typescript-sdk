/**
 * Bounded, content-keyed cache shared by the default JSON Schema validator providers.
 *
 * Schemas are keyed by a canonical serialization so object-key order does not split the
 * cache, while any value change (including in-place mutation) still misses. The cache is
 * deliberately small: every entry is charged against both an entry count and a byte budget.
 */

import type { JsonSchemaType, JsonSchemaValidator } from './types';

/** Hard cap on resident compiled validators per provider. */
export const SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES = 500;

/** Hard cap on the estimated resident size of compiled validators per provider (32 MiB). */
export const SCHEMA_VALIDATOR_CACHE_MAX_BYTES = 32 * 1024 * 1024;

/** Fixed bookkeeping cost for one cache entry (key, map nodes, closure). */
const ENTRY_OVERHEAD_BYTES = 512;

/** UTF-16 code units overestimate ASCII and match non-BMP code-unit byte counts. */
const BYTES_PER_CODE_UNIT = 2;

/** A compiled validator plus the identity needed to release engine-internal state on eviction. */
export interface CachedSchemaValidator {
    readonly key: string;
    readonly bytes: number;
    readonly validator: JsonSchemaValidator<unknown>;
    readonly canonicalSchema: JsonSchemaType;
    readonly id: string | undefined;
    readonly engine: unknown;
}

/**
 * Canonicalize a JSON Schema without retaining caller-owned objects.
 *
 * Object keys are sorted recursively; array order is preserved because it is semantic. The
 * result is a plain JSON value, so compiling it cannot observe later mutations of the caller's
 * schema. Returns `undefined` for inputs JSON cannot represent (cycles, functions, symbols,
 * non-finite numbers) — callers then compile the original schema uncached.
 */
export function canonicalizeJsonSchema(schema: JsonSchemaType): { key: string; schema: JsonSchemaType } | undefined {
    const key = canonicalSchemaKey(schema);
    return key === undefined ? undefined : { key, schema: schemaFromCanonicalKey(key) };
}

/** Canonical key only: cache hits do not need to materialize the parsed schema object. */
export function canonicalSchemaKey(schema: JsonSchemaType): string | undefined {
    const canonical = canonicalValue(schema, []);
    if (canonical === undefined) return undefined;
    const key = JSON.stringify(canonical);
    return typeof key === 'string' ? key : undefined;
}

/** Materialize the plain schema object a canonical key was derived from (miss path only). */
export function schemaFromCanonicalKey(key: string): JsonSchemaType {
    return JSON.parse(key) as JsonSchemaType;
}

/**
 * Exact-order serialization used as a cheap alias. Native `JSON.stringify` is much faster than
 * canonicalization, so an unchanged or re-parsed schema usually resolves before the sorted walk.
 */
export function rawSchemaKey(schema: JsonSchemaType): string | undefined {
    try {
        const key = JSON.stringify(schema);
        return typeof key === 'string' ? key : undefined;
    } catch {
        return undefined;
    }
}

function canonicalValue(value: unknown, ancestors: object[]): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value !== 'object') {
        return undefined;
    }
    if (ancestors.includes(value)) {
        return undefined;
    }
    ancestors.push(value);
    try {
        if (Array.isArray(value)) {
            return value.map(item => canonicalValue(item, ancestors) ?? null);
        }
        const record = value as Record<string, unknown>;
        const canonical: Record<string, unknown> = {};
        for (const key of Object.keys(record).toSorted()) {
            const child = canonicalValue(record[key], ancestors);
            if (child !== undefined) {
                if (key === '__proto__') {
                    Object.defineProperty(canonical, key, { value: child, enumerable: true, configurable: true, writable: true });
                } else {
                    canonical[key] = child;
                }
            }
        }
        return canonical;
    } finally {
        ancestors.pop();
    }
}

/**
 * Whether `schema` still has the exact canonical content recorded at compile time. Used only
 * for the object-identity fast path, so a mutated schema cannot be served its stale validator.
 */
export function schemaMatchesCanonical(schema: JsonSchemaType, canonical: JsonSchemaType): boolean {
    return matchesCanonical(schema, canonical, []);
}

function matchesCanonical(value: unknown, canonical: unknown, ancestors: object[]): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return canonical === value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) && canonical === value;
    }
    if (typeof value !== 'object') {
        return false;
    }
    if (ancestors.includes(value)) {
        return false;
    }
    ancestors.push(value);
    try {
        if (Array.isArray(value)) {
            if (!Array.isArray(canonical) || canonical.length !== value.length) return false;
            for (const [i, item] of value.entries()) {
                const expected = canonical[i];
                if (!isCanonicalValue(item)) {
                    if (expected !== null) return false;
                } else if (!matchesCanonical(item, expected, ancestors)) {
                    return false;
                }
            }
            return true;
        }
        if (canonical === null || typeof canonical !== 'object' || Array.isArray(canonical)) {
            return false;
        }
        const record = value as Record<string, unknown>;
        const expectedRecord = canonical as Record<string, unknown>;
        let kept = 0;
        for (const key of Object.keys(record)) {
            const child = record[key];
            if (!isCanonicalValue(child)) continue;
            if (!Object.prototype.hasOwnProperty.call(expectedRecord, key)) return false;
            if (!matchesCanonical(child, expectedRecord[key], ancestors)) return false;
            kept++;
        }
        return kept === Object.keys(expectedRecord).length;
    } finally {
        ancestors.pop();
    }
}

function isCanonicalValue(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    return typeof value === 'object';
}

/** Estimate one entry's resident cost; the byte budget is intentionally conservative. */
export function estimateSchemaValidatorBytes(key: string): number {
    return ENTRY_OVERHEAD_BYTES + key.length * BYTES_PER_CODE_UNIT;
}

/**
 * Least-recently-used cache with a hard entry cap and a hard estimated-byte cap.
 *
 * `set()` returns every entry it evicted so the provider can also release the engine's
 * compiled schema (Ajv keeps its own object-keyed cache). Lookups are synchronous, so
 * concurrent `getValidator()` calls cannot observe a half-inserted entry or share another
 * schema's validator.
 */
export class SchemaValidatorCache {
    private readonly entries = new Map<string, CachedSchemaValidator>();
    private readonly idToKey = new Map<string, string>();
    private readonly rawToCanonical = new Map<string, string>();
    private readonly canonicalToRaw = new Map<string, string>();
    private lastIdentity: { schema: object; key: string } | undefined;
    private residentBytes = 0;

    get size(): number {
        return this.entries.size;
    }

    get bytes(): number {
        return this.residentBytes;
    }

    get<T>(key: string): (CachedSchemaValidator & { validator: JsonSchemaValidator<T> }) | undefined {
        const entry = this.entries.get(key);
        if (entry === undefined) return undefined;
        // Map insertion order is the LRU order: a hit moves the entry to the newest end.
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry as CachedSchemaValidator & { validator: JsonSchemaValidator<T> };
    }

    /** Read an entry without changing its LRU position (the identity path touches it after validating). */
    peek<T>(key: string): (CachedSchemaValidator & { validator: JsonSchemaValidator<T> }) | undefined {
        return this.entries.get(key) as (CachedSchemaValidator & { validator: JsonSchemaValidator<T> }) | undefined;
    }

    identityKeyFor(schema: object): string | undefined {
        return this.lastIdentity?.schema === schema ? this.lastIdentity.key : undefined;
    }

    rememberIdentity(schema: object, key: string): void {
        this.lastIdentity = { schema, key };
    }

    findByRaw<T>(rawKey: string): (CachedSchemaValidator & { validator: JsonSchemaValidator<T> }) | undefined {
        const key = this.rawToCanonical.get(rawKey);
        return key === undefined ? undefined : this.get<T>(key);
    }

    rememberRaw(rawKey: string | undefined, key: string): void {
        if (rawKey === undefined) return;
        const previous = this.canonicalToRaw.get(key);
        if (previous === rawKey) return;
        if (previous !== undefined) {
            this.rawToCanonical.delete(previous);
        }
        this.rawToCanonical.set(rawKey, key);
        this.canonicalToRaw.set(key, rawKey);
    }

    keyForId(id: string): string | undefined {
        return this.idToKey.get(id);
    }

    delete(key: string): CachedSchemaValidator | undefined {
        return this.remove(key);
    }

    set(entry: CachedSchemaValidator, rawKey?: string): CachedSchemaValidator[] {
        if (entry.bytes > SCHEMA_VALIDATOR_CACHE_MAX_BYTES) {
            return [];
        }
        const evicted = this.remove(entry.key);
        const evictedEntries = evicted === undefined ? [] : [evicted];
        while (
            this.entries.size >= SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES ||
            this.residentBytes + entry.bytes > SCHEMA_VALIDATOR_CACHE_MAX_BYTES
        ) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            const removed = this.remove(oldest);
            if (removed !== undefined) evictedEntries.push(removed);
        }
        this.entries.set(entry.key, entry);
        this.residentBytes += entry.bytes;
        if (entry.id !== undefined) {
            this.idToKey.set(entry.id, entry.key);
        }
        this.rememberRaw(rawKey, entry.key);
        return evictedEntries;
    }

    private remove(key: string): CachedSchemaValidator | undefined {
        const entry = this.entries.get(key);
        if (entry === undefined) return undefined;
        this.entries.delete(key);
        this.residentBytes -= entry.bytes;
        if (entry.id !== undefined && this.idToKey.get(entry.id) === key) {
            this.idToKey.delete(entry.id);
        }
        const rawKey = this.canonicalToRaw.get(key);
        if (rawKey !== undefined) {
            this.rawToCanonical.delete(rawKey);
            this.canonicalToRaw.delete(key);
        }
        return entry;
    }
}
