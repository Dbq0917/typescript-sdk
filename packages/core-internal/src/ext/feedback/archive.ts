import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { FeedbackArchiveIntegrityError, FeedbackLockTimeoutError } from './errors';
import type { FeedbackEventPayload, SignedFeedbackEvent } from './events';
import { FEEDBACK_LEDGER_FORMAT, FEEDBACK_LEDGER_VERSION } from './events';
import { canonicalJson } from './fingerprint';
import type { FeedbackClock } from './types';
import { SYSTEM_FEEDBACK_CLOCK } from './types';

export interface FeedbackLedgerOptions {
    /** Directory containing the append-only archive and its lock/key files. */
    readonly directory: string;
    /** Archive file name. Defaults to `feedback-ledger.jsonl`. */
    readonly fileName?: string;
    /** HMAC secret. When omitted, a shared key file is created in `directory`. */
    readonly secret?: string | Buffer;
    /** Key file name when `secret` is omitted. Defaults to `feedback-ledger.key`. */
    readonly keyFileName?: string;
    /** Maximum wait for the cooperative cross-process lock. Defaults to 10_000 ms. */
    readonly lockWaitMs?: number;
    /** Age after which a lock from a killed process may be stolen. Defaults to 10_000 ms. */
    readonly lockStaleMs?: number;
    readonly clock?: FeedbackClock;
}

interface LockOwner {
    readonly token: string;
    readonly pid: number;
    readonly createdAt: number;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
    return typeof error === 'object' && error !== null && 'code' in error;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Append-only, HMAC-chained JSONL archive. Every line is signed and linked to
 * the previous MAC, so a one-character edit, deleted line, or reordered event
 * is rejected on the next load.
 */
export class FeedbackLedger {
    readonly directory: string;
    readonly archivePath: string;

    private readonly keyFilePath: string;
    private readonly lockPath: string;
    private readonly secret: string | Buffer | undefined;
    private readonly lockWaitMs: number;
    private readonly lockStaleMs: number;
    private readonly clock: FeedbackClock;
    private key: Buffer | undefined;
    private events: SignedFeedbackEvent[] = [];
    private readonly readyPromise: Promise<void>;

    constructor(options: FeedbackLedgerOptions) {
        this.directory = path.resolve(options.directory);
        this.archivePath = path.join(this.directory, options.fileName ?? 'feedback-ledger.jsonl');
        this.keyFilePath = path.join(this.directory, options.keyFileName ?? 'feedback-ledger.key');
        this.lockPath = `${this.archivePath}.lock`;
        this.secret = options.secret;
        this.lockWaitMs = options.lockWaitMs ?? 10_000;
        this.lockStaleMs = options.lockStaleMs ?? 10_000;
        this.clock = options.clock ?? SYSTEM_FEEDBACK_CLOCK;
        this.readyPromise = this.initialize();
    }

    async ready(): Promise<void> {
        await this.readyPromise;
    }

    getEvents(): readonly SignedFeedbackEvent[] {
        return this.events;
    }

    async append(payload: FeedbackEventPayload): Promise<SignedFeedbackEvent> {
        return this.transaction(({ append: appendEvent }) => appendEvent(payload));
    }

    /**
     * Run a state decision and optional append while holding the archive lock.
     * The callback receives the freshly verified event log and an append helper
     * that preserves the HMAC chain.
     */
    async transaction<T>(
        operation: (context: {
            readonly events: readonly SignedFeedbackEvent[];
            append: (payload: FeedbackEventPayload) => Promise<SignedFeedbackEvent>;
        }) => Promise<T>
    ): Promise<T> {
        await this.ready();
        return this.withLock(async () => {
            await this.loadFromDisk();
            return operation({ events: this.events, append: payload => this.appendEventWithinLock(payload) });
        });
    }

    private async appendEventWithinLock(payload: FeedbackEventPayload): Promise<SignedFeedbackEvent> {
        const previous = this.events.at(-1);
        const unsigned: Omit<SignedFeedbackEvent, 'mac'> = {
            format: FEEDBACK_LEDGER_FORMAT,
            version: FEEDBACK_LEDGER_VERSION,
            seq: this.events.length + 1,
            prevMac: previous?.mac ?? null,
            timestamp: this.clock.now(),
            payload
        };
        const event: SignedFeedbackEvent = { ...unsigned, mac: this.computeMac(unsigned) };
        await appendFile(this.archivePath, `${JSON.stringify(event)}\n`, { encoding: 'utf8', flag: 'a' });
        this.events = [...this.events, event];
        return event;
    }

    async readFromDisk(): Promise<readonly SignedFeedbackEvent[]> {
        await this.ready();
        return this.withLock(async () => {
            await this.loadFromDisk();
            return this.events;
        });
    }

    async withLock<T>(operation: () => Promise<T>): Promise<T> {
        const token = await this.acquireLock();
        try {
            return await operation();
        } finally {
            await this.releaseLock(token);
        }
    }

    private async initialize(): Promise<void> {
        await mkdir(this.directory, { recursive: true });
        await this.ensureKey();
        await this.loadFromDisk();
    }

    private async ensureKey(): Promise<Buffer> {
        if (this.key !== undefined) {
            return this.key;
        }
        if (this.secret !== undefined) {
            this.key = Buffer.isBuffer(this.secret) ? this.secret : Buffer.from(this.secret, 'utf8');
            return this.key;
        }

        try {
            const encoded = await readFile(this.keyFilePath, 'utf8');
            this.key = Buffer.from(encoded.trim(), 'hex');
            if (this.key.length !== 32) {
                throw new Error('Feedback ledger key must contain 32 bytes encoded as hexadecimal');
            }
            return this.key;
        } catch (error) {
            if (!isNodeError(error) || error.code !== 'ENOENT') {
                throw error;
            }
        }

        const generated = randomBytes(32);
        try {
            await writeFile(this.keyFilePath, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        } catch (error) {
            if (!isNodeError(error) || error.code !== 'EEXIST') {
                throw error;
            }
            const encoded = await readFile(this.keyFilePath, 'utf8');
            this.key = Buffer.from(encoded.trim(), 'hex');
            return this.key;
        }
        this.key = generated;
        return this.key;
    }

    private computeMac(event: Omit<SignedFeedbackEvent, 'mac'>): string {
        const key = this.key ?? Buffer.alloc(0);
        return createHmac('sha256', key).update(canonicalJson(event), 'utf8').digest('hex');
    }

    private async loadFromDisk(): Promise<void> {
        let raw: string;
        try {
            raw = await readFile(this.archivePath, 'utf8');
        } catch (error) {
            if (isNodeError(error) && error.code === 'ENOENT') {
                this.events = [];
                return;
            }
            throw error;
        }

        const lines = raw.split(/\r?\n/);
        const loaded: SignedFeedbackEvent[] = [];
        let expectedSequence = 1;
        let previousMac: string | null = null;

        for (const [index, line] of lines.entries()) {
            if (line === undefined || line.trim().length === 0) {
                continue;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(line);
            } catch (error) {
                throw new FeedbackArchiveIntegrityError(this.archivePath, `line is not valid JSON: ${String(error)}`, index + 1, {
                    cause: error
                });
            }

            const event = parsed as Partial<SignedFeedbackEvent>;
            if (
                event.format !== FEEDBACK_LEDGER_FORMAT ||
                event.version !== FEEDBACK_LEDGER_VERSION ||
                typeof event.seq !== 'number' ||
                (event.prevMac !== null && typeof event.prevMac !== 'string') ||
                typeof event.timestamp !== 'number' ||
                typeof event.mac !== 'string' ||
                event.payload === undefined
            ) {
                throw new FeedbackArchiveIntegrityError(this.archivePath, 'envelope has an unsupported or missing field', index + 1);
            }

            if (event.seq !== expectedSequence) {
                throw new FeedbackArchiveIntegrityError(
                    this.archivePath,
                    `expected sequence ${expectedSequence} but found ${event.seq}`,
                    index + 1
                );
            }
            if (event.prevMac !== previousMac) {
                throw new FeedbackArchiveIntegrityError(this.archivePath, 'event chain link does not match the previous MAC', index + 1);
            }

            const unsigned: Omit<SignedFeedbackEvent, 'mac'> = {
                format: event.format,
                version: event.version,
                seq: event.seq,
                prevMac: event.prevMac,
                timestamp: event.timestamp,
                payload: event.payload as FeedbackEventPayload
            };
            const expectedMac = this.computeMac(unsigned);
            const actualMac = Buffer.from(event.mac, 'hex');
            const expectedBuffer = Buffer.from(expectedMac, 'hex');
            if (actualMac.length !== expectedBuffer.length || !timingSafeEqual(actualMac, expectedBuffer)) {
                throw new FeedbackArchiveIntegrityError(this.archivePath, 'HMAC verification failed', index + 1);
            }

            loaded.push(event as SignedFeedbackEvent);
            previousMac = event.mac;
            expectedSequence += 1;
        }

        this.events = loaded;
    }

    private async acquireLock(): Promise<string> {
        const token = this.clock.randomId();
        const ownerPath = path.join(this.lockPath, 'owner.json');
        const deadline = this.clock.now() + this.lockWaitMs;

        while (true) {
            try {
                await mkdir(this.lockPath, { recursive: false });
                await writeFile(ownerPath, JSON.stringify({ token, pid: process.pid, createdAt: this.clock.now() } satisfies LockOwner), {
                    encoding: 'utf8',
                    mode: 0o600,
                    flag: 'wx'
                });
                return token;
            } catch (error) {
                if (!isNodeError(error) || error.code !== 'EEXIST') {
                    throw error;
                }

                let owner: LockOwner | undefined;
                try {
                    owner = JSON.parse(await readFile(ownerPath, 'utf8')) as LockOwner;
                } catch {
                    owner = undefined;
                }

                if (owner !== undefined && this.clock.now() - owner.createdAt >= this.lockStaleMs) {
                    await rm(this.lockPath, { recursive: true, force: true });
                    continue;
                }

                if (this.clock.now() >= deadline) {
                    throw new FeedbackLockTimeoutError(this.lockPath, this.lockWaitMs);
                }
                await sleep(25);
            }
        }
    }

    private async releaseLock(token: string): Promise<void> {
        try {
            const owner = JSON.parse(await readFile(path.join(this.lockPath, 'owner.json'), 'utf8')) as LockOwner;
            if (owner.token === token) {
                await rm(this.lockPath, { recursive: true, force: true });
            }
        } catch {
            // The lock may already have been stolen and removed by a recovery pass.
        }
    }
}
