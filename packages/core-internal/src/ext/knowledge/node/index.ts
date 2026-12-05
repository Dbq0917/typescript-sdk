// @modelcontextprotocol/core-internal/ext/knowledge/node
//
// Node-only entry of the knowledge-assembly cache: the persistent disk
// adapter (atomic writes, cross-process locking, crash and legacy recovery).
// Everything runtime-neutral stays on `./ext/knowledge`.
export { DiskAssemblyStore, listStoredDocuments } from './diskStore';
