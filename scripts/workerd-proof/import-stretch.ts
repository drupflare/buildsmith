// Finds where an import stops on a deployed Worker: one object per cell, each cell stretching one
// thing. Deploys a randomly named Worker and bucket to the logged-in account and deletes both.
// With --url it drives a rig deployed elsewhere, its token in TOKEN, and needs no account.
//
//   bun scripts/workerd-proof/import-stretch.ts --wrangler <bin> --state <dir> --cells a,b
//   TOKEN=... bun import-stretch.js --url <rig> --state <dir> --cells a,b

import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function flag(name: string): string {
	const value = process.argv[process.argv.indexOf(`--${name}`) + 1];
	if (!process.argv.includes(`--${name}`) || value === undefined) {
		throw new Error(`pass --${name}`);
	}
	return value;
}

const attached = process.argv.includes('--url') ? flag('url') : undefined;
const wrangler = attached ? '' : resolve(flag('wrangler'));
const state = resolve(flag('state'));
const cells = flag('cells').split(',');
const name = attached
	? new URL(attached).hostname.split('.')[0]!
	: `buildsmith-import-${randomBytes(4).toString('hex')}`;
const token = process.env.TOKEN ?? randomBytes(24).toString('hex');
const KiB = 1024;
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const FILES = 'site/sites/default/files';
mkdirSync(state, { recursive: true });

/** `total` bytes made of one block over and over, without holding them. */
function repeated(block: Uint8Array, total: number): ReadableStream<Uint8Array> {
	let left = total;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (left <= 0) return controller.close();
			const part = block.subarray(0, Math.min(block.byteLength, left));
			left -= part.byteLength;
			controller.enqueue(part);
		}
	});
}

const zeros = new Uint8Array(MiB);
// half noise and half zeros, so it compresses about two to one and matches still cost something
const half = new Uint8Array(MiB);
for (let at = 0; at < MiB; at += 64 * KiB) half.set(randomBytes(32 * KiB), at);
const small = new TextEncoder().encode('<?php\n// a file\n'.repeat(8));

function many(count: number, dir: string): () => Generator<TarWriteEntry> {
	return function* () {
		for (let i = 0; i < count; i++) {
			yield { path: `${dir}/d${i % 500}/f${i}.php`, size: small.byteLength, body: small };
		}
	};
}
function big(count: number, size: number, block: Uint8Array): () => Generator<TarWriteEntry> {
	return function* () {
		for (let i = 0; i < count; i++) {
			yield { path: `${FILES}/big${i}.bin`, size, body: repeated(block, size) };
		}
	};
}
function kept(size: number): () => Generator<TarWriteEntry> {
	return function* () {
		yield { path: 'site/kept.bin', size, body: repeated(half, size) };
	};
}

interface Cell {
	archive: string;
	entries: () => Generator<TarWriteEntry>;
	calls: ('inspect' | 'import')[];
	query?: string;
	/** Reads the upload back through a zip instead of a tar.gz. */
	zip?: number;
}

const ONE_STEP = `&stepBytes=${2 ** 50}&stepFiles=${2 ** 40}&sink=discard`;
const CELLS: Record<string, Cell> = {
	// cpu: how much one call can inflate
	'cpu-real-1g': {
		archive: 'real1',
		entries: big(1, GiB, half),
		calls: ['import'],
		query: ONE_STEP
	},
	'cpu-zero-32g': {
		archive: 'zero32',
		entries: big(8, 4 * GiB, zeros),
		calls: ['import'],
		query: ONE_STEP
	},
	'cpu-zero-128g': {
		archive: 'zero128',
		entries: big(32, 4 * GiB, zeros),
		calls: ['import'],
		query: ONE_STEP
	},
	'cpu-real-8g': {
		archive: 'real8',
		entries: big(8, GiB, half),
		calls: ['import'],
		query: ONE_STEP
	},
	// subrequests: one put per diverted file in one call, then the default cap
	'puts-15k-onestep': {
		archive: 'puts15k',
		entries: many(15_000, FILES),
		calls: ['import'],
		query: `&stepFiles=${2 ** 40}`
	},
	'puts-15k-default': { archive: 'puts15k', entries: many(15_000, FILES), calls: ['import'] },
	// memory: files kept in the tree, a zip's directory, and one large kept file
	'tree-100k': { archive: 'tree100k', entries: many(100_000, 'site'), calls: ['import'] },
	'tree-300k': { archive: 'tree300k', entries: many(300_000, 'site'), calls: ['import'] },
	'zip-100k': { archive: 'zip100k', entries: many(0, 'site'), calls: ['inspect'], zip: 100_000 },
	'zip-400k': { archive: 'zip400k', entries: many(0, 'site'), calls: ['inspect'], zip: 400_000 },
	'kept-32m': { archive: 'kept32', entries: kept(32 * MiB), calls: ['import'] },
	'kept-64m': { archive: 'kept64', entries: kept(64 * MiB), calls: ['import'] },
	'kept-128m': { archive: 'kept128', entries: kept(128 * MiB), calls: ['import'] },
	'kept-240m': { archive: 'kept240', entries: kept(240 * MiB), calls: ['import'] }
};

async function build(cell: Cell): Promise<string> {
	const file = join(state, `${cell.archive}.${cell.zip ? 'zip' : 'tar.gz'}`);
	if (existsSync(file)) return file;
	if (cell.zip) {
		const { zipSync } = await import('fflate');
		const files: Record<string, Uint8Array> = {};
		for (let i = 0; i < cell.zip; i++) files[`site/d${i % 500}/f${i}.php`] = small;
		writeFileSync(file, zipSync(files, { level: 1 }));
		return file;
	}
	const stream = tarStream(cell.entries()) as ReadableStream<Uint8Array<ArrayBuffer>>;
	const out = createWriteStream(`${file}.part`);
	for await (const chunk of stream.pipeThrough(new CompressionStream('gzip'))) {
		if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
	}
	await new Promise((r) => out.end(r));
	spawnSync('mv', [`${file}.part`, file]);
	return file;
}

const log = createWriteStream(join(state, 'wrangler.log'), { flags: 'a' });
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
function once(args: string[]): string {
	const done = spawnSync(wrangler, args, { cwd: state, encoding: 'utf8', env });
	log.write(done.stdout + done.stderr);
	if (done.status !== 0)
		throw new Error(`wrangler ${args.join(' ')}: ${done.stderr.slice(-600)}`);
	return done.stdout;
}

const config = join(state, 'wrangler.json');

/** Deploys the rig and tails it; answers its url and how to take it down. */
function deploy(): { url: string; down: () => Promise<void> } {
	writeFileSync(
		config,
		JSON.stringify({
			name,
			main: join(import.meta.dirname, 'import-worker.ts'),
			compatibility_date: '2026-08-01',
			compatibility_flags: ['nodejs_compat'],
			workers_dev: true,
			vars: { TOKEN: token },
			limits: { cpu_ms: 300_000 },
			durable_objects: { bindings: [{ name: 'IMPORTER', class_name: 'ImportObject' }] },
			migrations: [{ tag: 'v1', new_sqlite_classes: ['ImportObject'] }],
			r2_buckets: [{ binding: 'BUCKET', bucket_name: name }]
		})
	);
	console.log(
		`deploying ${name}; if this stops early, delete the worker and bucket of that name`
	);
	once(['r2', 'bucket', 'create', name]);
	const url = /https:\/\/\S+\.workers\.dev/.exec(once(['deploy', '--config', config]))![0];
	const tail = spawn(wrangler, ['tail', name, '--format', 'json', '--config', config], {
		cwd: state,
		env
	});
	const tailFile = createWriteStream(join(state, `tail-${Date.now()}.json`));
	tail.stdout.on('data', (chunk: Buffer) => tailFile.write(chunk));
	const down = async () => {
		tail.kill('SIGINT');
		for (let i = 0; i < 200; i++) {
			const purged = (await (await fetch(at('/purge'))).json()) as { more: boolean };
			if (!purged.more) break;
		}
		once(['delete', '--name', name, '--force', '--config', config]);
		once(['r2', 'bucket', 'delete', name]);
		console.log('deleted', name);
	};
	return { url, down };
}

const { url, down } = attached ? { url: attached, down: async () => {} } : deploy();

const at = (path: string, extra = '') => `${url}${path}?token=${token}${extra}`;

async function upload(file: string, key: string): Promise<number> {
	const source = Bun.file(file);
	const uploadId = await (await fetch(at('/mpu/create', `&key=${key}`))).text();
	const parts: unknown[] = [];
	const PART = 90 * MiB;
	for (let part = 1, from = 0; from < source.size; part++, from += PART) {
		const body = new Uint8Array(await source.slice(from, from + PART).arrayBuffer());
		const response = await fetch(
			at('/mpu/part', `&key=${key}&upload=${uploadId}&part=${part}`),
			{
				method: 'PUT',
				body
			}
		);
		if (!response.ok) throw new Error(`part ${part}: ${response.status}`);
		parts.push(await response.json());
	}
	await fetch(at('/mpu/complete', `&key=${key}&upload=${uploadId}`), {
		method: 'POST',
		body: JSON.stringify(parts)
	});
	return source.size;
}

const rows: unknown[] = [];
try {
	for (let i = 0; i < 60; i++) {
		if (
			await fetch(`${url}/health`).then(
				(r) => r.ok,
				() => false
			)
		)
			break;
		await Bun.sleep(1000);
	}
	await Bun.sleep(8000);
	const uploaded = new Set<string>();
	for (const id of cells) {
		const cell = CELLS[id]!;
		const built = Date.now();
		const file = await build(cell);
		const key = cell.archive;
		let bytes = Bun.file(file).size;
		if (!uploaded.has(key)) bytes = await upload(file, key);
		uploaded.add(key);
		console.log(
			id,
			'archive',
			(bytes / MiB).toFixed(0),
			'MiB, ready in',
			(Date.now() - built) / 1000
		);
		for (const call of cell.calls) {
			const seconds: number[] = [];
			let last: Record<string, unknown> = {};
			for (let step = 0; step < 100; step++) {
				const started = Date.now();
				// a dropped connection is a row of its own, so the cells after it still run
				const response = await fetch(
					at(`/${call}`, `&cell=${id}&key=${key}${cell.query ?? ''}`),
					{ timeout: false } as RequestInit
				).catch((error: unknown) => Response.json({ network: String(error) }));
				const text = await response.text();
				seconds.push(Math.round((Date.now() - started) / 100) / 10);
				try {
					last = JSON.parse(text) as Record<string, unknown>;
				} catch {
					last = { http: response.status, body: text.slice(0, 200) };
				}
				if (last.done !== false) break;
			}
			const row = {
				cell: id,
				call,
				steps: seconds.length,
				longest: Math.max(...seconds),
				total: Math.round(seconds.reduce((a, b) => a + b, 0) * 10) / 10,
				result: last
			};
			rows.push(row);
			console.log(JSON.stringify(row));
			writeFileSync(join(state, `rows-${name}.json`), JSON.stringify(rows, null, 1));
		}
		await fetch(at('/drop', `&cell=${id}`)).catch(() => undefined);
	}
	await Bun.sleep(20_000);
} finally {
	await down();
}
