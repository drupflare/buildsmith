import type { Host } from '../../core/types';
import { createMemoryBlobStore } from '../../storage/cas';
import { createMemoryTreeStore } from '../../storage/manifest';

/**
 * A host kept in memory: blobs, trees, no credentials and the global fetch. Any part can be replaced
 * with `overrides`.
 */
export function createMemoryHost(overrides: Partial<Host> = {}): Host {
	return {
		// a wrapper, so host.fetch() does not pass the host object as `this`, which workers reject
		fetch: (input, init) => globalThis.fetch(input, init),
		blobs: createMemoryBlobStore(),
		trees: createMemoryTreeStore(),
		credentials: { lease: async () => null },
		...overrides
	};
}
