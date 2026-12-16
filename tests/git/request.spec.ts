import { describe, expect, it } from 'vitest';
import { pktReader } from '../../src/git/pktline';
import { buildUploadPackRequest } from '../../src/git/request';
import { streamOf } from '../utils/git';

const oidA = 'a'.repeat(40);
const oidB = 'b'.repeat(40);

async function lines(body: Uint8Array): Promise<string[]> {
	const out: string[] = [];
	for await (const event of pktReader(streamOf(body))) {
		out.push(
			event.kind === 'data'
				? new TextDecoder().decode(event.data).replace(/\n$/, '')
				: `<${event.kind}>`
		);
	}
	return out;
}

describe('buildUploadPackRequest', () => {
	it('frames a v0 request with capabilities, deepen, filter, haves and done', async () => {
		const body = buildUploadPackRequest({
			version: 0,
			wants: [oidA],
			haves: [oidB],
			depth: 1,
			filter: 'blob:none'
		});
		expect(await lines(body)).toEqual([
			`want ${oidA} side-band-64k ofs-delta no-progress shallow filter agent=buildsmith`,
			'deepen 1',
			'filter blob:none',
			'<flush>',
			`have ${oidB}`,
			'done'
		]);
	});

	it('gives only the first v0 want the capability list', async () => {
		const body = buildUploadPackRequest({ version: 0, wants: [oidA, oidB] });
		const [first, second] = await lines(body);
		expect(first).toContain('agent=buildsmith');
		expect(second).toBe(`want ${oidB}`);
	});

	it('frames a v2 fetch with its command, capabilities and arguments', async () => {
		const body = buildUploadPackRequest({
			version: 2,
			wants: [oidA],
			haves: [oidB],
			depth: 2,
			filter: 'tree:0'
		});
		expect(await lines(body)).toEqual([
			'command=fetch',
			'object-format=sha1',
			'<delim>',
			'ofs-delta',
			'no-progress',
			'deepen 2',
			'filter tree:0',
			`want ${oidA}`,
			`have ${oidB}`,
			'done',
			'<flush>'
		]);
	});

	it('refuses an empty want list', () => {
		expect(() => buildUploadPackRequest({ version: 2, wants: [] })).toThrow(TypeError);
	});

	it('refuses an object ID that is not 40 lowercase hex', () => {
		expect(() => buildUploadPackRequest({ version: 0, wants: ['A'.repeat(40)] })).toThrow(
			TypeError
		);
		expect(() => buildUploadPackRequest({ version: 0, wants: [oidA], haves: ['z'] })).toThrow(
			TypeError
		);
	});

	it('refuses a depth that is not a positive integer', () => {
		expect(() => buildUploadPackRequest({ version: 0, wants: [oidA], depth: 0 })).toThrow(
			TypeError
		);
	});

	it('refuses more than 10,000 wants', () => {
		const wants = Array.from({ length: 10_001 }, () => oidA);
		let caught: unknown;
		try {
			buildUploadPackRequest({ version: 2, wants });
		} catch (error) {
			caught = error;
		}
		expect(caught).toMatchObject({ code: 'BudgetExhausted' });
	});
});
