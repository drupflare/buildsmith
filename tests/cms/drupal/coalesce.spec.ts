import { LOAD_VERSION } from '@drupflare/anachron';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { coalesceExtensions, coalesceTree } from '../../../src/cms/drupal/coalesce';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { TreeHandle } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes, readBytes } from '../../../src/storage/cas';
import { makeTree } from '../../utils/tree';

const enc = new TextEncoder();
const PNG = Uint8Array.from([137, 80, 78, 71, 0, 13, 10, 26]);
const ADD_INDEX = "<?php\n$schema->addIndex('t', 'i', ['c']);\n";

const LEGACY = {
	'modules/block/block.info': 'name = Block\ncore = 7.x\n',
	'modules/block/block.module': '<?php\n$s{0};\n'
};

const CURRENT = {
	'modules/mod/mod.info.yml': 'name: Mod\ntype: module\ncore_version_requirement: ^11\n',
	'modules/mod/mod.module': ADD_INDEX,
	'modules/mod/logo.png': PNG
};

function tree(record: Record<string, string | Uint8Array>): Map<string, Uint8Array> {
	return new Map(
		Object.entries(record).map(([path, content]) => [
			path,
			typeof content === 'string' ? enc.encode(content) : content
		])
	);
}

function text(files: Map<string, Uint8Array>, path: string): string | undefined {
	const bytes = files.get(path);
	return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

async function read(
	host: ReturnType<typeof createMemoryHost>,
	handle: TreeHandle,
	path: string
): Promise<Uint8Array | undefined> {
	const manifest = await host.trees.get(handle.digest);
	const entry = manifest?.entries.find((e) => e.path === path);
	if (entry?.digest === undefined) return undefined;
	return (await readBytes(host.blobs, entry.digest)) ?? undefined;
}

describe('coalesceExtensions', () => {
	it('returns current code byte for byte and needs no runtime', () => {
		const input = tree(CURRENT);
		const { files, report } = coalesceExtensions(input);
		expect([...files.keys()].sort()).toEqual([...input.keys()].sort());
		for (const [path, bytes] of input) expect(files.get(path)).toEqual(bytes);
		expect(report.changed).toEqual([]);
		expect(report.needsRuntime).toBe(false);
		expect(report.loadVersion).toBe(LOAD_VERSION);
	});

	it('writes the .info.yml beside a legacy .info and rewrites its syntax', () => {
		const { files, report } = coalesceExtensions(tree(LEGACY));
		expect(files.has('modules/block/block.info.yml')).toBe(true);
		expect(text(files, 'modules/block/block.module')).toContain('$s[0];');
		expect(report.converted.map((c) => c.name)).toContain('block');
		expect(report.needsRuntime).toBe(true);
		expect(report.changed).toEqual(
			expect.arrayContaining(['modules/block/block.info.yml', 'modules/block/block.module'])
		);
	});

	it('applies the Drupal 7 call rewrites to legacy code and not to current code beside it', () => {
		const input = tree({ ...LEGACY, ...CURRENT, 'modules/block/add.module': ADD_INDEX });
		const { files } = coalesceExtensions(input);
		expect(text(files, 'modules/block/add.module')).toContain('db_index_spec(');
		expect(files.get('modules/mod/mod.module')).toEqual(input.get('modules/mod/mod.module'));
	});

	it('moves an aliased legacy module with its binary files, byte for byte', () => {
		const { files, report } = coalesceExtensions(
			tree({
				...LEGACY,
				'modules/views/views.info': 'name = Views\ncore = 7.x\n',
				'modules/views/views.module': '<?php\nfunction drupal_flush_all_caches() {}\n',
				'modules/views/logo.png': PNG
			})
		);
		expect(report.renameCoreCollisions).toBe(true);
		expect(report.moved.map((m) => m.path)).toContain('modules/anachron_views');
		expect(files.get('modules/anachron_views/logo.png')).toEqual(PNG);
		expect(files.has('modules/views/logo.png')).toBe(false);
		expect(text(files, 'modules/anachron_views/anachron_views.module')).toContain(
			'function anachron_drupal_flush_all_caches() {}'
		);
	});

	it('adds the return types core declares and records it', () => {
		const source =
			'<?php\nclass A implements \\IteratorAggregate {\n  public function getIterator() { return new \\ArrayIterator([]); }\n}\n';
		const { files, report } = coalesceExtensions(
			tree({ ...LEGACY, 'modules/block/block.module': source })
		);
		expect(report.returnTypes.methods).toBeGreaterThan(0);
		expect(text(files, 'modules/block/block.module')).toContain('getIterator(): \\Traversable');
	});

	it('leaves the rename switch off and the names as they are when no module is aliased', () => {
		const { files, report } = coalesceExtensions(
			tree({
				...LEGACY,
				'modules/block/block.module': '<?php\nfunction drupal_flush_all_caches() {}\n'
			})
		);
		expect(report.renameCoreCollisions).toBe(false);
		expect(text(files, 'modules/block/block.module')).toContain(
			'function drupal_flush_all_caches() {}'
		);
	});

	it('names the contrib release for a dropped core module the tree depends on', () => {
		const info = (name: string, ...dependencies: string[]) =>
			[
				`name = ${name}`,
				'core = 7.x',
				...dependencies.map((d) => `dependencies[] = ${d}`),
				''
			].join('\n');
		const { report } = coalesceExtensions(
			tree({
				'modules/data/data.info': info('data', 'rdf', 'drupal:forum', 'views', 'tracker'),
				'modules/data/data.module': '<?php\n',
				'modules/tracker/tracker.info': info('tracker'),
				'modules/tracker/tracker.module': '<?php\n'
			})
		);
		expect(report.requires).toEqual({ 'drupal/forum': '1.0.6', 'drupal/rdf': '4.0.1' });
	});

	it('keeps the bytes of a file that is not utf-8 around its rewrite', () => {
		// 0xe9 alone is latin-1, not utf-8
		const source = Uint8Array.from('<?php\n// caf\xe9\n$s{0};\n', (c) => c.charCodeAt(0));
		const { files } = coalesceExtensions(
			tree({ ...LEGACY, 'modules/block/block.module': source })
		);
		const out = files.get('modules/block/block.module')!;
		expect(out.includes(0xe9)).toBe(true);
		expect(new TextDecoder().decode(out)).toContain('$s[0];');
	});

	it('records a use anachron refuses and does not fail the run', () => {
		const { files, report } = coalesceExtensions(
			tree({
				...LEGACY,
				'modules/block/block.module': '<?php\nclass A { const T = REQUEST_TIME; }\n'
			})
		);
		expect(files.has('modules/block/block.info.yml')).toBe(true);
		expect(report.refused).toEqual([
			expect.objectContaining({ file: 'modules/block/block.module' })
		]);
	});

	it('keeps a .info beside its .info.yml out of the legacy rewrite', () => {
		const input = tree({
			'modules/mod/mod.info.yml': CURRENT['modules/mod/mod.info.yml'],
			'modules/mod/mod.info': 'name = Mod\n',
			'modules/mod/mod.module': ADD_INDEX,
			'modules/mod/template.html.twig': '{{ x }}'
		});
		const { files, report } = coalesceExtensions(input);
		expect(files.get('modules/mod/mod.info')).toEqual(input.get('modules/mod/mod.info'));
		expect(files.get('modules/mod/mod.module')).toEqual(input.get('modules/mod/mod.module'));
		expect(files.get('modules/mod/template.html.twig')).toEqual(
			input.get('modules/mod/template.html.twig')
		);
		expect(report.needsRuntime).toBe(false);
	});

	it('gives the same output for the same input', () => {
		const input = tree({ ...LEGACY, ...CURRENT });
		const first = coalesceExtensions(input);
		const second = coalesceExtensions(input);
		expect([...second.files]).toEqual([...first.files]);
		expect(second.report).toEqual(first.report);
	});
});

describe('coalesceTree', () => {
	it('stores the coalesced tree and leaves the input tree as it was', async () => {
		const host = createMemoryHost();
		const { handle, manifest } = await makeTree(host, LEGACY);
		const out = await coalesceTree({
			tree: handle,
			host,
			meter: new BudgetMeter(defaultBudget())
		});

		expect(out.tree.digest).not.toBe(handle.digest);
		expect(await host.trees.get(handle.digest)).toEqual(manifest);
		const yml = await read(host, out.tree, 'modules/block/block.info.yml');
		const parsed = parseYaml(new TextDecoder().decode(yml)) as {
			name?: unknown;
			type?: unknown;
		};
		expect(parsed).toMatchObject({ name: 'Block', type: 'module' });
	});

	it('returns the same handle when the tree comes back unchanged', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, CURRENT);
		const out = await coalesceTree({
			tree: handle,
			host,
			meter: new BudgetMeter(defaultBudget())
		});
		expect(out.tree.digest).toBe(handle.digest);
		expect(out.report.needsRuntime).toBe(false);
	});

	it('keeps the executable bit of a file it rewrites', async () => {
		const host = createMemoryHost();
		const stored = [
			['modules/block/block.info', '100644', LEGACY['modules/block/block.info']],
			['modules/block/block.module', '100755', LEGACY['modules/block/block.module']]
		] as const;
		const entries = [];
		for (const [path, mode, content] of stored) {
			const bytes = enc.encode(content);
			entries.push({
				path,
				mode,
				size: bytes.byteLength,
				digest: await putBytes(host.blobs, bytes)
			});
		}
		const handle = { digest: (await host.trees.put(entries)).digest };
		const out = await coalesceTree({
			tree: handle,
			host,
			meter: new BudgetMeter(defaultBudget())
		});
		const manifest = await host.trees.get(out.tree.digest);
		expect(manifest?.entries.find((e) => e.path === 'modules/block/block.module')?.mode).toBe(
			'100755'
		);
	});

	it('counts the output files on the meter', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, LEGACY);
		const meter = new BudgetMeter(defaultBudget());
		const out = await coalesceTree({ tree: handle, host, meter });
		expect(meter.used.files).toBe((await host.trees.get(out.tree.digest))?.entries.length);
	});

	it('refuses a tree the memory budget cannot hold', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, LEGACY);
		const meter = new BudgetMeter({ ...defaultBudget(), maxMemoryBytes: 16 });
		await expect(coalesceTree({ tree: handle, host, meter })).rejects.toMatchObject({
			code: 'BudgetExhausted'
		});
	});

	it('refuses a tree whose content is missing from the store', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, LEGACY);
		await expect(
			coalesceTree({
				tree: handle,
				host: { ...host, blobs: { ...host.blobs, get: async () => null } },
				meter: new BudgetMeter(defaultBudget())
			})
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});
});
