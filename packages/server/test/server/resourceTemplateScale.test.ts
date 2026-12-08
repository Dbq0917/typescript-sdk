import type { JSONRPCRequest } from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { invoke } from '../../src/server/invoke';
import { McpServer, ResourceTemplate } from '../../src/server/mcp';
import type { ResourceTemplateIndex } from '../../src/server/resourceTemplateIndex';

const TEMPLATE_COUNT = 1800;
const LEGACY = { classification: { era: 'legacy' as const } };

function percentile(samples: number[], p: number): number {
    const sorted = [...samples].toSorted((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function measure(iterations: number, fn: () => void | Promise<void>): Promise<{ avg: number; p95: number }> {
    for (let i = 0; i < 100; i++) await fn();
    const samples: number[] = [];
    for (let i = 0; i < iterations; i++) {
        const start = performance.now();
        await fn();
        samples.push(performance.now() - start);
    }
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    return { avg, p95: percentile(samples, 95) };
}

describe('resource template scale (1800 templates)', () => {
    it('keeps read, completion and listing work bounded and measures retained memory', async () => {
        const server = new McpServer({ name: 'scale', version: '1' });

        globalThis.gc?.();
        const heapBefore = process.memoryUsage().heapUsed;
        const registerStart = performance.now();
        for (let i = 0; i < TEMPLATE_COUNT; i++) {
            const group = i % 30;
            server.registerResource(
                `tpl-${i}`,
                new ResourceTemplate(`test://group-${group}/resource-${i}/{id}`, {
                    list: undefined,
                    complete: { id: () => ['a', 'b'] }
                }),
                {},
                async uri => ({ contents: [{ uri: uri.href, text: `content-${i}` }] })
            );
        }
        const registerTotal = performance.now() - registerStart;
        globalThis.gc?.();
        const retainedBytes = process.memoryUsage().heapUsed - heapBefore;

        const index = (server as unknown as { _resourceTemplateIndex: ResourceTemplateIndex })._resourceTemplateIndex;
        const order = (server as unknown as { _resourceTemplateOrder: unknown[] })._resourceTemplateOrder;
        const target = TEMPLATE_COUNT - 7;
        const uri = `test://group-${target % 30}/resource-${target}/xyz`;
        const refUri = `test://group-${target % 30}/resource-${target}/{id}`;
        const readRequest: JSONRPCRequest = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } };

        const read = await measure(500, async () => {
            await invoke(server, readRequest, LEGACY);
        });
        const completion = await measure(500, async () => {
            await invoke(
                server,
                {
                    jsonrpc: '2.0',
                    id: 2,
                    method: 'completion/complete',
                    params: { ref: { type: 'ref/resource', uri: refUri }, argument: { name: 'id', value: '' } }
                },
                LEGACY
            );
        });
        const list = await measure(1000, () => {
            order.map(entry => {
                const template = entry as { _name: string; resourceTemplate: ResourceTemplate };
                return { name: template._name, uriTemplate: template.resourceTemplate.uriTemplate.toString() };
            });
        });

        // Structural guarantees independent of machine speed: candidate count
        // tracks prefix depth, not the 1800-entry registry.
        expect(index.candidatesFor(uri).length).toBeLessThan(100);
        expect(order).toHaveLength(TEMPLATE_COUNT);
        expect(index.findByUriTemplate(refUri)?._name).toBe(`tpl-${target}`);

        console.log(
            [
                `templates=${TEMPLATE_COUNT}`,
                `register per=${(registerTotal / TEMPLATE_COUNT).toFixed(4)}ms`,
                `read avg=${read.avg.toFixed(4)}ms p95=${read.p95.toFixed(4)}ms`,
                `completion avg=${completion.avg.toFixed(4)}ms`,
                `list avg=${list.avg.toFixed(4)}ms`,
                `retained=${(retainedBytes / 1024 / 1024).toFixed(2)}MB`
            ].join(' | ')
        );
    });
});
