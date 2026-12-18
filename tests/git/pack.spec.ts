import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { digestOf } from '../../src/core/hash';
import { readPack, type PackObject, type PackReadOptions } from '../../src/git/pack';
import { createMemoryBlobStore, putBytes } from '../../src/storage/cas';

const MiB = 1024 * 1024;
const hasGit = spawnSync('git', ['--version']).status === 0;

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.com'
};

function git(cwd: string, args: string[], input?: string): Buffer {
	return execFileSync('git', args, { cwd, env: GIT_ENV, input, maxBuffer: 256 * MiB });
}

function sha1Hex(type: string, data: Uint8Array): string {
	return createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex');
}

function streamOf(bytes: Uint8Array, chunk: number): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (at >= bytes.length) return controller.close();
			controller.enqueue(bytes.slice(at, at + chunk));
			at += chunk;
		}
	});
}

type ReadOptions = Omit<PackReadOptions, 'meter' | 'spill'> & {
	meter?: BudgetMeter;
	spill?: PackReadOptions['spill'];
};

async function read(bytes: Uint8Array, options: ReadOptions = {}, chunk = 65_536) {
	const meter = options.meter ?? new BudgetMeter(defaultBudget('latency'));
	const spill = options.spill ?? createMemoryBlobStore();
	const objects: PackObject[] = [];
	for await (const object of readPack(streamOf(bytes, chunk), { ...options, meter, spill })) {
		objects.push(object);
	}
	return objects;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
	try {
		await promise;
		return undefined;
	} catch (error) {
		return (error as { code?: string }).code;
	}
}

function sample(length: number): Uint8Array {
	let seed = 11;
	const out = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		seed = (seed * 1103515245 + 12345) >>> 0;
		out[i] = seed >>> 24;
	}
	return out;
}

function varint(value: number): number[] {
	const out: number[] = [];
	let rest = value;
	do {
		let byte = rest % 128;
		rest = Math.floor(rest / 128);
		if (rest > 0) byte |= 0x80;
		out.push(byte);
	} while (rest > 0);
	return out;
}

function objectHeader(kind: number, size: number): number[] {
	const out: number[] = [];
	let byte = (kind << 4) | (size % 16);
	let rest = Math.floor(size / 16);
	while (rest > 0) {
		out.push(byte | 0x80);
		byte = rest % 128;
		rest = Math.floor(rest / 128);
	}
	out.push(byte);
	return out;
}

function ofsBytes(distance: number): number[] {
	const out = [distance % 128];
	let rest = Math.floor(distance / 128);
	while (rest > 0) {
		rest -= 1;
		out.unshift(0x80 | (rest % 128));
		rest = Math.floor(rest / 128);
	}
	return out;
}

/** A delta that copies the whole base, for bases under 256 bytes. */
function copyDelta(baseLength: number): Buffer {
	return Buffer.from([...varint(baseLength), ...varint(baseLength), 0x90, baseLength]);
}

class CraftedPack {
	readonly #parts: Buffer[] = [];
	#offset = 12;

	get offset(): number {
		return this.#offset;
	}

	/** Appends one object and returns the offset it starts at. */
	add(kind: number, size: number, body: number[] | Buffer, payload: Uint8Array): number {
		const at = this.#offset;
		const bytes = Buffer.concat([
			Buffer.from(objectHeader(kind, size)),
			Buffer.from(body),
			deflateSync(payload)
		]);
		this.#parts.push(bytes);
		this.#offset += bytes.length;
		return at;
	}

	bytes(): Buffer {
		const head = Buffer.alloc(12);
		head.write('PACK', 0);
		head.writeUInt32BE(2, 4);
		head.writeUInt32BE(this.#parts.length, 8);
		const body = Buffer.concat([head, ...this.#parts]);
		return Buffer.concat([body, createHash('sha1').update(body).digest()]);
	}
}

const base = Buffer.from(Array.from({ length: 100 }, (_, i) => i));
const baseOid = sha1Hex('blob', base);

describe('readPack on crafted packs', () => {
	it('resolves an OFS_DELTA against an earlier object', async () => {
		const pack = new CraftedPack();
		const at = pack.add(3, base.length, [], base);
		const copy = copyDelta(base.length);
		const deltaAt = pack.add(6, copy.length, ofsBytes(pack.offset - at), copy);
		const objects = await read(pack.bytes());
		expect(objects.map((object) => object.offset)).toEqual([at, deltaAt]);
		expect(objects.every((object) => object.oid === baseOid)).toBe(true);
	});

	it('resolves a REF_DELTA whose base comes later in the pack, base first', async () => {
		const pack = new CraftedPack();
		const copy = copyDelta(base.length);
		const deltaAt = pack.add(7, copy.length, Buffer.from(baseOid, 'hex'), copy);
		const blobAt = pack.add(3, base.length, [], base);
		const objects = await read(pack.bytes());
		expect(objects.map((object) => object.offset)).toEqual([blobAt, deltaAt]);
		expect(objects.every((object) => Buffer.from(object.data!).equals(base))).toBe(true);
	});

	it('takes a thin pack base from resolveExternalBase and refuses without one', async () => {
		const pack = new CraftedPack();
		const copy = copyDelta(base.length);
		pack.add(7, copy.length, Buffer.from(baseOid, 'hex'), copy);
		const bytes = pack.bytes();
		expect(await codeOf(read(bytes))).toBe('Unsatisfiable');

		const objects = await read(bytes, {
			resolveExternalBase: async (oid) =>
				oid === baseOid ? { type: 'blob', data: base } : null
		});
		expect(objects.map((object) => object.oid)).toEqual([baseOid]);
		expect(Buffer.from(objects[0]!.data!).equals(base)).toBe(true);
	});

	it('refuses an external base whose content does not hash to the requested id', async () => {
		const pack = new CraftedPack();
		const copy = copyDelta(base.length);
		pack.add(7, copy.length, Buffer.from(baseOid, 'hex'), copy);
		const code = await codeOf(
			read(pack.bytes(), {
				resolveExternalBase: async () => ({ type: 'blob', data: Buffer.from('other') })
			})
		);
		expect(code).toBe('IntegrityMismatch');
	});

	it('refuses a declared size larger than the inflated data', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length + 1, [], base);
		expect(await codeOf(read(pack.bytes()))).toBe('IntegrityMismatch');
	});

	it('refuses a declared size smaller than the inflated data', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length - 1, [], base);
		expect(await codeOf(read(pack.bytes()))).toBe('IntegrityMismatch');
	});

	it('refuses an object over maxObjectBytes', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		expect(await codeOf(read(pack.bytes(), { maxObjectBytes: 50 }))).toBe('BudgetExhausted');
	});

	it('stops when the object count passes maxFiles', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		pack.add(3, base.length, [], base);
		const meter = new BudgetMeter({ ...defaultBudget(), maxFiles: 1 });
		expect(await codeOf(read(pack.bytes(), { meter }))).toBe('BudgetExhausted');
	});

	it('refuses a delta chain deeper than maxDeltaDepth', async () => {
		const pack = new CraftedPack();
		let previous = pack.add(3, base.length, [], base);
		const copy = copyDelta(base.length);
		for (let i = 0; i < 3; i++) {
			previous = pack.add(6, copy.length, ofsBytes(pack.offset - previous), copy);
		}
		expect(await codeOf(read(pack.bytes(), { maxDeltaDepth: 2 }))).toBe('BudgetExhausted');
		expect((await read(pack.bytes(), { maxDeltaDepth: 3 })).length).toBe(4);
	});

	it('refuses a copy that reads past the end of its base', async () => {
		const pack = new CraftedPack();
		const at = pack.add(3, base.length, [], base);
		const delta = Buffer.from([...varint(base.length), ...varint(base.length), 0x91, 50, 100]);
		pack.add(6, delta.length, ofsBytes(pack.offset - at), delta);
		expect(await codeOf(read(pack.bytes()))).toBe('IntegrityMismatch');
	});

	it('refuses an OFS_DELTA that points before the first object', async () => {
		const pack = new CraftedPack();
		const copy = copyDelta(base.length);
		pack.add(6, copy.length, ofsBytes(1), copy);
		expect(await codeOf(read(pack.bytes()))).toBe('IntegrityMismatch');
	});

	it('resolves an OFS_DELTA whose base was spilled from a small cache', async () => {
		const pack = new CraftedPack();
		const at = pack.add(3, base.length, [], base);
		const copy = copyDelta(base.length);
		pack.add(6, copy.length, ofsBytes(pack.offset - at), copy);
		const objects = await read(pack.bytes(), { baseCacheBytes: 10 });
		expect(objects.map((object) => object.oid)).toEqual([baseOid, baseOid]);
		expect(objects.every((object) => Buffer.from(object.data!).equals(base))).toBe(true);
	});

	it('streams an over-cap blob that want declines, counting its expanded bytes', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		const meter = new BudgetMeter(defaultBudget('latency'));
		const objects = await read(
			pack.bytes(),
			{ meter, maxObjectBytes: 50, want: () => false },
			8
		);
		expect(objects.map((object) => [object.oid, object.data])).toEqual([[baseOid, undefined]]);
		expect(meter.used.expanded).toBe(base.length);
		expect(meter.peakMemory).toBeLessThan(base.length);
	});

	it('refuses trailing bytes after the trailer', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		const bytes = Buffer.concat([pack.bytes(), Buffer.from('xyz')]);
		expect(await codeOf(read(bytes))).toBe('IntegrityMismatch');
	});

	it('deletes the spills it wrote, except bytes that a wanted blob also holds', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		const wantedAt = pack.add(3, base.length, [], base);
		const other = Buffer.from(Array.from({ length: 100 }, (_, i) => 255 - i));
		pack.add(3, other.length, [], other);
		const spill = createMemoryBlobStore();
		for await (const object of readPack(streamOf(pack.bytes(), 65_536), {
			meter: new BudgetMeter(defaultBudget('latency')),
			spill,
			baseCacheBytes: 10,
			want: (info) => info.offset === wantedAt
		})) {
			// stands in for the fetch, which stores every wanted blob it is given
			if (object.data) await putBytes(spill, object.data);
		}
		expect(await spill.has(digestOf('sha256', base))).toBe(true);
		expect(await spill.has(digestOf('sha256', other))).toBe(false);
	});

	it('refuses a spilled base that cannot be read back within maxMemoryBytes, and says so', async () => {
		const pack = new CraftedPack();
		const at = pack.add(3, base.length, [], base);
		const delta = Buffer.from([
			...varint(base.length),
			...varint(base.length),
			60,
			...Array.from({ length: 60 }, () => 7),
			0x90,
			40
		]);
		pack.add(6, delta.length, ofsBytes(pack.offset - at), delta);
		const meter = new BudgetMeter({ ...defaultBudget('latency'), maxMemoryBytes: 420 });
		await expect(read(pack.bytes(), { meter, baseCacheBytes: 10 }, 1)).rejects.toMatchObject({
			code: 'BudgetExhausted',
			message: expect.stringContaining('read back')
		});
	});

	it('rejects when the signal is already aborted', async () => {
		const pack = new CraftedPack();
		pack.add(3, base.length, [], base);
		const signal = AbortSignal.abort();
		await expect(read(pack.bytes(), { signal })).rejects.toThrow();
	});
});

describe.skipIf(!hasGit)('readPack against git pack-objects', () => {
	let dir: string;
	let repo: string;
	let small: string;
	let ofsPack: Buffer;
	let refPack: Buffer;

	function bigText(rev: number): string {
		return (
			Array.from(
				{ length: 600 },
				(_, i) =>
					`line ${i} ${i % 11 === rev % 11 ? `changed at ${rev}` : 'shared body text repeated in every revision'}`
			).join('\n') + '\n'
		);
	}

	function expectedOids(cwd: string): string[] {
		const listing = git(cwd, ['rev-list', '--objects', '--all']).toString('utf8');
		return [
			...new Set(
				listing
					.split('\n')
					.filter(Boolean)
					.map((line) => line.split(' ')[0]!)
			)
		];
	}

	function catFileBatch(
		cwd: string,
		oids: string[]
	): Map<string, { type: string; data: Buffer }> {
		const out = git(cwd, ['cat-file', '--batch'], oids.join('\n') + '\n');
		const records = new Map<string, { type: string; data: Buffer }>();
		let at = 0;
		for (const oid of oids) {
			const end = out.indexOf(10, at);
			const [, type, size] = out.toString('latin1', at, end).split(' ');
			const length = Number(size);
			records.set(oid, { type: type!, data: out.subarray(end + 1, end + 1 + length) });
			at = end + 2 + length;
		}
		return records;
	}

	function deltaLines(cwd: string, pack: Buffer, name: string): number {
		const file = join(cwd, name);
		writeFileSync(file, pack);
		git(cwd, ['index-pack', file]);
		const report = git(cwd, ['verify-pack', '-v', file.replace(/\.pack$/, '.idx')]).toString();
		return (
			report.match(/^[0-9a-f]{40}\s+\w+\s+\d+\s+\d+\s+\d+\s+\d+\s+[0-9a-f]{40}$/gm)?.length ??
			0
		);
	}

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'buildsmith-pack-'));
		repo = join(dir, 'repo');
		small = join(dir, 'small');
		mkdirSync(repo);
		mkdirSync(small);
		git(repo, ['init', '-q']);
		git(repo, ['config', 'commit.gpgsign', 'false']);
		for (let rev = 1; rev <= 4; rev++) {
			writeFileSync(join(repo, 'big.txt'), bigText(rev));
			mkdirSync(join(repo, 'notes'), { recursive: true });
			writeFileSync(join(repo, 'notes', `n${rev}.txt`), `note ${rev}\n`);
			writeFileSync(join(repo, 'bin.dat'), sample(2048 + rev));
			git(repo, ['add', '-A']);
			git(repo, ['commit', '-q', '-m', `rev ${rev}`]);
		}
		ofsPack = git(
			repo,
			['pack-objects', '--stdout', '--revs', '--delta-base-offset'],
			'HEAD\n'
		);
		refPack = git(
			repo,
			['pack-objects', '--stdout', '--revs', '--no-delta-base-offset'],
			'HEAD\n'
		);

		git(small, ['init', '-q']);
		git(small, ['config', 'commit.gpgsign', 'false']);
		for (let i = 0; i < 300; i++) writeFileSync(join(small, `f${i}.txt`), `file ${i}\n`);
		git(small, ['add', '-A']);
		git(small, ['commit', '-q', '-m', 'many']);
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it.each([
		['OFS_DELTA', () => ofsPack],
		['REF_DELTA', () => refPack]
	])('yields every object as git does for %s packs at each chunk size', async (_, pack) => {
		const bytes = pack();
		expect(deltaLines(dir, bytes, `${_}.pack`)).toBeGreaterThan(0);
		const oids = expectedOids(repo);
		for (const chunk of [1, 7, 65_536]) {
			const objects = await read(bytes, {}, chunk);
			expect(objects.map((object) => object.oid).sort()).toEqual([...oids].sort());
			const records = catFileBatch(
				repo,
				objects.map((object) => object.oid)
			);
			for (const object of objects) {
				const record = records.get(object.oid)!;
				expect(object.type).toBe(record.type);
				expect(Buffer.from(object.data!).equals(record.data)).toBe(true);
			}
		}
	});

	it('yields data only for the objects the want hook accepts', async () => {
		const objects = await read(ofsPack, { want: (info) => info.type === 'blob' });
		const blobs = objects.filter((object) => object.type === 'blob');
		expect(blobs.length).toBeGreaterThan(0);
		expect(blobs.every((object) => object.data !== undefined)).toBe(true);
		expect(
			objects
				.filter((object) => object.type !== 'blob')
				.every((object) => object.data === undefined)
		).toBe(true);
	});

	it('keeps peak working memory inside the budget with a tiny base cache', async () => {
		const bytes = git(small, ['pack-objects', '--stdout', '--revs'], 'HEAD\n');
		const budget = { ...defaultBudget('latency'), maxMemoryBytes: 1 * MiB };
		const meter = new BudgetMeter(budget);
		const objects = await read(bytes, { meter, baseCacheBytes: 1024 }, 4096);
		expect(objects.length).toBe(expectedOids(small).length);
		expect(meter.peakMemory).toBeLessThanOrEqual(budget.maxMemoryBytes);
	});

	it('resolves a native delta chain when every base is spilled from a tiny cache', async () => {
		const deep = join(dir, 'deep');
		mkdirSync(deep);
		git(deep, ['init', '-q']);
		git(deep, ['config', 'commit.gpgsign', 'false']);
		for (let rev = 1; rev <= 30; rev++) {
			writeFileSync(join(deep, 'doc.txt'), bigText(rev));
			git(deep, ['add', '-A']);
			git(deep, ['commit', '-q', '-m', `rev ${rev}`]);
		}
		git(deep, ['repack', '-adf', '--depth=50', '--window=250']);
		const bytes = git(
			deep,
			['pack-objects', '--stdout', '--revs', '--delta-base-offset'],
			'HEAD\n'
		);
		expect(deltaLines(dir, bytes, 'deep.pack')).toBeGreaterThan(0);
		const objects = await read(bytes, { baseCacheBytes: 1024 }, 4096);
		const records = catFileBatch(
			deep,
			objects.map((object) => object.oid)
		);
		expect(objects.length).toBe(expectedOids(deep).length);
		for (const object of objects) {
			expect(Buffer.from(object.data!).equals(records.get(object.oid)!.data)).toBe(true);
		}
	});

	it('refuses a corrupt trailer', async () => {
		const bytes = Buffer.from(ofsPack);
		bytes[bytes.length - 1]! ^= 0xff;
		expect(await codeOf(read(bytes))).toBe('IntegrityMismatch');
	});

	it('reports a truncated pack as a retry-safe network failure', async () => {
		expect(await codeOf(read(ofsPack.subarray(0, ofsPack.length - 5)))).toBe('NetworkFailure');
	});
});
