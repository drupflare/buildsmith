import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryHost } from '../../src/hosts/memory';
import { putBytes, readBytes } from '../../src/storage/cas';
import { createMemoryTreeStore } from '../../src/storage/manifest';

const enc = new TextEncoder();

describe('memory host', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('wires a working blob store and a credential provider that holds nothing', async () => {
		const host = createMemoryHost();
		const digest = await putBytes(host.blobs, enc.encode('x'));
		expect(await readBytes(host.blobs, digest)).toEqual(enc.encode('x'));
		expect(await host.credentials.lease({ host: 'example.test', purpose: 'read' })).toBeNull();
	});

	it('forwards fetch to the global fetch when it is called', async () => {
		const spy = vi.fn(async (_url: string) => new Response('ok'));
		vi.stubGlobal('fetch', spy);
		const host = createMemoryHost();
		const res = await host.fetch('https://example.test/a');
		expect(spy.mock.calls[0]?.[0]).toBe('https://example.test/a');
		expect(await res.text()).toBe('ok');
	});

	it('uses the overrides it is given', () => {
		const trees = createMemoryTreeStore();
		const credentials = { lease: async () => ({ scheme: 'bearer' as const, value: 't' }) };
		const host = createMemoryHost({ trees, credentials });
		expect(host.trees).toBe(trees);
		expect(host.credentials).toBe(credentials);
	});
});
