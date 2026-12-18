import { latestRelease } from '@drupflare/buildsmith/git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodePacket, flush, joinPackets, pktReader } from '../../src/git/pktline';
import {
	buildLsRefsRequest,
	parseCapabilityAdvertisement,
	parseLsRefs,
	parseRefAdvertisement
} from '../../src/git/refs';
import {
	advertise,
	hasGit,
	makeRepo,
	serve,
	smartAdvertisement,
	streamOf,
	type TestRepo
} from '../utils/git';

const oidA = 'a'.repeat(40);
const oidB = 'b'.repeat(40);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function lines(body: Uint8Array): Promise<string[]> {
	const out: string[] = [];
	for await (const event of pktReader(streamOf(body))) {
		out.push(event.kind === 'data' ? text(event.data).replace(/\n$/, '') : `<${event.kind}>`);
	}
	return out;
}

describe('latestRelease', () => {
	it('selects the highest stable version from remote refs', () => {
		const refs = [
			'a refs/tags/v1.9.0',
			'b refs/tags/v1.10.0',
			'c refs/tags/v2.0.0-rc1',
			'd refs/tags/v1.10.1',
			'e refs/heads/v9.0.0'
		].join('\n');
		expect(latestRelease(refs)).toBe('v1.10.1');
	});

	it('returns null without a stable tag', () => {
		expect(latestRelease('a refs/tags/v1.0.0-beta1\n')).toBeNull();
		expect(latestRelease('')).toBeNull();
	});

	it('compares version components without losing integer precision', () => {
		expect(
			latestRelease('a refs/tags/v9007199254740992.0.0\nb refs/tags/v9007199254740993.0.0')
		).toBe('v9007199254740993.0.0');
	});
});

describe('parseRefAdvertisement', () => {
	const advertisement = (caps: string) =>
		joinPackets([
			encodePacket(`${oidA} HEAD\0${caps}\n`),
			encodePacket(`${oidA} refs/heads/main\n`),
			encodePacket(`${oidB} refs/tags/v1.0.0\n`),
			encodePacket(`${oidA} refs/tags/v1.0.0^{}\n`),
			flush
		]);
	const caps =
		'multi_ack side-band-64k object-format=sha1 symref=HEAD:refs/heads/main agent=git/2';

	it('reads refs, peeled tags and the HEAD symref', async () => {
		const result = await parseRefAdvertisement(streamOf(advertisement(caps)));
		expect(result.refs).toEqual(
			new Map([
				['HEAD', oidA],
				['refs/heads/main', oidA],
				['refs/tags/v1.0.0', oidB]
			])
		);
		expect(result.peeled).toEqual(new Map([['refs/tags/v1.0.0', oidA]]));
		expect(result.head).toEqual({ target: 'refs/heads/main', oid: oidA });
		expect(result.objectFormat).toBe('sha1');
		expect(result.capabilities).toContain('symref=HEAD:refs/heads/main');
	});

	it('skips the smart HTTP banner and a version 1 line', async () => {
		const body = joinPackets([
			encodePacket('# service=git-upload-pack\n'),
			flush,
			encodePacket('version 1\n'),
			encodePacket(`${oidA} HEAD\0symref=HEAD:refs/heads/main\n`),
			flush
		]);
		const result = await parseRefAdvertisement(streamOf(body));
		expect(result.refs).toEqual(new Map([['HEAD', oidA]]));
		expect(result.head).toEqual({ target: 'refs/heads/main', oid: oidA });
	});

	it('reads an empty repository', async () => {
		const body = joinPackets([
			encodePacket(`${'0'.repeat(40)} capabilities^{}\0object-format=sha1\n`),
			flush
		]);
		const result = await parseRefAdvertisement(streamOf(body));
		expect(result.refs.size).toBe(0);
		expect(result.head).toBeUndefined();
	});

	it('refuses a non-sha1 object format with a remedy', async () => {
		await expect(
			parseRefAdvertisement(streamOf(advertisement('object-format=sha256')))
		).rejects.toMatchObject({ code: 'UnsupportedFeature', remedy: expect.any(String) });
	});

	it.each([
		['an uppercase object ID', `${'A'.repeat(40)} refs/heads/main\n`],
		['a short object ID', `${'a'.repeat(39)} refs/heads/main\n`]
	])('refuses %s', async (_, line) => {
		const body = joinPackets([
			encodePacket(`${oidA} HEAD\0object-format=sha1\n`),
			encodePacket(line),
			flush
		]);
		await expect(parseRefAdvertisement(streamOf(body))).rejects.toMatchObject({
			code: 'NetworkFailure'
		});
	});

	it('surfaces the remote message from an ERR packet', async () => {
		await expect(
			parseRefAdvertisement(streamOf(encodePacket('ERR repository not found\n')))
		).rejects.toMatchObject({ code: 'NetworkFailure', message: 'repository not found' });
	});

	it('refuses a protocol v2 answer', async () => {
		await expect(
			parseRefAdvertisement(streamOf(encodePacket('version 2\n'), flush))
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});
});

describe('parseCapabilityAdvertisement', () => {
	it('lists the protocol v2 capabilities', async () => {
		const body = joinPackets([
			encodePacket('version 2\n'),
			encodePacket('ls-refs\n'),
			encodePacket('fetch=shallow\n'),
			encodePacket('object-format=sha1\n'),
			flush
		]);
		expect(await parseCapabilityAdvertisement(streamOf(body))).toEqual({
			capabilities: ['ls-refs', 'fetch=shallow', 'object-format=sha1'],
			objectFormat: 'sha1'
		});
	});

	it('reads the advertisement a smart HTTP server sends after its service line', async () => {
		const body = joinPackets([
			encodePacket('# service=git-upload-pack\n'),
			flush,
			encodePacket('version 2\n'),
			encodePacket('agent=git/github-b3846aa8ef1f-Linux\n'),
			encodePacket('ls-refs=unborn\n'),
			encodePacket('fetch=shallow wait-for-done filter\n'),
			encodePacket('server-option\n'),
			encodePacket('object-format=sha1\n'),
			flush
		]);
		expect(await parseCapabilityAdvertisement(streamOf(body))).toEqual({
			capabilities: [
				'agent=git/github-b3846aa8ef1f-Linux',
				'ls-refs=unborn',
				'fetch=shallow wait-for-done filter',
				'server-option',
				'object-format=sha1'
			],
			objectFormat: 'sha1'
		});
	});

	it('refuses an answer that is not protocol v2', async () => {
		const body = joinPackets([encodePacket(`${oidA} refs/heads/main\0\n`), flush]);
		await expect(parseCapabilityAdvertisement(streamOf(body))).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});

describe('buildLsRefsRequest', () => {
	it('frames the command, the arguments and the flush', async () => {
		const body = buildLsRefsRequest({ refPrefixes: ['refs/tags/'], peel: true, symrefs: true });
		expect(await lines(body)).toEqual([
			'command=ls-refs',
			'object-format=sha1',
			'<delim>',
			'peel',
			'symrefs',
			'ref-prefix refs/tags/',
			'<flush>'
		]);
	});

	it('refuses a ref prefix with a newline', () => {
		expect(() => buildLsRefsRequest({ refPrefixes: ['refs/\nheads'] })).toThrow(TypeError);
	});
});

describe('parseLsRefs', () => {
	it('reads the HEAD target, object IDs and peeled objects', async () => {
		const body = joinPackets([
			encodePacket(`${oidA} HEAD symref-target:refs/heads/main\n`),
			encodePacket(`${oidB} refs/tags/v1.0.0 peeled:${oidA}\n`),
			flush
		]);
		const result = await parseLsRefs(streamOf(body));
		expect(result.refs).toEqual(
			new Map([
				['HEAD', oidA],
				['refs/tags/v1.0.0', oidB]
			])
		);
		expect(result.peeled).toEqual(new Map([['refs/tags/v1.0.0', oidA]]));
		expect(result.head).toEqual({ target: 'refs/heads/main', oid: oidA });
	});

	it('refuses a malformed peeled object ID', async () => {
		const body = joinPackets([encodePacket(`${oidB} refs/tags/v1.0.0 peeled:xyz\n`), flush]);
		await expect(parseLsRefs(streamOf(body))).rejects.toMatchObject({ code: 'NetworkFailure' });
	});
});

describe.skipIf(!hasGit)('against git upload-pack', () => {
	let repo: TestRepo;
	beforeAll(() => {
		repo = makeRepo();
	});
	afterAll(() => repo.cleanup());

	it('parses the v0 advertisement that smart HTTP serves', async () => {
		const result = await parseRefAdvertisement(streamOf(smartAdvertisement(repo.dir, 0)));
		expect(result.head).toEqual({ target: 'refs/heads/main', oid: repo.head });
		expect(result.refs.get('refs/heads/main')).toBe(repo.head);
		expect(result.refs.get('refs/tags/v0.9.0')).toBe(repo.first);
		expect(result.refs.get('refs/tags/v1.0.0')).not.toBe(repo.head);
		expect(result.peeled.get('refs/tags/v1.0.0')).toBe(repo.head);
		expect([...result.refs.keys()].some((name) => name.endsWith('^{}'))).toBe(false);
	});

	it('parses the v2 capability advertisement', async () => {
		const result = await parseCapabilityAdvertisement(streamOf(advertise(repo.dir, 2)));
		expect(result.capabilities.some((cap) => cap.startsWith('ls-refs'))).toBe(true);
		expect(result.objectFormat).toBe('sha1');
	});

	it('lists tags with peeled objects through ls-refs', async () => {
		const request = buildLsRefsRequest({ refPrefixes: ['refs/tags/'], peel: true });
		const result = await parseLsRefs(streamOf(serve(repo.dir, request, 2)));
		expect(result.refs.get('refs/tags/v0.9.0')).toBe(repo.first);
		expect(result.peeled.get('refs/tags/v1.0.0')).toBe(repo.head);
		expect(result.refs.has('HEAD')).toBe(false);
		expect(result.head).toBeUndefined();
	});

	it('reads HEAD and its target through ls-refs', async () => {
		const request = buildLsRefsRequest({ refPrefixes: ['HEAD'], symrefs: true });
		const result = await parseLsRefs(streamOf(serve(repo.dir, request, 2)));
		expect(result.head).toEqual({ target: 'refs/heads/main', oid: repo.head });
	});
});
