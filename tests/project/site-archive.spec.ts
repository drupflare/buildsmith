import { tarStream, type TarWriteEntry } from '@drupflare/untarl';
import { gzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { Digest } from '../../src/core/hash';
import { createMemoryHost } from '../../src/hosts/memory';
import { readSiteArchive } from '../../src/project/site-archive';

const enc = (text: string) => new TextEncoder().encode(text);

async function tarOf(entries: TarWriteEntry[]): Promise<Uint8Array> {
	return new Uint8Array(await new Response(tarStream(entries)).arrayBuffer());
}

function meter(overrides: Partial<ReturnType<typeof defaultBudget>> = {}): BudgetMeter {
	return new BudgetMeter({ ...defaultBudget('latency'), ...overrides });
}

async function store(archive: Uint8Array | ReadableStream<Uint8Array>, budget = meter()) {
	const host = createMemoryHost();
	return readSiteArchive(archive, host, budget);
}

describe('readSiteArchive', () => {
	it('stores a zip with its folder layout', async () => {
		const manifest = await store(
			zipSync({
				'public_html/index.php': enc('<?php'),
				'mysql/database.sql': enc('CREATE TABLE t (id int);')
			})
		);
		expect(manifest.entries.map((entry) => entry.path)).toEqual([
			'mysql/database.sql',
			'public_html/index.php'
		]);
		expect(manifest.entries[1]).toMatchObject({ mode: '100644', size: 5 });
	});

	it('expands a nested code archive into a folder named after it', async () => {
		const code = gzipSync(await tarOf([{ path: 'index.php', body: enc('<?php') }]));
		const outer = gzipSync(
			await tarOf([
				{ path: 'code.tar.gz', body: code },
				{ path: 'backup.sql', body: enc('CREATE TABLE t (id int);') }
			])
		);
		const manifest = await store(outer);
		expect(manifest.entries.map((entry) => entry.path)).toEqual([
			'backup.sql',
			'code/index.php'
		]);
	});

	it('keeps a symlink that stays inside the tree', async () => {
		const manifest = await store(
			await tarOf([
				{ path: 'public_html/a.php', body: enc('<?php') },
				{ path: 'public_html/link.php', type: 'symlink', linkTarget: 'a.php' }
			])
		);
		expect(
			manifest.entries.find((entry) => entry.path === 'public_html/link.php')
		).toMatchObject({
			mode: '120000',
			target: 'a.php'
		});
	});

	it('refuses a symlink that climbs out of the tree', async () => {
		const archive = await tarOf([
			{ path: 'link.php', type: 'symlink', linkTarget: '../../etc/passwd' }
		]);
		await expect(store(archive)).rejects.toMatchObject({
			code: 'PolicyDenied',
			message: expect.stringContaining('escapes the root')
		});
	});

	it('refuses a traversal entry in a zip', async () => {
		await expect(store(zipSync({ '../evil.php': enc('<?php') }))).rejects.toMatchObject({
			code: 'PolicyDenied',
			message: expect.stringContaining('path-traversal')
		});
	});

	it('refuses an archive that expands past the budget', async () => {
		const archive = zipSync({ 'big.sql': new Uint8Array(4096) });
		await expect(store(archive, meter({ maxExpandedBytes: 1024 }))).rejects.toMatchObject({
			code: 'PolicyDenied',
			message: expect.stringContaining('expanded-too-large')
		});
	});

	it('reads a stream the same as its bytes', async () => {
		const bytes = zipSync({ 'index.php': enc('<?php') });
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			}
		});
		const manifest = await store(stream);
		expect(manifest.entries.map((entry) => entry.path)).toEqual(['index.php']);
	});

	it.each(['.zip', '...zip'])('refuses a nested archive named %s', async (name) => {
		const outer = await tarOf([{ path: name, body: zipSync({ 'index.php': enc('<?php') }) }]);
		await expect(store(outer)).rejects.toMatchObject({
			code: 'PolicyDenied',
			message: expect.stringContaining('unsafe path')
		});
	});

	it.each(['.zip', '...zip'])(
		'refuses a nested archive named %s when the tree store does not check paths',
		async (name) => {
			const host = createMemoryHost({
				trees: {
					put: async (entries) => ({
						entries: [...entries],
						digest: 'sha256:0' as Digest
					}),
					get: async () => null
				}
			});
			const outer = await tarOf([
				{ path: name, body: zipSync({ 'index.php': enc('<?php') }) }
			]);
			await expect(readSiteArchive(outer, host, meter())).rejects.toMatchObject({
				code: 'PolicyDenied',
				message: expect.stringContaining('unsafe path')
			});
		}
	);

	it('refuses bytes that are neither a zip, a tar nor a gzip', async () => {
		await expect(store(enc('just some text, no archive here'))).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});
