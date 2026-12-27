import { deflateSync, zipSync } from 'fflate';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync, crc32 as zlibCrc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ArchiveRefused, defaultLimits, type ArchiveLimits } from '../../src/archive/limits';
import {
	readZip,
	readZipTree,
	stripTopDirectory,
	type ZipEntry,
	type ZipOptions
} from '../../src/archive/zip';
import { BUDGETS, defaultBudget } from '../../src/core/budget';

const LIMITS: ArchiveLimits = {
	archiveBytes: 64 << 20,
	entries: 100,
	entryBytes: 8 << 20,
	expandedBytes: 32 << 20,
	ratio: 100,
	ratioFloorBytes: 64 << 10
};

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (length: number, fill = 7) => new Uint8Array(length).fill(fill);
const crcOf = (data: Uint8Array) => zlibCrc32(data) >>> 0;
const unixAttrs = (mode: number) => mode * 65536;

async function list(
	archive: Uint8Array | Blob,
	limits: ArchiveLimits = LIMITS,
	options?: ZipOptions
): Promise<ZipEntry[]> {
	const out: ZipEntry[] = [];
	for await (const entry of readZip(archive, limits, options)) out.push(entry);
	return out;
}

/** The rule a refusal names, or the thrown value when it was not a refusal. */
async function ruleOf(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error instanceof ArchiveRefused ? error.detail?.rule : error;
	}
	return 'no refusal';
}

async function readEvery(archive: Uint8Array, limits: ArchiveLimits = LIMITS): Promise<void> {
	for (const entry of await list(archive, limits)) await entry.read();
}

interface Craft {
	name: string;
	data?: Uint8Array;
	method?: number;
	expanded?: number;
	crc?: number;
	flags?: number;
	os?: number;
	attrs?: number;
	offset?: number;
}

function cat(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

function u16(value: number): Uint8Array {
	const out = new Uint8Array(2);
	new DataView(out.buffer).setUint16(0, value, true);
	return out;
}

function u32(value: number): Uint8Array {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value >>> 0, true);
	return out;
}

function u64(value: number): Uint8Array {
	const out = new Uint8Array(8);
	const view = new DataView(out.buffer);
	view.setUint32(0, value % 0x100000000, true);
	view.setUint32(4, Math.floor(value / 0x100000000), true);
	return out;
}

/** Hand-built archive. Each entry's header fields can be overridden to craft a broken one. */
function craft(files: Craft[], zip64 = false): Uint8Array {
	const locals: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let at = 0;
	for (const file of files) {
		const name = enc(file.name);
		const data = file.data ?? new Uint8Array(0);
		const method = file.method ?? 0;
		const expanded = file.expanded ?? data.byteLength;
		const crc = file.crc ?? crcOf(data);
		const offset = file.offset ?? at;
		const extra = zip64
			? cat(u16(1), u16(24), u64(expanded), u64(data.byteLength), u64(offset))
			: new Uint8Array(0);
		const local = cat(
			u32(0x04034b50),
			u16(20),
			u16(file.flags ?? 0),
			u16(method),
			u16(0),
			u16(0x21),
			u32(crc),
			u32(data.byteLength),
			u32(expanded),
			u16(name.byteLength),
			u16(0),
			name,
			data
		);
		central.push(
			cat(
				u32(0x02014b50),
				u16(((file.os ?? 3) << 8) | 20),
				u16(20),
				u16(file.flags ?? 0),
				u16(method),
				u16(0),
				u16(0x21),
				u32(crc),
				u32(zip64 ? 0xffffffff : data.byteLength),
				u32(zip64 ? 0xffffffff : expanded),
				u16(name.byteLength),
				u16(extra.byteLength),
				u16(0),
				u16(0),
				u16(0),
				u32(file.attrs ?? 0),
				u32(zip64 ? 0xffffffff : offset),
				name,
				extra
			)
		);
		locals.push(local);
		at += local.byteLength;
	}
	const body = cat(...locals);
	const directory = cat(...central);
	const count = files.length;
	if (!zip64) {
		return cat(
			body,
			directory,
			u32(0x06054b50),
			u16(0),
			u16(0),
			u16(count),
			u16(count),
			u32(directory.byteLength),
			u32(body.byteLength),
			u16(0)
		);
	}
	const record = body.byteLength + directory.byteLength;
	return cat(
		body,
		directory,
		u32(0x06064b50),
		u64(44),
		u16(45),
		u16(45),
		u32(0),
		u32(0),
		u64(count),
		u64(count),
		u64(directory.byteLength),
		u64(body.byteLength),
		u32(0x07064b50),
		u32(0),
		u64(record),
		u32(1),
		u32(0x06054b50),
		u16(0),
		u16(0),
		u16(0xffff),
		u16(0xffff),
		u32(0xffffffff),
		u32(0xffffffff),
		u16(0)
	);
}

/** A file entry, deflated when asked, with its checksum computed from the plain bytes. */
function file(
	name: string,
	plain: Uint8Array | string,
	deflate = false,
	more: Partial<Craft> = {}
): Craft {
	const body = typeof plain === 'string' ? enc(plain) : plain;
	return deflate
		? {
				name,
				data: deflateSync(body),
				method: 8,
				expanded: body.byteLength,
				crc: crcOf(body),
				...more
			}
		: { name, data: body, crc: crcOf(body), ...more };
}

/** A blob that counts the bytes requested through `slice`. */
class CountingBlob extends Blob {
	calls = 0;
	bytesRead = 0;

	override slice(start?: number, end?: number, contentType?: string): Blob {
		const from = Math.max(0, start ?? 0);
		const to = Math.min(this.size, end ?? this.size);
		this.calls++;
		this.bytesRead += Math.max(0, to - from);
		return super.slice(start, end, contentType);
	}
}

describe('defaultLimits', () => {
	it('derives the caps from the job budget', () => {
		const budget = defaultBudget('latency');
		expect(defaultLimits(budget)).toMatchObject({
			archiveBytes: budget.maxTransferBytes,
			entries: budget.maxFiles,
			entryBytes: budget.maxMemoryBytes,
			expandedBytes: budget.maxExpandedBytes
		});
	});

	it('keeps every objective inside its own budget', () => {
		for (const objective of Object.keys(BUDGETS) as (keyof typeof BUDGETS)[]) {
			const limits = defaultLimits(defaultBudget(objective));
			expect(limits.entryBytes).toBeLessThanOrEqual(limits.expandedBytes);
		}
	});

	it('reads a real file that expands over 100 to 1 under the default limits', async () => {
		const period = 1700;
		const block = new Uint8Array(period);
		let seed = 12345;
		for (let i = 0; i < period; i++) {
			seed = (seed * 1103515245 + 12345) >>> 0;
			block[i] = (seed >>> 16) & 0xff;
		}
		const body = Uint8Array.from({ length: 469018 }, (_, i) => block[i % period]!);
		expect(body.byteLength / deflateSync(body).byteLength).toBeGreaterThan(100);
		// a plugin zip holds other files, which keep the archive's own ratio ordinary
		const code = Uint8Array.from({ length: 64 << 10 }, (_, i) => (i * 7919) >>> 3);
		const archive = craft([file('pkg/code.php', code), file('pkg/sample.png', body, true)]);
		const entries = await list(archive, defaultLimits(defaultBudget('latency')));
		const png = entries.find((entry) => entry.path === 'pkg/sample.png')!;
		expect(new Uint8Array(await png.read())).toEqual(body);
	});

	it('refuses a large bomb hidden among bytes that keep the archive ratio low', async () => {
		let state = 1;
		const noise = Uint8Array.from({ length: 1 << 20 }, () => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return state >>> 24;
		});
		const archive = craft([
			file('pkg/noise.bin', noise),
			file('pkg/bomb.bin', bytes(4 << 20, 0), true)
		]);
		expect(await ruleOf(() => list(archive, defaultLimits(defaultBudget('latency'))))).toBe(
			'ratio'
		);
	});

	it('refuses a deflate bomb that expands far past any real file under the default limits', async () => {
		const archive = craft([file('pkg/bomb.bin', bytes(1 << 20, 0), true)]);
		expect(await ruleOf(() => list(archive, defaultLimits(defaultBudget('latency'))))).toBe(
			'ratio'
		);
	});
});

describe('readZip', () => {
	it('round trips stored, deflated and directory entries from zipSync', async () => {
		const archive = zipSync({
			'pkg/a.txt': enc('hello'),
			'pkg/deep/b.txt': [enc('x'.repeat(1000)), { level: 9 }],
			'pkg/empty/': new Uint8Array(0)
		});
		const entries = await list(archive);
		expect(entries.map((e) => [e.path, e.isDir])).toEqual([
			['pkg/a.txt', false],
			['pkg/deep/b.txt', false],
			['pkg/empty', true]
		]);
		expect(dec(await entries[0]!.read())).toBe('hello');
		expect(dec(await entries[1]!.read())).toBe('x'.repeat(1000));
		expect(entries[1]!.size).toBe(1000);
	});

	it('returns stored bytes as a view of the archive, not a copy', async () => {
		const archive = craft([file('pkg/a.txt', 'hello')]);
		const [entry] = await list(archive);
		expect((await entry!.read()).buffer).toBe(archive.buffer);
	});

	it('streams an entry to the same bytes read() returns', async () => {
		let seed = 1;
		const plain = Uint8Array.from({ length: 300_000 }, () => {
			seed = (seed * 1103515245 + 12345) >>> 0;
			return seed >>> 24;
		});
		const [entry] = await list(craft([file('pkg/big.bin', plain, true)]));
		const reader = entry!.stream().getReader();
		const chunks: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
		}
		expect(cat(...chunks)).toEqual(plain);
	});

	it('takes the executable bit from the unix external attributes', async () => {
		const [run, plain] = await list(
			craft([
				{ ...file('pkg/run.sh', 'sh'), os: 3, attrs: unixAttrs(0o100755) },
				{ ...file('pkg/note.txt', 'txt'), os: 0 }
			])
		);
		expect(run!.mode & 0o777).toBe(0o755);
		expect(plain!.mode).toBe(0o644);
	});

	it('reads ZIP64 records and entries that carry zip64 extra fields', async () => {
		const plain = bytes(5000, 9);
		const entries = await list(
			craft([file('pkg/a.txt', 'hello'), file('pkg/b.bin', plain, true)], true)
		);
		expect(entries.map((e) => e.path)).toEqual(['pkg/a.txt', 'pkg/b.bin']);
		expect(entries[1]!.size).toBe(5000);
		expect(await entries[1]!.read()).toEqual(plain);
	});

	it('reads a Blob by range and never requests the whole archive', async () => {
		const archive = craft([
			file('pkg/big.bin', bytes(1 << 20, 1)),
			file('pkg/small.txt', 'hi')
		]);
		const blob = new CountingBlob([archive]);
		const entries = await list(blob);
		const small = entries.find((e) => e.path === 'pkg/small.txt')!;
		expect(dec(await small.read())).toBe('hi');
		expect(blob.calls).toBeGreaterThan(0);
		expect(blob.bytesRead).toBeLessThan(128 * 1024);
	});

	it('stops a deflate bomb at the declared size, reading and streaming alike', async () => {
		const declared = 1 << 20;
		const archive = craft([
			file('pkg/bomb.bin', bytes(32 << 20, 0), true, { expanded: declared })
		]);
		const [entry] = await list(archive);
		expect(await ruleOf(() => entry!.read())).toBe('size-mismatch');

		let delivered = 0;
		const reader = entry!.stream().getReader();
		const failure = await ruleOf(async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return;
				delivered += value.byteLength;
			}
		});
		expect(failure).toBe('size-mismatch');
		expect(delivered).toBeLessThanOrEqual(declared);
	});

	it('allows names that differ only in case when asked', async () => {
		const archive = craft([file('pkg/A.txt', 'a'), file('pkg/a.txt', 'b')]);
		expect(await list(archive, LIMITS, { allowCaseCollision: true })).toHaveLength(2);
	});

	it('keeps a symlink whose target stays inside the archive when asked', async () => {
		const archive = craft([
			file('pkg/a.txt', 'hi'),
			{ name: 'pkg/link', data: enc('a.txt'), os: 3, attrs: unixAttrs(0o120777) }
		]);
		const link = (await list(archive, LIMITS, { links: 'keep' })).find((e) => e.isSymlink)!;
		expect(link.path).toBe('pkg/link');
		expect(dec(await link.read())).toBe('a.txt');
	});

	it('refuses a kept symlink whose target climbs out of the archive', async () => {
		const archive = craft([
			{ name: 'pkg/link', data: enc('../../etc'), os: 3, attrs: unixAttrs(0o120777) }
		]);
		expect(await ruleOf(() => list(archive, LIMITS, { links: 'keep' }))).toBe('symlink');
	});
});

describe('readZip refusals', () => {
	const big = (n: number) => bytes(n, 0);
	const rows: [string, Uint8Array, Partial<ArchiveLimits>, string, ZipOptions?][] = [
		['not-a-zip', new Uint8Array(100), {}, 'not-a-zip'],
		[
			'archive-too-large',
			craft([file('pkg/a.txt', 'hi')]),
			{ archiveBytes: 10 },
			'archive-too-large'
		],
		['encrypted', craft([file('pkg/a.txt', 'hi', false, { flags: 1 })]), {}, 'encrypted'],
		[
			'unsupported-compression',
			craft([{ name: 'pkg/a.txt', data: enc('hi'), method: 12, expanded: 2 }]),
			{},
			'unsupported-compression'
		],
		[
			'too-many-entries',
			craft([file('pkg/a.txt', 'a'), file('pkg/b.txt', 'b')]),
			{ entries: 1 },
			'too-many-entries'
		],
		['invalid-name', craft([file('pkg//x.txt', 'a')]), {}, 'invalid-name'],
		['path-traversal', craft([file('pkg/../x.txt', 'a')]), {}, 'path-traversal'],
		['absolute-path', craft([file('/pkg/x.txt', 'a')]), {}, 'absolute-path'],
		['drive-letter', craft([file('C:/x.txt', 'a')]), {}, 'drive-letter'],
		['backslash', craft([file('pkg\\x.txt', 'a')]), {}, 'backslash'],
		[
			'symlink',
			craft([{ name: 'pkg/link', data: enc('a.txt'), os: 3, attrs: unixAttrs(0o120777) }]),
			{},
			'symlink'
		],
		[
			'device-entry',
			craft([{ name: 'pkg/fifo', os: 3, attrs: unixAttrs(0o010644) }]),
			{},
			'device-entry'
		],
		[
			'duplicate-name',
			craft([file('pkg/a.txt', 'a'), file('pkg/a.txt', 'b')]),
			{},
			'duplicate-name'
		],
		[
			'case-collision',
			craft([file('pkg/A.txt', 'a'), file('pkg/a.txt', 'b')]),
			{},
			'case-collision'
		],
		[
			'overlap',
			craft([file('pkg/a.txt', 'hello world'), { ...file('pkg/b.txt', 'x'), offset: 4 }]),
			{},
			'overlap'
		],
		[
			'entry-too-large',
			craft([file('pkg/a.txt', 'hello world')]),
			{ entryBytes: 4 },
			'entry-too-large'
		],
		[
			'expanded-too-large',
			craft([file('pkg/a.txt', 'hello world')]),
			{ expandedBytes: 4 },
			'expanded-too-large'
		],
		['ratio', craft([file('pkg/a.txt', big(1 << 20), true)]), {}, 'ratio'],
		[
			'size-mismatch: stored entry with two sizes',
			craft([{ ...file('pkg/a.txt', 'abc'), expanded: 5 }]),
			{},
			'size-mismatch'
		],
		[
			'size-mismatch: directory with data',
			craft([{ name: 'pkg/', data: enc('x') }]),
			{},
			'size-mismatch'
		],
		[
			'size-mismatch: deflated data longer than declared',
			craft([file('pkg/a.txt', 'hello world', true, { expanded: 3 })]),
			{},
			'size-mismatch'
		],
		[
			'size-mismatch: deflated data that does not inflate',
			craft([{ ...file('pkg/a.txt', 'hello world', true), data: enc('not deflate data') }]),
			{},
			'size-mismatch'
		],
		['crc-mismatch', craft([file('pkg/a.txt', 'hi', false, { crc: 0 })]), {}, 'crc-mismatch']
	];

	it.each(rows)('refuses %s', async (_name, archive, override, rule) => {
		const limits = { ...LIMITS, ...override };
		expect(await ruleOf(() => readEvery(archive, limits))).toBe(rule);
	});

	it('reads small entries without a platform stream, which stalls workerd by the thousand', async () => {
		vi.stubGlobal('DecompressionStream', undefined);
		try {
			const [entry] = await list(zipSync({ 'a.txt': enc('a'.repeat(4096)) }));
			expect((await entry!.read()).byteLength).toBe(4096);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('names the entry a refusal is about', async () => {
		const archive = craft([file('pkg/a.txt', 'a'), file('pkg/a.txt', 'b')]);
		const error = await list(archive).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ArchiveRefused);
		expect((error as ArchiveRefused).detail).toEqual({
			rule: 'duplicate-name',
			entry: 'pkg/a.txt'
		});
	});
});

describe('inflate backends', () => {
	const runtime = globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } };
	const realBuiltin = runtime.process.getBuiltinModule;

	/** The zip module as a runtime with this `getBuiltinModule` would load it. */
	async function loadZip(getBuiltinModule: (id: string) => unknown) {
		runtime.process.getBuiltinModule = getBuiltinModule;
		try {
			vi.resetModules();
			return await import('../../src/archive/zip');
		} finally {
			runtime.process.getBuiltinModule = realBuiltin;
		}
	}

	/** The refusal rule, or 'ok', for reading the one entry of an archive. */
	async function ruleOf1(archive: Uint8Array, zip: typeof import('../../src/archive/zip')) {
		try {
			const out: ZipEntry[] = [];
			for await (const entry of zip.readZip(archive, LIMITS)) out.push(entry);
			await out[0]!.read();
			return 'ok';
		} catch (error) {
			return (error as { detail?: { rule?: string } }).detail?.rule ?? String(error);
		}
	}

	it('inflates through node:zlib when the runtime offers it', async () => {
		const requested: string[] = [];
		const zip = await loadZip((id) => {
			requested.push(id);
			return realBuiltin.call(runtime.process, id);
		});
		const content = enc('a'.repeat(4096));
		const archive = craft([
			{
				name: 'pkg/a.txt',
				data: deflateSync(content),
				method: 8,
				expanded: content.byteLength,
				crc: crcOf(content)
			}
		]);
		const out: ZipEntry[] = [];
		for await (const entry of zip.readZip(archive, LIMITS)) out.push(entry);
		const bytes = await out[0]!.read();
		expect(requested).toContain('node:zlib');
		expect(bytes).toEqual(content);
		expect(bytes.byteLength).toBe(bytes.buffer.byteLength);
	});

	it('refuses damaged deflate data with the same rule under either inflater', async () => {
		const native = await loadZip((id) => realBuiltin.call(runtime.process, id));
		const fallback = await loadZip(() => undefined);
		const rules = { native: [] as string[], fallback: [] as string[] };
		const contents = [
			enc('pack my box with five dozen liquor jugs. '.repeat(40)),
			bytes(5000, 0x61),
			new Uint8Array(0)
		];
		for (const content of contents) {
			const raw = deflateSync(content);
			const damaged: Uint8Array[] = [cat(raw, Uint8Array.of(1, 2, 3))];
			for (let k = 1; k <= Math.min(8, raw.length); k++) {
				damaged.push(raw.subarray(0, raw.length - k));
			}
			for (let i = 0; i < raw.length; i++) {
				for (const mask of [0x01, 0x5a, 0x80, 0xff]) {
					damaged.push(
						Uint8Array.from(raw, (byte, at) => (at === i ? byte ^ mask : byte))
					);
				}
			}
			for (const data of damaged) {
				const archive = craft([
					{
						name: 'pkg/a.txt',
						data,
						method: 8,
						expanded: content.byteLength,
						crc: crcOf(content)
					}
				]);
				rules.native.push(await ruleOf1(archive, native));
				rules.fallback.push(await ruleOf1(archive, fallback));
			}
		}
		expect(rules.native).toEqual(rules.fallback);
		expect(rules.native).toContain('size-mismatch');
	});
});

describe('readZipTree and stripTopDirectory', () => {
	const zipball = zipSync({
		'owner-repo-abc123/': new Uint8Array(0),
		'owner-repo-abc123/README.md': enc('readme'),
		'owner-repo-abc123/src/index.ts': enc('export {};')
	});

	it('strips the one wrapping folder with strip auto', async () => {
		const files: string[] = [];
		for await (const f of readZipTree(zipball, LIMITS, { strip: 'auto' })) files.push(f.path);
		expect(files).toEqual(['README.md', 'src/index.ts']);
	});

	it('keeps paths when the entries have no common folder', async () => {
		const archive = zipSync({ 'a.txt': enc('a'), 'pkg/b.txt': enc('b') });
		const files: string[] = [];
		for await (const f of readZipTree(archive, LIMITS, { strip: 'auto' })) files.push(f.path);
		expect(files).toEqual(['a.txt', 'pkg/b.txt']);
		expect(stripTopDirectory(await list(archive))).toBeUndefined();
	});

	it('strips a fixed number of components', async () => {
		const archive = zipSync({ 'a/b/c.txt': enc('c') });
		const files: string[] = [];
		for await (const f of readZipTree(archive, LIMITS, { strip: 2 })) files.push(f.path);
		expect(files).toEqual(['c.txt']);
	});

	it('refuses a file a fixed strip would move out of the tree, before yielding anything', async () => {
		const archive = zipSync({ 'pkg/a.txt': enc('a'), 'root.txt': enc('r') });
		const seen: string[] = [];
		const failure = await ruleOf(async () => {
			for await (const f of readZipTree(archive, LIMITS, { strip: 1 })) seen.push(f.path);
		});
		expect(failure).toBe('layout');
		expect(seen).toEqual([]);
	});

	it('carries the mode of each file into the tree', async () => {
		const archive = craft([{ ...file('pkg/run.sh', 'sh'), os: 3, attrs: unixAttrs(0o100755) }]);
		const modes: number[] = [];
		for await (const f of readZipTree(archive, LIMITS, { strip: 'auto' })) modes.push(f.mode);
		expect(modes).toEqual([0o755]);
	});

	it('hands back the raw deflate member of a deflated file when asked, and nothing else', async () => {
		const body = enc('<?php echo 1;\n'.repeat(400));
		const archive = zipSync({
			'pkg/a.php': [body, { level: 9 }],
			'pkg/b.txt': [enc('b'), { level: 0 }]
		});
		const found = new Map<string, { bytes: Uint8Array; deflated?: Uint8Array }>();
		for await (const f of readZipTree(archive, LIMITS, { strip: 'auto', deflated: true })) {
			found.set(f.path, f);
		}
		const a = found.get('a.php')!;
		expect(a.bytes).toEqual(body);
		expect(new Uint8Array(inflateRawSync(a.deflated!))).toEqual(body);
		expect(a.deflated!.byteLength).toBeLessThan(body.byteLength / 10);
		expect(found.get('b.txt')!.deflated).toBeUndefined();

		const plain: unknown[] = [];
		for await (const f of readZipTree(archive, LIMITS, { strip: 'auto' }))
			plain.push(f.deflated);
		expect(plain).toEqual([undefined, undefined]);
	});

	it('still refuses a bad checksum when the member is asked for', async () => {
		const archive = craft([file('pkg/a.txt', 'hi', true, { crc: 0 })]);
		const failure = await ruleOf(async () => {
			for await (const f of readZipTree(archive, LIMITS, { strip: 'auto', deflated: true })) {
				void f;
			}
		});
		expect(failure).toBe('crc-mismatch');
	});
});

const hasZip = spawnSync('zip', ['-v']).status === 0;

describe.skipIf(!hasZip)('archives made by the system zip command', () => {
	let dir: string;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'buildsmith-zip-'));
		mkdirSync(join(dir, 'pkg', 'sub'), { recursive: true });
		writeFileSync(join(dir, 'pkg', 'run.sh'), '#!/bin/sh\n');
		chmodSync(join(dir, 'pkg', 'run.sh'), 0o755);
		writeFileSync(join(dir, 'pkg', 'sub', 'data.txt'), 'data\n');
	});

	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it('reads the executable bit and contents the zip command wrote', async () => {
		expect(spawnSync('zip', ['-qr', 'plain.zip', 'pkg'], { cwd: dir }).status).toBe(0);
		const archive = new Uint8Array(readFileSync(join(dir, 'plain.zip')));
		const entries = await list(archive);
		const run = entries.find((e) => e.path === 'pkg/run.sh')!;
		expect(run.mode & 0o777).toBe(0o755);
		expect(dec(await entries.find((e) => e.path === 'pkg/sub/data.txt')!.read())).toBe(
			'data\n'
		);
	});

	it('refuses a symlink the zip command stored as a link', async () => {
		symlinkSync('run.sh', join(dir, 'pkg', 'link'));
		expect(spawnSync('zip', ['-qry', 'links.zip', 'pkg'], { cwd: dir }).status).toBe(0);
		const archive = new Uint8Array(readFileSync(join(dir, 'links.zip')));
		expect(await ruleOf(() => list(archive))).toBe('symlink');
	});
});
