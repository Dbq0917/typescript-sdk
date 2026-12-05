/** Errors raised by the durable feedback idempotency layer. */

export class FeedbackError extends Error {
    readonly code: string;

    constructor(message: string, code = 'FEEDBACK_ERROR', options?: ErrorOptions) {
        super(message, options);
        this.name = 'FeedbackError';
        this.code = code;
    }
}

/** The same idempotency key was reused with a different request fingerprint. */
export class FeedbackParameterMismatchError extends FeedbackError {
    readonly key: string;
    readonly expectedFingerprint: string;
    readonly actualFingerprint: string;

    constructor(key: string, expectedFingerprint: string, actualFingerprint: string) {
        super(
            `Idempotency key "${key}" was already recorded with parameters ${expectedFingerprint}; ` +
                `the new parameters hash to ${actualFingerprint}. Reusing a key with different parameters is not allowed.`,
            'FEEDBACK_PARAMETER_MISMATCH'
        );
        this.name = 'FeedbackParameterMismatchError';
        this.key = key;
        this.expectedFingerprint = expectedFingerprint;
        this.actualFingerprint = actualFingerprint;
    }
}

/** Archive bytes failed authentication, chain verification, or JSON parsing. */
export class FeedbackArchiveIntegrityError extends FeedbackError {
    readonly archivePath: string;
    readonly line?: number;

    constructor(archivePath: string, reason: string, line?: number, options?: ErrorOptions) {
        const location = line === undefined ? '' : ` at line ${line}`;
        super(`Feedback archive ${archivePath} failed integrity verification${location}: ${reason}`, 'FEEDBACK_ARCHIVE_TAMPERED', options);
        this.name = 'FeedbackArchiveIntegrityError';
        this.archivePath = archivePath;
        this.line = line;
    }
}

/** A cross-process lock could not be acquired before its wait deadline. */
export class FeedbackLockTimeoutError extends FeedbackError {
    readonly lockPath: string;

    constructor(lockPath: string, waitMs: number) {
        super(`Timed out after ${waitMs} ms waiting for feedback archive lock ${lockPath}`, 'FEEDBACK_LOCK_TIMEOUT');
        this.name = 'FeedbackLockTimeoutError';
        this.lockPath = lockPath;
    }
}

/** The in-process queue is full and a new caller cannot wait. */
export class FeedbackQueueFullError extends FeedbackError {
    constructor(limit: number) {
        super(`Feedback queue is full: ${limit} waiters already queued`, 'FEEDBACK_QUEUE_FULL');
        this.name = 'FeedbackQueueFullError';
    }
}

/** A concurrent owner finished with an error; the waiting duplicate receives it. */
export class FeedbackPeerExecutionError extends FeedbackError {
    readonly key: string;
    readonly causeError?: unknown;

    constructor(key: string, error: SerializedFeedbackError) {
        super(`A concurrent run for feedback key "${key}" failed: ${error.message}`, 'FEEDBACK_PEER_EXECUTION_FAILED');
        this.name = 'FeedbackPeerExecutionError';
        this.key = key;
        this.causeError = error;
    }
}

export interface SerializedFeedbackError {
    name: string;
    message: string;
    code?: string;
}

export function serializeError(error: unknown): SerializedFeedbackError {
    if (error instanceof Error) {
        const code = (error as { code?: unknown }).code;
        return {
            name: error.name || 'Error',
            message: error.message || String(error),
            ...(typeof code === 'string' ? { code } : {})
        };
    }
    if (typeof error === 'string') {
        return { name: 'Error', message: error };
    }
    let message: string;
    try {
        message = JSON.stringify(error);
    } catch {
        message = String(error);
    }
    return { name: 'Error', message };
}

export function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown feedback execution error');
}
