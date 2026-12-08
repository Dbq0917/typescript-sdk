import { describe, expect, it } from 'vitest';

import { McpServer, ResourceTemplate } from '../../src/server/mcp';
import { ResourceTemplateIndex } from '../../src/server/resourceTemplateIndex';

function register(server: McpServer, name: string, pattern: string, readCallback?: Parameters<McpServer['registerResource']>[3]) {
    return server.registerResource(
        name,
        new ResourceTemplate(pattern, { list: undefined }),
        {},
        readCallback ?? (async uri => ({ contents: [{ uri: uri.href, text: name }] }))
    );
}

describe('ResourceTemplateIndex', () => {
    it('returns only buckets on the literal prefix chain of the uri', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const alpha = register(server, 'alpha', 'test://alpha/{id}');
        const beta = register(server, 'beta', 'test://beta/{id}');
        const nested = register(server, 'nested', 'test://alpha/nested/{id}');
        index.add(alpha);
        index.add(beta);
        index.add(nested);

        const candidates = index.candidatesFor('test://alpha/nested/42').map(entry => entry._name);
        expect(candidates).toEqual(['alpha', 'nested']);
        expect(index.candidatesFor('test://beta/42').map(entry => entry._name)).toEqual(['beta']);
        expect(index.candidatesFor('other://x/1')).toEqual([]);
    });

    it('preserves registration order across prefix buckets for first claim', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const first = register(server, 'first', 'test://{+path}');
        const second = register(server, 'second', 'test://alpha/{id}');
        index.add(first);
        index.add(second);

        const candidates = index.candidatesFor('test://alpha/42');
        expect(candidates.map(entry => entry._name)).toEqual(['first', 'second']);
    });

    it('finds entries by their exact URI template string, including duplicates', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const one = register(server, 'one', 'test://r/{id}');
        const two = register(server, 'two', 'test://r/{id}');
        index.add(one);
        index.add(two);

        expect(index.findByUriTemplate('test://r/{id}')).toBe(one);
        expect(index.findByUriTemplate('test://missing/{id}')).toBeUndefined();
    });

    it('removes entries from trie buckets and the URI template map', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const one = register(server, 'one', 'test://r/{id}');
        const two = register(server, 'two', 'test://r/{id}');
        index.add(one);
        index.add(two);

        index.remove(one);
        expect(index.candidatesFor('test://r/1').map(entry => entry._name)).toEqual(['two']);
        expect(index.findByUriTemplate('test://r/{id}')).toBe(two);

        index.remove(two);
        expect(index.candidatesFor('test://r/1')).toEqual([]);
        expect(index.findByUriTemplate('test://r/{id}')).toBeUndefined();
    });

    it('supports remove-then-add re-indexing across literal prefixes', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const entry = register(server, 'entry', 'test://old/{id}');
        index.add(entry);

        index.remove(entry);
        expect(index.candidatesFor('test://old/1')).toEqual([]);
        expect(index.findByUriTemplate('test://old/{id}')).toBeUndefined();

        entry.update({ template: new ResourceTemplate('test://new/{id}', { list: undefined }) });
        index.add(entry);
        expect(index.candidatesFor('test://new/1').map(item => item._name)).toEqual(['entry']);
        expect(index.findByUriTemplate('test://new/{id}')).toBe(entry);
    });

    it('keeps the original registration sequence when an entry is re-added', () => {
        const server = new McpServer({ name: 'idx', version: '1' });
        const index = new ResourceTemplateIndex();
        const first = register(server, 'first', 'test://a/{id}');
        const second = register(server, 'second', 'test://b/{id}');
        index.add(first);
        index.add(second);
        const originalSequence = first._sequence;

        index.remove(first);
        index.add(first);

        expect(first._sequence).toBe(originalSequence);
        const candidates = index.candidatesFor('test://a/1');
        expect(candidates.map(entry => entry._name)).toEqual(['first']);
        expect(index.candidatesFor('test://b/1').map(entry => entry._name)).toEqual(['second']);
    });
});
