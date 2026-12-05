import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { DiskAssemblyStore, listStoredDocuments } from '../../../src/ext/knowledge/node/diskStore';
import { RecordStatus } from '../../../src/ext/knowledge/types';

describe('DiskAssemblyStore — persistent shared assembly store', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'assembly-cache-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('records survive a fresh store instance (restart keeps the first hit off the library)', async () => {
        const first = new DiskAssemblyStore(dir);
        const written = await first.write(
            'doc-1',
            {
                status: RecordStatus.Ready,
                sourceRevision: 'r1',
                baseRevision: 'r1',
                context: ['A'],
                pendingChanges: []
            },
            0
        );
        expect(written.ok).toBe(true);

        // A brand-new instance models a process restart over the same folder.
        const restarted = new DiskAssemblyStore(dir);
        const record = await restarted.read('doc-1');
        expect(record?.status).toBe(RecordStatus.Ready);
        expect(record?.context).toEqual(['A']);
        expect(record?.generation).toBe(1);
    });

    test('compare-and-swap rejects a write whose expected generation is stale', async () => {
        const store = new DiskAssemblyStore(dir);
        await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r1', context: ['A'] }, 0);

        const lost = await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r2', context: ['B'] }, 0);
        expect(lost.ok).toBe(false);
        if (!lost.ok) expect(lost.current?.generation).toBe(1);

        const won = await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r2', context: ['B'] }, 1);
        expect(won.ok).toBe(true);
        expect((await store.read('doc-1'))?.context).toEqual(['B']);
    });

    test('a truncated/interrupted file is treated as absent and rebuilt, not fatal', async () => {
        const store = new DiskAssemblyStore(dir);
        await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r1', context: ['A'] }, 0);

        // Simulate a crash mid-write leaving a half-written file.
        const file = path.join(dir, 'doc-1.assembly.json');
        await writeFile(file, '{"version":1,"generation":3,"record":{"status":"ready",', 'utf8');
        expect(await store.read('doc-1')).toBeUndefined();

        const rebuilt = await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r1', context: ['A'] }, 0);
        expect(rebuilt.ok).toBe(true);
        expect((await store.read('doc-1'))?.context).toEqual(['A']);
    });

    test('a legacy flat file format is recognised and migrated on read', async () => {
        const file = path.join(dir, 'doc-legacy.assembly.json');
        // Old shape: no envelope/version, flat field names (gen/rev/data).
        await writeFile(file, JSON.stringify({ gen: 7, rev: 'r9', status: 'ready', data: { hello: 'world' }, changes: [] }), 'utf8');

        const record = await new DiskAssemblyStore(dir).read('doc-legacy');
        expect(record?.generation).toBe(7);
        expect(record?.sourceRevision).toBe('r9');
        expect(record?.status).toBe(RecordStatus.Ready);
        expect(record?.context).toEqual({ hello: 'world' });
    });

    test('unknown legacy status maps to the building (crash) state', async () => {
        const file = path.join(dir, 'doc-old.assembly.json');
        await writeFile(file, JSON.stringify({ gen: 1, rev: 'r1', status: 'partial' }), 'utf8');
        const record = await new DiskAssemblyStore(dir).read('doc-old');
        expect(record?.status).toBe(RecordStatus.Building);
    });

    test('writes are atomic: no truncated target is ever left in place', async () => {
        const store = new DiskAssemblyStore(dir);
        await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r1', context: ['A'] }, 0);
        await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r2', context: ['B'] }, 1);

        const onDisk = JSON.parse(await readFile(path.join(dir, 'doc-1.assembly.json'), 'utf8'));
        expect(onDisk.record.context).toEqual(['B']);
        // The temp file is renamed away rather than left beside the target.
        const leftovers = (await listStoredDocuments(dir)).length;
        expect(leftovers).toBe(1);
    });

    test('listStoredDocuments enumerates only document files', async () => {
        const store = new DiskAssemblyStore(dir);
        await store.write('doc-1', { status: RecordStatus.Ready, sourceRevision: 'r1', context: [] }, 0);
        await store.write('doc-2', { status: RecordStatus.Ready, sourceRevision: 'r1', context: [] }, 0);
        const ids = await listStoredDocuments(dir);
        expect([...ids].sort()).toEqual(['doc-1', 'doc-2']);
    });

    test('reading a missing document returns undefined', async () => {
        expect(await new DiskAssemblyStore(dir).read('nope')).toBeUndefined();
    });
});
