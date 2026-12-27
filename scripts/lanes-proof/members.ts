import { sha256Hex } from '../../src/core/hash';

/** The fields of a lazy pack index that a member's content depends on. */
export interface MemberEntry {
	p: string;
	o: number;
	c: number;
	l: number;
	s?: 1;
}

/**
 * One digest over every member's inflated bytes, in index order. Two packs with the same digest
 * hold the same files, whatever deflate implementation wrote the compressed bytes.
 */
export async function memberDigest(
	blob: Uint8Array,
	index: readonly MemberEntry[]
): Promise<string> {
	const lines: string[] = [];
	for (const entry of index) {
		const member = blob.subarray(entry.o, entry.o + entry.c);
		const plain =
			entry.s === 1
				? member
				: new Uint8Array(
						await new Response(
							new Response(member as Uint8Array<ArrayBuffer>).body!.pipeThrough(
								new DecompressionStream('deflate-raw')
							)
						).arrayBuffer()
					);
		lines.push(`${entry.p} ${entry.l} ${plain.byteLength} ${sha256Hex(plain)}`);
	}
	return sha256Hex(lines.join('\n'));
}
