import type { RegisteredResourceTemplate } from './mcp';

interface TrieNode {
    children?: Map<number, TrieNode>;
    /** Templates whose literal prefix ends at this node, in registration order. */
    entries: RegisteredResourceTemplate[];
}

/**
 * Read-side index over registered resource templates.
 *
 * Reads never scan every template: templates are bucketed by the literal prefix
 * of their URI template in a character trie, so a lookup walks the URI once
 * and tests only the buckets on its prefix chain. Entries inside and across
 * buckets stay ordered by a monotonic registration sequence number, which
 * preserves first-registration-wins matching.
 */
export class ResourceTemplateIndex {
    private readonly root: TrieNode = { entries: [] };
    private readonly byUriTemplate = new Map<string, RegisteredResourceTemplate[]>();
    private sequence = 0;

    add(entry: RegisteredResourceTemplate): number {
        if (entry._sequence === undefined) {
            entry._sequence = this.sequence++;
        }
        const id = entry._sequence;

        const node = this.nodeForPrefix(entry.resourceTemplate.uriTemplate.literalPrefix, true);
        node.entries.push(entry);

        const key = entry.resourceTemplate.uriTemplate.toString();
        const bucket = this.byUriTemplate.get(key);
        if (bucket) {
            bucket.push(entry);
        } else {
            this.byUriTemplate.set(key, [entry]);
        }
        return id;
    }

    remove(entry: RegisteredResourceTemplate): void {
        const node = this.nodeForPrefix(entry.resourceTemplate.uriTemplate.literalPrefix, false);
        if (node) {
            const index = node.entries.indexOf(entry);
            if (index !== -1) node.entries.splice(index, 1);
        }

        const key = entry.resourceTemplate.uriTemplate.toString();
        const bucket = this.byUriTemplate.get(key);
        if (bucket) {
            const index = bucket.indexOf(entry);
            if (index !== -1) bucket.splice(index, 1);
            if (bucket.length === 0) this.byUriTemplate.delete(key);
        }
    }

    /**
     * Returns the templates that can match `uri`, ordered by registration
     * sequence so the earliest registered match keeps first claim.
     */
    candidatesFor(uri: string): RegisteredResourceTemplate[] {
        const candidates: RegisteredResourceTemplate[] = [];
        let node: TrieNode | undefined = this.root;
        if (node.entries.length > 0) candidates.push(...node.entries);

        for (let i = 0; i < uri.length; i++) {
            node = node.children?.get(uri.codePointAt(i)!);
            if (!node) break;
            if (node.entries.length > 0) candidates.push(...node.entries);
        }

        candidates.sort(compareBySequence);
        return candidates;
    }

    findByUriTemplate(uriTemplate: string): RegisteredResourceTemplate | undefined {
        return this.byUriTemplate.get(uriTemplate)?.[0];
    }

    private nodeForPrefix(prefix: string, create: boolean): TrieNode {
        let node = this.root;
        for (let i = 0; i < prefix.length; i++) {
            const charCode = prefix.codePointAt(i)!;
            let child = node.children?.get(charCode);
            if (!child) {
                if (!create) return node;
                child = { entries: [] };
                (node.children ??= new Map()).set(charCode, child);
            }
            node = child;
        }
        return node;
    }
}

function compareBySequence(a: RegisteredResourceTemplate, b: RegisteredResourceTemplate): number {
    return a._sequence! - b._sequence!;
}
