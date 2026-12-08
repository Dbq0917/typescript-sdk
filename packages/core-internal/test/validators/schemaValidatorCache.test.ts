import { describe, expect, it } from 'vitest';

import { AjvJsonSchemaValidator } from '../../src/validators/ajvProvider';
import {
    canonicalizeJsonSchema,
    estimateSchemaValidatorBytes,
    SCHEMA_VALIDATOR_CACHE_MAX_BYTES,
    SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES,
    SchemaValidatorCache
} from '../../src/validators/schemaValidatorCache';
import { CfWorkerJsonSchemaValidator } from '../../src/validators/cfWorkerProvider';
import type { JsonSchemaType } from '../../src/validators/types';

const providers = [['AJV', () => new AjvJsonSchemaValidator()] as const, ['CfWorker', () => new CfWorkerJsonSchemaValidator()] as const];

function cacheOf(provider: object): SchemaValidatorCache {
    return (provider as unknown as { _validatorCache: SchemaValidatorCache })._validatorCache;
}

describe.each(providers)('$0 validator cache', (_name, create) => {
    it('reuses one validator for the same content regardless of object-key order', () => {
        const provider = create();
        const first: JsonSchemaType = {
            type: 'object',
            properties: { name: { type: 'string' }, age: { type: 'integer', minimum: 0 } },
            required: ['name']
        };
        const reordered: JsonSchemaType = {
            required: ['name'],
            properties: { age: { minimum: 0, type: 'integer' }, name: { type: 'string' } },
            type: 'object'
        };

        const v1 = provider.getValidator(first);
        const v2 = provider.getValidator(reordered);
        expect(v1).toBe(v2);
        expect(v1({ name: 'Ada', age: 3 }).valid).toBe(true);
        expect(v1({ name: 'Ada', age: -1 }).valid).toBe(false);
    });

    it('misses when a nested value changes, including in-place mutation', () => {
        const provider = create();
        const schema: JsonSchemaType = {
            type: 'object',
            properties: { count: { type: 'integer', maximum: 2 } }
        };
        const before = provider.getValidator(schema);
        expect(before({ count: 2 }).valid).toBe(true);
        expect(before({ count: 3 }).valid).toBe(false);

        (schema.properties as Record<string, { maximum: number }>).count!.maximum = 4;
        const after = provider.getValidator(schema);
        expect(after).not.toBe(before);
        expect(after({ count: 3 }).valid).toBe(true);
        expect(after({ count: 5 }).valid).toBe(false);
    });

    it('keeps old and new validators separate when content changes', () => {
        const provider = create();
        const short = provider.getValidator({ type: 'string', maxLength: 2 });
        const long = provider.getValidator({ type: 'string', maxLength: 5 });
        expect(short).not.toBe(long);
        expect(short('abcd').valid).toBe(false);
        expect(long('abcd').valid).toBe(true);
        expect(short('abcd').valid).toBe(false);
    });

    it('does not cross-contaminate interleaved schemas', async () => {
        const provider = create();
        const schemas = Array.from({ length: 24 }, (_, i) => ({
            schema: {
                type: 'object',
                properties: { [`p${i}`]: { type: 'string', pattern: `^v${i}$` } },
                required: [`p${i}`]
            } as JsonSchemaType,
            good: { [`p${i}`]: `v${i}` },
            bad: { [`p${i}`]: 'wrong' }
        }));

        const validators = await Promise.all(
            schemas.map(async ({ schema }) => {
                await Promise.resolve();
                return provider.getValidator(schema);
            })
        );
        for (let i = 0; i < schemas.length; i++) {
            expect(validators[i]!(schemas[i]!.good).valid).toBe(true);
            expect(validators[i]!(schemas[i]!.bad).valid).toBe(false);
        }
    });

    it(`caps the provider cache at ${SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES} entries`, () => {
        const provider = create();
        for (let i = 0; i < SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES + 200; i++) {
            provider.getValidator({
                type: 'object',
                properties: { [`f${i}`]: { type: 'string' } },
                required: [`f${i}`]
            });
        }
        const cache = cacheOf(provider);
        expect(cache.size).toBe(SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES);
        expect(cache.bytes).toBeLessThanOrEqual(SCHEMA_VALIDATOR_CACHE_MAX_BYTES);
    });
});

describe('SchemaValidatorCache bounds', () => {
    it('evicts least-recently-used entries before exceeding either budget', () => {
        const cache = new SchemaValidatorCache();
        const passthrough = (input: unknown) => ({ valid: true, data: input, errorMessage: undefined }) as const;
        for (let i = 0; i < SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES + 1; i++) {
            const key = JSON.stringify({ i });
            const canonical = { schema: canonicalizeJsonSchema({ title: String(i) })!.schema };
            cache.set({
                key,
                bytes: estimateSchemaValidatorBytes(key),
                validator: passthrough,
                canonicalSchema: canonical.schema,
                id: undefined,
                engine: undefined
            });
        }
        expect(cache.size).toBe(SCHEMA_VALIDATOR_CACHE_MAX_ENTRIES);
    });

    it('evicts by the byte budget even when the entry count is below the cap', () => {
        const cache = new SchemaValidatorCache();
        const passthrough = (input: unknown) => ({ valid: true, data: input, errorMessage: undefined }) as const;
        const padding = 'x'.repeat(200_000);
        for (let i = 0; i < 400; i++) {
            const key = JSON.stringify({ i, padding: `${i}${padding}` });
            const canonical = canonicalizeJsonSchema({ title: `${i}${padding}` })!.schema;
            cache.set({
                key,
                bytes: estimateSchemaValidatorBytes(key),
                validator: passthrough,
                canonicalSchema: canonical,
                id: undefined,
                engine: undefined
            });
        }
        expect(cache.bytes).toBeLessThanOrEqual(SCHEMA_VALIDATOR_CACHE_MAX_BYTES);
        expect(cache.size).toBeLessThan(400);
    });
});
