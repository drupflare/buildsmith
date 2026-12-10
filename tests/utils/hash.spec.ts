import { sha256 } from '@drupflare/buildsmith/utils/hash';
import { expect, it } from 'vitest';

it('hashes text and bytes identically', async () => {
	const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
	expect(await sha256('abc')).toBe(expected);
	expect(await sha256(new Uint8Array([97, 98, 99]))).toBe(expected);
});
