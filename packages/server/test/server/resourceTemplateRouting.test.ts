import type { JSONRPCRequest } from '@modelcontextprotocol/core-internal';
import { describe, expect, it } from 'vitest';

import { invoke } from '../../src/server/invoke';
import { McpServer, ResourceTemplate } from '../../src/server/mcp';
import type { ResourceTemplateIndex } from '../../src/server/resourceTemplateIndex';

const LEGACY = { classification: { era: 'legacy' as const } };

async function call(server: McpServer, method: string, params: Record<string, unknown>): Promise<unknown> {
    const request: JSONRPCRequest = { jsonrpc: '2.0', id: 1, method, params };
    const response = await invoke(server, request, LEGACY);
    const body = (await response.json()) as { result?: unknown; error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
    return body.result;
}

describe('resource template routing', () => {
    it('keeps first-registered-wins matching when templates share a literal prefix', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        server.registerResource('first', new ResourceTemplate('test://r/{id}', { list: undefined }), {}, async uri => ({
            contents: [{ uri: uri.href, text: 'first' }]
        }));
        server.registerResource('second', new ResourceTemplate('test://r/{id}', { list: undefined }), {}, async uri => ({
            contents: [{ uri: uri.href, text: 'second' }]
        }));

        const result = (await call(server, 'resources/read', { uri: 'test://r/42' })) as {
            contents: Array<{ text: string }>;
        };
        expect(result.contents[0]!.text).toBe('first');
    });

    it('routes by literal prefix so unrelated templates are never matched', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        server.registerResource('alpha', new ResourceTemplate('test://alpha/{id}', { list: undefined }), {}, async uri => ({
            contents: [{ uri: uri.href, text: 'alpha' }]
        }));
        server.registerResource('beta', new ResourceTemplate('test://beta/{id}', { list: undefined }), {}, async uri => ({
            contents: [{ uri: uri.href, text: 'beta' }]
        }));

        const result = (await call(server, 'resources/read', { uri: 'test://beta/7' })) as {
            contents: Array<{ text: string }>;
        };
        expect(result.contents[0]!.text).toBe('beta');
    });

    it('uses the replacement template on the next read after an in-place update', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        const registered = server.registerResource(
            'movable',
            new ResourceTemplate('test://old/{id}', { list: undefined }),
            {},
            async uri => ({ contents: [{ uri: uri.href, text: 'old' }] })
        );

        registered.update({
            template: new ResourceTemplate('test://new/{id}', { list: undefined }),
            callback: async uri => ({ contents: [{ uri: uri.href, text: 'new' }] })
        });

        await expect(call(server, 'resources/read', { uri: 'test://old/1' })).rejects.toThrow();
        const result = (await call(server, 'resources/read', { uri: 'test://new/1' })) as {
            contents: Array<{ text: string }>;
        };
        expect(result.contents[0]!.text).toBe('new');
    });

    it('completion resolves against the replacement template string after an update', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        const registered = server.registerResource(
            'completable',
            new ResourceTemplate('test://old/{id}', {
                list: undefined,
                complete: { id: () => ['old-value'] }
            }),
            {},
            async uri => ({ contents: [{ uri: uri.href, text: 'old' }] })
        );

        registered.update({
            template: new ResourceTemplate('test://new/{id}', {
                list: undefined,
                complete: { id: () => ['new-value'] }
            })
        });

        const result = (await call(server, 'completion/complete', {
            ref: { type: 'ref/resource', uri: 'test://new/{id}' },
            argument: { name: 'id', value: '' }
        })) as { completion: { values: string[] } };
        expect(result.completion.values).toEqual(['new-value']);

        await expect(
            call(server, 'completion/complete', {
                ref: { type: 'ref/resource', uri: 'test://old/{id}' },
                argument: { name: 'id', value: '' }
            })
        ).rejects.toThrow();
    });

    it('enables the completion capability when an in-place replacement introduces a completer', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        const registered = server.registerResource(
            'no-completer',
            new ResourceTemplate('test://plain/{id}', { list: undefined }),
            {},
            async uri => ({ contents: [{ uri: uri.href, text: 'plain' }] })
        );

        registered.update({
            template: new ResourceTemplate('test://plain/{id}', {
                list: undefined,
                complete: { id: () => ['one', 'two'] }
            })
        });

        const result = (await call(server, 'completion/complete', {
            ref: { type: 'ref/resource', uri: 'test://plain/{id}' },
            argument: { name: 'id', value: '' }
        })) as { completion: { values: string[] } };
        expect(result.completion.values).toEqual(['one', 'two']);
    });

    it('drops a removed template from reads, completion and listing', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        const registered = server.registerResource(
            'removable',
            new ResourceTemplate('test://r/{id}', { list: undefined }),
            {},
            async uri => ({ contents: [{ uri: uri.href, text: 'x' }] })
        );

        registered.remove();

        await expect(call(server, 'resources/read', { uri: 'test://r/1' })).rejects.toThrow();
        const list = (await call(server, 'resources/templates/list', {})) as {
            resourceTemplates: Array<{ name: string }>;
        };
        expect(list.resourceTemplates).toEqual([]);
    });

    it('re-adds a removed template to the index when it is renamed back into the registry', async () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        const registered = server.registerResource(
            'removable',
            new ResourceTemplate('test://r/{id}', { list: undefined }),
            {},
            async uri => ({ contents: [{ uri: uri.href, text: 'x' }] })
        );

        registered.remove();
        registered.update({ name: 'restored' });

        const result = (await call(server, 'resources/read', { uri: 'test://r/1' })) as {
            contents: Array<{ text: string }>;
        };
        expect(result.contents[0]!.text).toBe('x');
        const list = (await call(server, 'resources/templates/list', {})) as {
            resourceTemplates: Array<{ name: string }>;
        };
        expect(list.resourceTemplates.map(item => item.name)).toEqual(['restored']);
    });

    it('keeps read candidates bounded by prefix depth rather than template count at 1800 templates', () => {
        const server = new McpServer({ name: 'routing', version: '1' });
        for (let i = 0; i < 1800; i++) {
            const group = i % 30;
            server.registerResource(
                `tpl-${i}`,
                new ResourceTemplate(`test://group-${group}/resource-${i}/{id}`, { list: undefined }),
                {},
                async uri => ({ contents: [{ uri: uri.href, text: `${i}` }] })
            );
        }
        const index = (server as unknown as { _resourceTemplateIndex: ResourceTemplateIndex })._resourceTemplateIndex;
        const target = 1793;
        const candidates = index.candidatesFor(`test://group-${target % 30}/resource-${target}/xyz`);

        expect(candidates.length).toBeLessThan(100);
        expect(candidates.some(entry => entry._name === `tpl-${target}`)).toBe(true);
    });
});
