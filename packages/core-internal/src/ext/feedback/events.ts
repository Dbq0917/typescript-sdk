import type { SerializedFeedbackError } from './errors';
import type { FeedbackKeyState, JsonValue } from './types';

export const FEEDBACK_LEDGER_FORMAT = 'feedback-idempotency-ledger';
export const FEEDBACK_LEDGER_VERSION = 1;

export type FeedbackEventKind = 'started' | 'resumed' | 'heartbeat' | 'step-completed' | 'succeeded' | 'failed';

export interface FeedbackEventPayloadBase {
    readonly kind: FeedbackEventKind;
    readonly key: string;
    readonly fingerprint: string;
}

export interface FeedbackStartedPayload extends FeedbackEventPayloadBase {
    readonly kind: 'started';
    readonly attempt: number;
    readonly ownerId: string;
    readonly pid: number;
    readonly leaseExpiresAt: number;
}

export interface FeedbackResumedPayload extends FeedbackEventPayloadBase {
    readonly kind: 'resumed';
    readonly attempt: number;
    readonly ownerId: string;
    readonly pid: number;
    readonly leaseExpiresAt: number;
}

export interface FeedbackHeartbeatPayload extends FeedbackEventPayloadBase {
    readonly kind: 'heartbeat';
    readonly ownerId: string;
    readonly leaseExpiresAt: number;
}

export interface FeedbackStepCompletedPayload extends FeedbackEventPayloadBase {
    readonly kind: 'step-completed';
    readonly stepId: string;
    readonly result: JsonValue;
    readonly completedAt: number;
}

export interface FeedbackSucceededPayload extends FeedbackEventPayloadBase {
    readonly kind: 'succeeded';
    readonly result: JsonValue;
    readonly completedAt: number;
}

export interface FeedbackFailedPayload extends FeedbackEventPayloadBase {
    readonly kind: 'failed';
    readonly error: SerializedFeedbackError;
    readonly failedAt: number;
}

export type FeedbackEventPayload =
    | FeedbackStartedPayload
    | FeedbackResumedPayload
    | FeedbackHeartbeatPayload
    | FeedbackStepCompletedPayload
    | FeedbackSucceededPayload
    | FeedbackFailedPayload;

export interface SignedFeedbackEvent {
    readonly format: typeof FEEDBACK_LEDGER_FORMAT;
    readonly version: typeof FEEDBACK_LEDGER_VERSION;
    readonly seq: number;
    readonly prevMac: string | null;
    readonly timestamp: number;
    readonly payload: FeedbackEventPayload;
    readonly mac: string;
}

function keyStateFromStarted(event: SignedFeedbackEvent, payload: FeedbackStartedPayload | FeedbackResumedPayload): FeedbackKeyState {
    return {
        key: payload.key,
        fingerprint: payload.fingerprint,
        status: 'running',
        attempt: payload.attempt,
        ownerId: payload.ownerId,
        pid: payload.pid,
        startedAt: event.timestamp,
        leaseExpiresAt: payload.leaseExpiresAt,
        updatedAt: event.timestamp,
        steps: {}
    };
}

/** Fold the signed append-only event log into the latest state per idempotency key. */
export function reduceFeedbackEvents(events: readonly SignedFeedbackEvent[]): Map<string, FeedbackKeyState> {
    const records = new Map<string, FeedbackKeyState>();

    for (const event of events) {
        const payload = event.payload;
        const current = records.get(payload.key);

        if (payload.kind === 'started' || payload.kind === 'resumed') {
            const previousState = records.get(payload.key);
            const nextState = keyStateFromStarted(event, payload);
            records.set(payload.key, {
                ...nextState,
                attempt: payload.attempt,
                steps: previousState?.fingerprint === payload.fingerprint ? previousState.steps : {}
            });
            continue;
        }

        if (current === undefined || current.fingerprint !== payload.fingerprint) {
            continue;
        }

        if (payload.kind === 'heartbeat') {
            records.set(payload.key, {
                ...current,
                leaseExpiresAt: payload.leaseExpiresAt,
                updatedAt: event.timestamp
            });
            continue;
        }

        if (payload.kind === 'step-completed') {
            records.set(payload.key, {
                ...current,
                status: 'running',
                updatedAt: event.timestamp,
                steps: {
                    ...current.steps,
                    [payload.stepId]: {
                        stepId: payload.stepId,
                        result: payload.result,
                        completedAt: payload.completedAt
                    }
                }
            });
            continue;
        }

        if (payload.kind === 'succeeded') {
            records.set(payload.key, {
                ...current,
                status: 'succeeded',
                result: payload.result,
                completedAt: payload.completedAt,
                updatedAt: event.timestamp
            });
            continue;
        }

        records.set(payload.key, {
            ...current,
            status: 'failed',
            error: payload.error,
            completedAt: payload.failedAt,
            updatedAt: event.timestamp
        });
    }

    return records;
}
