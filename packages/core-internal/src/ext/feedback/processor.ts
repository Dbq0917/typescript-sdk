import type { FeedbackLedgerOptions } from './archive';
import { FeedbackLedger } from './archive';
import type { SerializedFeedbackError } from './errors';
import { FeedbackParameterMismatchError, FeedbackPeerExecutionError, serializeError, toError } from './errors';
import { reduceFeedbackEvents } from './events';
import { assertIdempotencyKey, fingerprintParameters } from './fingerprint';
import { FeedbackConcurrencyQueue } from './queue';
import type { FeedbackClock, FeedbackKeyState, FeedbackLedgerSnapshot, FeedbackStepState, JsonValue } from './types';
import { SYSTEM_FEEDBACK_CLOCK } from './types';

export interface FeedbackLogger {
    warn(message: string, details?: unknown): void;
}

export interface DurableFeedbackProcessorOptions extends FeedbackLedgerOptions {
    /** Maximum handlers running in this process. Defaults to 4. */
    readonly concurrency?: number;
    /** Maximum queued waiters in this process. Defaults to 1000. */
    readonly maxQueued?: number;
    /** Stable identity for this process instance. Defaults to a random UUID. */
    readonly ownerId?: string;
    /** Claim/lease duration for a running feedback. Defaults to 30_000 ms. */
    readonly leaseTtlMs?: number;
    /** Poll interval while waiting for another instance's run. Defaults to 25 ms. */
    readonly peerPollIntervalMs?: number;
    readonly logger?: FeedbackLogger;
}

export interface FeedbackStepContext {
    readonly key: string;
    readonly fingerprint: string;
    readonly attempt: number;
    readonly ownerId: string;
    readonly completedSteps: Readonly<Record<string, FeedbackStepState>>;
    readonly signal?: AbortSignal;
    runStep<T extends JsonValue>(stepId: string, operation: () => Promise<T> | T): Promise<T>;
}

export interface FeedbackRunOptions<Parameters, Result extends JsonValue> {
    readonly key: string;
    readonly params: Parameters;
    readonly handler: (parameters: Parameters, context: FeedbackStepContext) => Promise<Result> | Result;
    readonly signal?: AbortSignal;
    readonly leaseTtlMs?: number;
    readonly peerPollIntervalMs?: number;
}

type ClaimDecision =
    | { readonly type: 'completed'; readonly result: JsonValue }
    | { readonly type: 'conflict'; readonly expectedFingerprint: string; readonly actualFingerprint: string }
    | { readonly type: 'peer'; readonly state: FeedbackKeyState }
    | {
          readonly type: 'claimed';
          readonly attempt: number;
          readonly steps: Readonly<Record<string, FeedbackStepState>>;
      };

interface InflightExecution {
    readonly fingerprint: string;
    readonly promise: Promise<JsonValue>;
}

function cloneJson<T extends JsonValue>(value: T): T {
    return structuredClone(value);
}

function abortError(signal?: AbortSignal): Error {
    const reason = signal?.reason;
    const error = reason instanceof Error ? reason : new Error('Feedback operation aborted');
    error.name = 'AbortError';
    return error;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortError(signal));
            return;
        }
        const timer = setTimeout(resolve, Math.max(0, ms));
        timer.unref?.();
        signal?.addEventListener(
            'abort',
            () => {
                clearTimeout(timer);
                reject(abortError(signal));
            },
            { once: true }
        );
    });
}

/**
 * Durable feedback runner with replay and step checkpoints.
 *
 * Completed results are replayed from a signed shared archive. The parameter
 * fingerprint is bound to the idempotency key. Concurrent callers in one
 * process share one execution, and separate processes coordinate through the
 * archive lock and renewable lease. Completed `runStep` results are checkpoints
 * that survive restart, so a resumed feedback skips charged steps already done.
 */
export class DurableFeedbackProcessor {
    readonly ledger: FeedbackLedger;

    private readonly queue: FeedbackConcurrencyQueue;
    private readonly clock: FeedbackClock;
    private readonly ownerId: string;
    private readonly leaseTtlMs: number;
    private readonly peerPollIntervalMs: number;
    private readonly logger?: FeedbackLogger;
    private readonly inflight = new Map<string, InflightExecution>();
    private closed = false;

    constructor(options: DurableFeedbackProcessorOptions) {
        this.clock = options.clock ?? SYSTEM_FEEDBACK_CLOCK;
        this.ownerId = options.ownerId ?? this.clock.randomId();
        this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
        this.peerPollIntervalMs = options.peerPollIntervalMs ?? 25;
        this.logger = options.logger;
        if (!Number.isFinite(this.leaseTtlMs) || this.leaseTtlMs <= 0) {
            throw new RangeError('leaseTtlMs must be a positive number');
        }
        this.ledger = new FeedbackLedger(options);
        this.queue = new FeedbackConcurrencyQueue(options.concurrency ?? 4, options.maxQueued ?? 1000);
    }

    async ready(): Promise<void> {
        await this.ledger.ready();
    }

    get instanceId(): string {
        return this.ownerId;
    }

    async snapshot(): Promise<FeedbackLedgerSnapshot> {
        const events = await this.ledger.readFromDisk();
        const keys = [...reduceFeedbackEvents(events).values()].toSorted((left, right) => left.key.localeCompare(right.key));
        return {
            archivePath: this.ledger.archivePath,
            eventCount: events.length,
            keys,
            succeededCount: keys.filter(key => key.status === 'succeeded').length,
            runningCount: keys.filter(key => key.status === 'running').length,
            failedCount: keys.filter(key => key.status === 'failed').length
        };
    }

    async close(): Promise<void> {
        this.closed = true;
        this.queue.dispose();
    }

    /** Run one feedback through the durable idempotency and checkpoint layer. */
    run<Parameters, Result extends JsonValue>(options: FeedbackRunOptions<Parameters, Result>): Promise<Result> {
        if (this.closed) {
            return Promise.reject(new Error('DurableFeedbackProcessor is closed'));
        }
        assertIdempotencyKey(options.key);
        const fingerprint = fingerprintParameters(options.params);

        const existing = this.inflight.get(options.key);
        if (existing !== undefined) {
            if (existing.fingerprint !== fingerprint) {
                return Promise.reject(new FeedbackParameterMismatchError(options.key, existing.fingerprint, fingerprint));
            }
            return existing.promise as Promise<Result>;
        }

        const execution = this.execute(options, fingerprint).finally(() => {
            this.inflight.delete(options.key);
        });
        this.inflight.set(options.key, { fingerprint, promise: execution as Promise<JsonValue> });
        return execution as Promise<Result>;
    }

    private async execute<Parameters, Result extends JsonValue>(
        options: FeedbackRunOptions<Parameters, Result>,
        fingerprint: string
    ): Promise<Result> {
        await this.ledger.ready();
        if (options.signal?.aborted) {
            throw abortError(options.signal);
        }

        return this.queue.run(async () => {
            let decision = await this.claim(options.key, fingerprint, options.leaseTtlMs ?? this.leaseTtlMs);

            while (decision.type === 'peer') {
                decision = await this.waitForPeerOrReclaim(
                    decision.state,
                    options.key,
                    fingerprint,
                    options.signal,
                    options.peerPollIntervalMs ?? this.peerPollIntervalMs,
                    options.leaseTtlMs ?? this.leaseTtlMs
                );
            }

            if (decision.type === 'completed') {
                return cloneJson(decision.result) as Result;
            }
            if (decision.type === 'conflict') {
                throw new FeedbackParameterMismatchError(options.key, decision.expectedFingerprint, decision.actualFingerprint);
            }

            return this.runHandler(options, fingerprint, decision.attempt, decision.steps);
        }, options.signal);
    }

    private async claim(key: string, fingerprint: string, leaseTtlMs: number): Promise<ClaimDecision> {
        return this.ledger.transaction(async ({ events, append }) => {
            const state = reduceFeedbackEvents(events).get(key);
            const now = this.clock.now();

            if (state !== undefined) {
                if (state.fingerprint !== fingerprint) {
                    return { type: 'conflict', expectedFingerprint: state.fingerprint, actualFingerprint: fingerprint };
                }
                if (state.status === 'succeeded' && state.result !== undefined) {
                    return { type: 'completed', result: state.result };
                }
                if (state.status === 'running' && state.leaseExpiresAt > now && state.ownerId !== this.ownerId) {
                    return { type: 'peer', state };
                }

                await (state.status === 'running'
                    ? append({
                          kind: 'resumed',
                          key,
                          fingerprint,
                          attempt: state.attempt,
                          ownerId: this.ownerId,
                          pid: process.pid,
                          leaseExpiresAt: now + leaseTtlMs
                      })
                    : append({
                          kind: 'started',
                          key,
                          fingerprint,
                          attempt: state.attempt + 1,
                          ownerId: this.ownerId,
                          pid: process.pid,
                          leaseExpiresAt: now + leaseTtlMs
                      }));
                return { type: 'claimed', attempt: state.status === 'running' ? state.attempt : state.attempt + 1, steps: state.steps };
            }

            await append({
                kind: 'started',
                key,
                fingerprint,
                attempt: 1,
                ownerId: this.ownerId,
                pid: process.pid,
                leaseExpiresAt: now + leaseTtlMs
            });
            return { type: 'claimed', attempt: 1, steps: {} };
        });
    }

    private async waitForPeerOrReclaim(
        peerState: FeedbackKeyState,
        key: string,
        fingerprint: string,
        signal: AbortSignal | undefined,
        pollIntervalMs: number,
        leaseTtlMs: number
    ): Promise<ClaimDecision> {
        while (true) {
            await delay(pollIntervalMs, signal);
            const current = reduceFeedbackEvents(await this.ledger.readFromDisk()).get(key);
            if (current === undefined) {
                return this.claim(key, fingerprint, leaseTtlMs);
            }
            if (current.fingerprint !== fingerprint) {
                return { type: 'conflict', expectedFingerprint: current.fingerprint, actualFingerprint: fingerprint };
            }
            if (current.status === 'succeeded' && current.result !== undefined) {
                return { type: 'completed', result: current.result };
            }
            if (current.status === 'failed' && current.error !== undefined) {
                throw new FeedbackPeerExecutionError(key, current.error);
            }
            if (current.status === 'running' && current.leaseExpiresAt <= this.clock.now()) {
                return this.claim(key, fingerprint, leaseTtlMs);
            }
        }
    }

    private async runHandler<Parameters, Result extends JsonValue>(
        options: FeedbackRunOptions<Parameters, Result>,
        fingerprint: string,
        attempt: number,
        initialSteps: Readonly<Record<string, FeedbackStepState>>
    ): Promise<Result> {
        const steps = new Map<string, FeedbackStepState>(Object.entries(initialSteps));
        const completedSteps: Record<string, FeedbackStepState> = Object.fromEntries(steps.entries());
        const stopHeartbeat = this.startHeartbeat(options.key, fingerprint, options.leaseTtlMs ?? this.leaseTtlMs);

        const context: FeedbackStepContext = {
            key: options.key,
            fingerprint,
            attempt,
            ownerId: this.ownerId,
            completedSteps,
            signal: options.signal,
            runStep: async <StepResult extends JsonValue>(
                stepId: string,
                operation: () => Promise<StepResult> | StepResult
            ): Promise<StepResult> => {
                if (typeof stepId !== 'string' || stepId.trim().length === 0) {
                    throw new TypeError('Feedback step id must be a non-empty string');
                }
                const completed = steps.get(stepId);
                if (completed !== undefined) {
                    return cloneJson(completed.result) as StepResult;
                }

                const result = await operation();
                const completedAt = this.clock.now();
                await this.ledger.append({
                    kind: 'step-completed',
                    key: options.key,
                    fingerprint,
                    stepId,
                    result,
                    completedAt
                });
                const stepState: FeedbackStepState = { stepId, result, completedAt };
                steps.set(stepId, stepState);
                completedSteps[stepId] = stepState;
                return cloneJson(result);
            }
        };

        try {
            const result = await options.handler(options.params, context);
            const completedAt = this.clock.now();
            await this.ledger.append({
                kind: 'succeeded',
                key: options.key,
                fingerprint,
                result,
                completedAt
            });
            return cloneJson(result);
        } catch (error) {
            const serialized: SerializedFeedbackError = serializeError(error);
            await this.ledger
                .append({
                    kind: 'failed',
                    key: options.key,
                    fingerprint,
                    error: serialized,
                    failedAt: this.clock.now()
                })
                .catch((appendError: unknown) => {
                    this.logger?.warn('Failed to persist feedback failure record', appendError);
                });
            throw toError(error);
        } finally {
            stopHeartbeat();
        }
    }

    private startHeartbeat(key: string, fingerprint: string, leaseTtlMs: number): () => void {
        const intervalMs = Math.max(100, Math.floor(leaseTtlMs / 3));
        const timer = setInterval(() => {
            void this.ledger
                .append({
                    kind: 'heartbeat',
                    key,
                    fingerprint,
                    ownerId: this.ownerId,
                    leaseExpiresAt: this.clock.now() + leaseTtlMs
                })
                .catch((error: unknown) => {
                    this.logger?.warn('Failed to renew feedback lease', error);
                });
        }, intervalMs);
        timer.unref?.();
        return () => clearInterval(timer);
    }
}
