export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type FeedbackRecordStatus = 'running' | 'succeeded' | 'failed';

export interface FeedbackStepState {
    readonly stepId: string;
    readonly result: JsonValue;
    readonly completedAt: number;
}

export interface FeedbackKeyState {
    readonly key: string;
    readonly fingerprint: string;
    readonly status: FeedbackRecordStatus;
    readonly attempt: number;
    readonly ownerId: string;
    readonly pid: number;
    readonly startedAt: number;
    readonly leaseExpiresAt: number;
    readonly updatedAt: number;
    readonly steps: Readonly<Record<string, FeedbackStepState>>;
    readonly result?: JsonValue;
    readonly error?: import('./errors').SerializedFeedbackError;
    readonly completedAt?: number;
}

export interface FeedbackLedgerSnapshot {
    readonly archivePath: string;
    readonly eventCount: number;
    readonly keys: readonly FeedbackKeyState[];
    readonly succeededCount: number;
    readonly runningCount: number;
    readonly failedCount: number;
}

export interface FeedbackOwner {
    readonly ownerId: string;
    readonly pid: number;
}

export interface FeedbackClock {
    now(): number;
    randomId(): string;
}

export const SYSTEM_FEEDBACK_CLOCK: FeedbackClock = {
    now(): number {
        return Date.now();
    },
    randomId(): string {
        return globalThis.crypto.randomUUID();
    }
};
