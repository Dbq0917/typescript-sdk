// @modelcontextprotocol/core-internal/ext/knowledge
//
// Runtime-neutral core of the shared knowledge-assembly cache: domain types,
// the store contract, an in-memory store and the cache itself. Kept off the
// root barrel so it stays opt-in; the Node-only persistent adapter lives on
// the `./ext/knowledge/node` subpath.
export type { AssemblyHit } from './assemblyCache';
export { AssemblyCache } from './assemblyCache';
export type { AssemblyStore } from './store';
export { InMemoryAssemblyStore } from './store';
export type {
    AssembledContext,
    AssemblyChange,
    AssemblyResult,
    DocumentAssembler,
    DocumentId,
    DocumentSource,
    Generation,
    SourceDelta,
    SourceRevision,
    StoredRecord
} from './types';
export { RecordStatus } from './types';
