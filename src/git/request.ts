import { BuildsmithError } from '../core/errors';
import { delim, encodePacket, flush, joinPackets } from './pktline';

/** Most wants, or most haves, one request may carry. */
const MAX_OBJECTS = 10_000;
const OID = /^[0-9a-f]{40}$/;
const V0_CAPABILITIES = 'side-band-64k ofs-delta no-progress shallow filter agent=buildsmith';

/** Options for {@link buildUploadPackRequest}. */
export interface UploadPackOptions {
	version: 0 | 2;
	/** Object IDs to fetch. */
	wants: readonly string[];
	/** Object IDs the client already has. */
	haves?: readonly string[];
	/** Shallow depth. Omit it for full history. */
	depth?: number;
	/** Partial-clone filter. */
	filter?: 'blob:none' | 'tree:0';
}

/**
 * Builds an upload-pack request body for protocol v0 or v2. Negotiation always ends with `done`, so
 * the server answers with the pack in one exchange. Throws a TypeError for a malformed object ID,
 * an empty want list or a bad depth, and a BudgetExhausted error past 10,000 wants or haves.
 */
export function buildUploadPackRequest(options: UploadPackOptions): Uint8Array {
	const { version, wants, haves = [], depth, filter } = options;
	if (wants.length === 0) throw new TypeError('An upload-pack request needs at least one want');
	if (wants.length > MAX_OBJECTS || haves.length > MAX_OBJECTS)
		throw new BuildsmithError(
			'BudgetExhausted',
			`An upload-pack request takes at most ${MAX_OBJECTS} wants or haves`,
			{ stage: 'fetch', remedy: 'split the fetch into several requests' }
		);
	for (const oid of [...wants, ...haves]) {
		if (!OID.test(oid)) throw new TypeError(`Invalid object ID ${oid}`);
	}
	if (depth !== undefined && (!Number.isSafeInteger(depth) || depth < 1))
		throw new TypeError('Depth must be a positive integer');

	if (version === 2) {
		const parts = [
			encodePacket('command=fetch\n'),
			encodePacket('object-format=sha1\n'),
			delim,
			encodePacket('ofs-delta\n'),
			encodePacket('no-progress\n')
		];
		if (depth !== undefined) parts.push(encodePacket(`deepen ${depth}\n`));
		if (filter) parts.push(encodePacket(`filter ${filter}\n`));
		for (const oid of wants) parts.push(encodePacket(`want ${oid}\n`));
		for (const oid of haves) parts.push(encodePacket(`have ${oid}\n`));
		parts.push(encodePacket('done\n'), flush);
		return joinPackets(parts);
	}

	const parts = wants.map((oid, i) =>
		encodePacket(`want ${oid}${i === 0 ? ` ${V0_CAPABILITIES}` : ''}\n`)
	);
	if (depth !== undefined) parts.push(encodePacket(`deepen ${depth}\n`));
	if (filter) parts.push(encodePacket(`filter ${filter}\n`));
	parts.push(flush);
	for (const oid of haves) parts.push(encodePacket(`have ${oid}\n`));
	parts.push(encodePacket('done\n'));
	return joinPackets(parts);
}
