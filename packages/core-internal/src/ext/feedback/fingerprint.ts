import { createHash } from 'node:crypto';

import type { JsonValue } from './types';

export function canonicalize(value: unknown): JsonValue {
    if (value === null) {
        return null;
    }

    if (typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }

    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new TypeError('Feedback parameters must contain only finite JSON numbers');
        }
        return value;
    }

    if (typeof value === 'bigint') {
        return { $bigint: value.toString() };
    }

    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
            throw new TypeError('Feedback parameters contain an invalid Date');
        }
        return { $date: value.toISOString() };
    }

    if (Array.isArray(value)) {
        return value.map(item => canonicalize(item));
    }

    if (value instanceof Map) {
        return Array.from(value.entries(), ([entryKey, entryValue]) => [String(entryKey), canonicalize(entryValue)]);
    }

    if (typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const canonicalRecord: Record<string, JsonValue> = {};
        for (const key of Object.keys(record).toSorted()) {
            const item = record[key];
            if (item !== undefined) {
                canonicalRecord[key] = canonicalize(item);
            }
        }
        return canonicalRecord;
    }

    throw new TypeError(`Feedback parameters contain an unsupported value type: ${typeof value}`);
}

/**
 * Build a stable SHA-256 fingerprint for an idempotency key's parameters.
 * Object key order does not affect the fingerprint; parameter values do.
 */
export function fingerprintParameters(parameters: unknown): string {
    const canonical = JSON.stringify(canonicalize(parameters));
    return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

export function assertIdempotencyKey(key: string): asserts key is string {
    if (typeof key !== 'string' || key.trim().length === 0) {
        throw new TypeError('Feedback idempotency key must be a non-empty string');
    }
    if (key.length > 512) {
        throw new TypeError('Feedback idempotency key must be at most 512 characters');
    }
}
