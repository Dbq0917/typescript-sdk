import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { AssemblyCache } from '../../../src/ext/knowledge/assemblyCache';
import type { DocumentAssembler, DocumentSource, SourceDelta, SourceRevision } from '../../../src/ext/knowledge/types';
import { DiskAssemblyStore } from '../../../src/ext/knowledge/node/diskStore';

class FixedSource implements DocumentSource {
    revision: SourceRevision = 'r1';
    revisionReads = 0;

    currentRevision(): SourceRevision {
        this.revisionReads += 1;
        return this.revision;
    }

    changesSince(): SourceDelta {
        return { revision: this.revision, changes: [] };
    }
}

class ListAssembler implements DocumentAssembler {
    runs = 0;
    assemble(): { context: string[]; changesApplied: [] } {
        this.runs += 1;
        return { context: ['persisted'], changesApplied: [] };
    }
}

describe('AssemblyCache + DiskAssemblyStore — restart and cross-instance', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'assembly-persist-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('the first read after a restart is served from disk, not reassembled', async () => {
        const source = new FixedSource();
        const assemblerA = new ListAssembler();
        const cacheA = new AssemblyCache(new DiskAssemblyStore(dir), source, assemblerA);
        const first = await cacheA.get('doc-1');
        expect(first.fromCache).toBe(false);

        // New process: fresh cache and assembler, same shared folder.
        const assemblerB = new ListAssembler();
        const cacheB = new AssemblyCache(new DiskAssemblyStore(dir), new FixedSource(), assemblerB);
        const afterRestart = await cacheB.get('doc-1');

        expect(afterRestart.fromCache).toBe(true);
        expect(afterRestart.context).toEqual(['persisted']);
        expect(assemblerB.runs).toBe(0);
    });

    test('two instances share updates through the on-disk generation', async () => {
        const source = new FixedSource();
        const assembler = new ListAssembler();
        const store = new DiskAssemblyStore(dir);
        const cacheA = new AssemblyCache(store, source, assembler);
        const cacheB = new AssemblyCache(new DiskAssemblyStore(dir), source, new ListAssembler());

        const a = await cacheA.get('doc-1');
        const b = await cacheB.get('doc-1');

        expect(a.generation).toBe(b.generation);
        expect(b.fromCache).toBe(true);
        expect(b.context).toEqual(a.context);
    });
});
