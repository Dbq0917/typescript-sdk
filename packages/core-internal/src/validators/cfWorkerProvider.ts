/**
 * Cloudflare Worker-compatible JSON Schema validator provider
 *
 * This provider uses @cfworker/json-schema for validation without code generation,
 * making it compatible with edge runtimes like Cloudflare Workers that restrict
 * eval and new Function.
 *
 * @see {@linkcode AjvJsonSchemaValidator} for the Node.js alternative
 */

import { Validator } from '@cfworker/json-schema';

import { declaredDialect } from './dialects';
import type { CachedSchemaValidator } from './schemaValidatorCache';
import {
    canonicalSchemaKey,
    estimateSchemaValidatorBytes,
    rawSchemaKey,
    schemaFromCanonicalKey,
    schemaMatchesCanonical,
    SchemaValidatorCache
} from './schemaValidatorCache';
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator, JsonSchemaValidatorResult } from './types';

/**
 * JSON Schema draft version supported by `@cfworker/json-schema`.
 */
export type CfWorkerSchemaDraft = '4' | '7' | '2019-09' | '2020-12';

/**
 * `@cfworker/json-schema`-backed JSON Schema validator. See
 * `@modelcontextprotocol/{client,server}/validators/cf-worker` for the customisation entry point.
 *
 * Default dispatches on the schema's declared dialect: no `$schema` or 2020-12 → `'2020-12'`
 * (SEP-1613); 2019-09 → `'2019-09'`; draft-07 or draft-06 → `'7'`. Schemas declaring any other `$schema` are rejected
 * with a plain `Error`. Passing an explicit `draft` to the constructor
 * overrides this — that draft is used for every schema regardless of `$schema`.
 *
 * Known draft-07 engine gap: `@cfworker/json-schema` does not treat draft-07 `dependencies` as
 * a name→subschema map during `$ref` collection, so a dependency entry whose KEY collides with
 * a JSON Schema keyword (`type`, `default`, `format`, `required`, `pattern`, …) and whose
 * subschema contains a `$ref` throws `Unresolved $ref` at validation time when the dependency
 * triggers — data-dependently, not at compile. The Node (classic Ajv) engine handles the same
 * schema correctly. Callers that hit this receive the SDK's typed validation error (the throw
 * is captured by the validation paths), and the deviation is pinned by a recorded-contract test.
 *
 * @example Use with default configuration (2020-12, shortcircuit on)
 * ```ts source="./cfWorkerProvider.examples.ts#CfWorkerJsonSchemaValidator_default"
 * const validator = new CfWorkerJsonSchemaValidator();
 * ```
 *
 * @example Use with custom configuration
 * ```ts source="./cfWorkerProvider.examples.ts#CfWorkerJsonSchemaValidator_customConfig"
 * const validator = new CfWorkerJsonSchemaValidator({
 *     draft: '2020-12',
 *     shortcircuit: false // Report all errors
 * });
 * ```
 */
export class CfWorkerJsonSchemaValidator implements jsonSchemaValidator {
    private readonly shortcircuit: boolean;
    /** Caller-supplied draft; when set, the `$schema` check is skipped (caller owns dialect). */
    private readonly draft?: CfWorkerSchemaDraft;
    /** Content-keyed LRU: identical schemas reuse one compiled `Validator`. */
    private readonly _validatorCache = new SchemaValidatorCache();

    /**
     * Create a validator
     *
     * @param options - Configuration options
     * @param options.shortcircuit - If `true`, stop validation after first error (default: `true`)
     * @param options.draft - JSON Schema draft version to force for every schema. When set, the
     * `$schema` dispatch is skipped. When omitted, the provider dispatches on each schema's
     * declared `$schema` (2020-12, 2019-09, draft-07, draft-06; absent means 2020-12) and rejects others.
     */
    constructor(options?: { shortcircuit?: boolean; draft?: CfWorkerSchemaDraft }) {
        this.shortcircuit = options?.shortcircuit ?? true;
        this.draft = options?.draft;
    }

    /**
     * Pick the engine draft for a schema's declared dialect (a caller-forced `{draft}` bypasses
     * this — do not second-guess by `$schema`). No `$schema` or 2020-12 → `'2020-12'`; 2019-09 →
     * `'2019-09'`; draft-07 or draft-06 → `'7'`; anything else → `Error`.
     */
    private _draftFor(schema: JsonSchemaType): CfWorkerSchemaDraft {
        const dialect = declaredDialect(schema, 'pass an explicit { draft } to CfWorkerJsonSchemaValidator to validate other dialects.');
        return dialect === 'draft-7' ? '7' : dialect;
    }

    /**
     * Create a validator for the given JSON Schema
     *
     * Identical schema content reuses one compiled validator; object-key order does not affect
     * identity, and the cache is bounded by entry count and estimated bytes.
     *
     * @param schema - Standard JSON Schema object
     * @returns A validator function that validates input data
     */
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
        const draft = this.draft ?? this._draftFor(schema);
        const rawKey = rawSchemaKey(schema);

        if (rawKey !== undefined) {
            const rawHit = this._validatorCache.findByRaw<T>(rawKey);
            if (rawHit !== undefined) {
                return rawHit.validator;
            }
        }

        // Same object as a previous call: verify content before trusting the identity memo, so
        // an in-place mutation still compiles the new structure.
        const memoKey = this._validatorCache.identityKeyFor(schema);
        if (memoKey !== undefined) {
            const memoEntry = this._validatorCache.peek<T>(memoKey);
            if (memoEntry !== undefined) {
                if (schemaMatchesCanonical(schema, memoEntry.canonicalSchema)) {
                    this._validatorCache.get<T>(memoKey);
                    return memoEntry.validator;
                }
                this._validatorCache.delete(memoKey);
            }
        }

        const key = canonicalSchemaKey(schema);
        if (key !== undefined) {
            const hit = this._validatorCache.get<T>(key);
            if (hit !== undefined) {
                this._validatorCache.rememberIdentity(schema, key);
                this._validatorCache.rememberRaw(rawKey, key);
                return hit.validator;
            }
        }

        // Cast to the cfworker Schema type - our JsonSchemaType is structurally compatible
        const compiledSchema = key === undefined ? schema : schemaFromCanonicalKey(key);
        const compiled = new Validator(compiledSchema as ConstructorParameters<typeof Validator>[0], draft, this.shortcircuit);

        const validator = (input: unknown): JsonSchemaValidatorResult<T> => {
            const result = compiled.validate(input);

            return result.valid
                ? {
                      valid: true,
                      data: input as T,
                      errorMessage: undefined
                  }
                : {
                      valid: false,
                      data: undefined,
                      errorMessage: result.errors.map(err => `${err.instanceLocation}: ${err.error}`).join('; ')
                  };
        };

        if (key !== undefined) {
            const entry: CachedSchemaValidator = {
                key,
                bytes: estimateSchemaValidatorBytes(key),
                validator: validator as JsonSchemaValidator<unknown>,
                canonicalSchema: compiledSchema,
                id: undefined,
                engine: undefined
            };
            this._validatorCache.set(entry, rawKey);
            this._validatorCache.rememberIdentity(schema, key);
        }
        return validator;
    }
}
