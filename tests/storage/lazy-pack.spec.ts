import { inflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { createMemoryHost } from '../../src/hosts/memory';
import { lazyPack } from '../../src/storage/lazy-pack';
import { makeTree } from '../utils/tree';

const random = () => crypto.getRandomValues(new Uint8Array(64));

describe('lazyPack', () => {
	it('writes each file as its own member, readable from its offset', async () => {
		const host = createMemoryHost();
		const code = '<?php\n'.padEnd(4000, 'return 1;\n');
		const noise = random();
		const { manifest } = await makeTree(host, { 'core/a.php': code, 'core/b.bin': noise });
		const { blob, index } = await lazyPack(manifest, host.blobs);
		const read = (path: string) => {
			const entry = index.find((e) => e.p === path)!;
			const member = blob.subarray(entry.o, entry.o + entry.c);
			return entry.s ? member : inflateSync(member, { out: new Uint8Array(entry.l) });
		};
		expect(new TextDecoder().decode(read('core/a.php'))).toBe(code);
		expect(read('core/b.bin')).toEqual(noise);
		// compression that does not help is skipped, and marked so the reader does not inflate
		expect(index.find((e) => e.p === 'core/b.bin')).toMatchObject({ s: 1, c: 64, l: 64 });
		expect(index.find((e) => e.p === 'core/a.php')!.s).toBeUndefined();
		expect(blob.byteLength).toBeLessThan(code.length);
	});

	it('leaves out what the filter refuses', async () => {
		const host = createMemoryHost();
		const { manifest } = await makeTree(host, { 'a.php': 'a', 'tests/b.php': 'b' });
		const { index } = await lazyPack(manifest, host.blobs, {
			include: (path) => !path.startsWith('tests/')
		});
		expect(index.map((e) => e.p)).toEqual(['a.php']);
	});
});
