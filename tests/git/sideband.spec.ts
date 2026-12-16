import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashBytes } from '../../src/core/hash';
import { delim, encodePacket, flush, joinPackets } from '../../src/git/pktline';
import { buildUploadPackRequest } from '../../src/git/request';
import { demuxSideband } from '../../src/git/sideband';
import { hasGit, makeRepo, readAll, serve, streamOf, type TestRepo } from '../utils/git';

const oid = 'c'.repeat(40);
const channel = (n: number, payload: string | Uint8Array) => {
	const body = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
	return encodePacket(joinPackets([Uint8Array.of(n), body]));
};

function demux(body: Uint8Array, onProgress?: (text: string) => void) {
	return readAll(streamOf(body).pipeThrough(demuxSideband({ onProgress })));
}

/** Checks a pack's magic, version and trailing SHA-1 over everything before it. */
function expectValidPack(pack: Uint8Array) {
	expect(new TextDecoder().decode(pack.subarray(0, 4))).toBe('PACK');
	expect(new DataView(pack.buffer, pack.byteOffset).getUint32(4)).toBe(2);
	const body = pack.subarray(0, pack.byteLength - 20);
	expect(pack.subarray(pack.byteLength - 20)).toEqual(hashBytes('sha1', body));
}

describe('demuxSideband', () => {
	it('keeps channel 1 bytes, reports channel 2 and skips the v0 negotiation', async () => {
		const progress: string[] = [];
		const body = joinPackets([
			encodePacket('NAK\n'),
			channel(2, 'counting\n'),
			channel(1, 'PACK'),
			channel(1, 'data'),
			flush
		]);
		const out = await demux(body, (text) => progress.push(text));
		expect(new TextDecoder().decode(out)).toBe('PACKdata');
		expect(progress).toEqual(['counting\n']);
	});

	it('skips the shallow section and its flush that a v0 deepen response sends before the NAK', async () => {
		const body = joinPackets([
			encodePacket(`shallow ${oid}\n`),
			flush,
			encodePacket('NAK\n'),
			channel(1, 'PACK'),
			flush
		]);
		expect(new TextDecoder().decode(await demux(body))).toBe('PACK');
	});

	it('starts at the v2 packfile section', async () => {
		const body = joinPackets([
			encodePacket('acknowledgments\n'),
			encodePacket(`ACK ${oid}\n`),
			encodePacket('ready\n'),
			delim,
			encodePacket('packfile\n'),
			channel(1, 'PACK'),
			flush
		]);
		expect(new TextDecoder().decode(await demux(body))).toBe('PACK');
	});

	it('errors the stream with the message from channel 3', async () => {
		const body = joinPackets([encodePacket('NAK\n'), channel(3, 'ERR upload denied\n')]);
		await expect(demux(body)).rejects.toMatchObject({
			code: 'NetworkFailure',
			message: 'ERR upload denied'
		});
	});

	it('errors on an unknown channel', async () => {
		const body = joinPackets([encodePacket('NAK\n'), channel(4, 'x'), flush]);
		await expect(demux(body)).rejects.toMatchObject({ code: 'NetworkFailure' });
	});

	it('errors when the remote answers with ERR before the pack', async () => {
		await expect(demux(encodePacket('ERR want is not valid\n'))).rejects.toMatchObject({
			code: 'NetworkFailure',
			message: 'want is not valid'
		});
	});

	it('errors when the response ends before the closing flush', async () => {
		await expect(
			demux(joinPackets([encodePacket('NAK\n'), channel(1, 'PACK')]))
		).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
	});

	it('errors when the response has no packfile', async () => {
		await expect(demux(joinPackets([encodePacket('NAK\n'), flush]))).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
	});
});

describe.skipIf(!hasGit)('against git upload-pack', () => {
	let repo: TestRepo;
	beforeAll(() => {
		repo = makeRepo();
	});
	afterAll(() => repo.cleanup());

	it('demuxes a v0 shallow fetch into a valid pack', async () => {
		const request = buildUploadPackRequest({ version: 0, wants: [repo.head], depth: 1 });
		const pack = await demux(serve(repo.dir, request, 0));
		expectValidPack(pack);
	});

	it('demuxes a v2 shallow fetch into a valid pack', async () => {
		const request = buildUploadPackRequest({ version: 2, wants: [repo.head], depth: 1 });
		const pack = await demux(serve(repo.dir, request, 2));
		expectValidPack(pack);
	});
});
