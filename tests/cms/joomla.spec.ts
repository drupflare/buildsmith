import { crc32, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
	fetchJoomlaTree,
	INSTALL_OPERATION,
	installJoomla,
	JOOMLA_INSTALL_SCRIPT,
	JOOMLA_RELEASES,
	joomlaRelease,
	parseJoomlaManifest,
	parseUpdateFeed,
	parseXml,
	pickUpdate,
	resolveExtension,
	type ExtensionSource
} from '../../src/cms/joomla';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { digestOf } from '../../src/core/hash';
import type { ExecutionJob, ExecutionResult, Runner } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { putBytes } from '../../src/storage/cas';
import { makeTree } from '../utils/tree';

const enc = new TextEncoder();
const RESULT = 'tmp/buildsmith-result.json';

/** A stored (uncompressed) ZIP holding `files`. */
function zipOf(files: Record<string, string>): Uint8Array {
	const locals: Uint8Array[] = [];
	const centrals: Uint8Array[] = [];
	let offset = 0;
	for (const [name, text] of Object.entries(files)) {
		const data = enc.encode(text);
		const nameBytes = enc.encode(name);
		const crc = crc32(data) >>> 0;
		const head = new DataView(new ArrayBuffer(30));
		head.setUint32(0, 0x04034b50, true);
		head.setUint16(4, 20, true);
		head.setUint16(12, 0x21, true);
		head.setUint32(14, crc, true);
		head.setUint32(18, data.length, true);
		head.setUint32(22, data.length, true);
		head.setUint16(26, nameBytes.length, true);
		const central = new DataView(new ArrayBuffer(46));
		central.setUint32(0, 0x02014b50, true);
		central.setUint16(4, (3 << 8) | 20, true);
		central.setUint16(6, 20, true);
		central.setUint16(14, 0x21, true);
		central.setUint32(16, crc, true);
		central.setUint32(20, data.length, true);
		central.setUint32(24, data.length, true);
		central.setUint16(28, nameBytes.length, true);
		central.setUint32(38, (0o100644 << 16) >>> 0, true);
		central.setUint32(42, offset, true);
		locals.push(new Uint8Array(head.buffer), nameBytes, data);
		centrals.push(new Uint8Array(central.buffer), nameBytes);
		offset += 30 + nameBytes.length + data.length;
	}
	const count = Object.keys(files).length;
	const cdSize = centrals.reduce((n, c) => n + c.length, 0);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, count, true);
	end.setUint16(10, count, true);
	end.setUint32(12, cdSize, true);
	end.setUint32(16, offset, true);
	return concat([...locals, ...centrals, new Uint8Array(end.buffer)]);
}

/** A gzipped ustar archive holding `files`, each under `top/` when given. */
function tarGzOf(files: Record<string, string>, top?: string): Uint8Array {
	const blocks: Uint8Array[] = [];
	for (const [name, text] of Object.entries(files)) {
		const data = enc.encode(text);
		const header = new Uint8Array(512);
		header.set(enc.encode(top ? `${top}/${name}` : name).subarray(0, 100), 0);
		header.set(enc.encode('0000644\0'), 100);
		header.set(enc.encode('0000000\0'), 108);
		header.set(enc.encode('0000000\0'), 116);
		header.set(enc.encode(`${data.length.toString(8).padStart(11, '0')}\0`), 124);
		header.set(enc.encode('00000000000\0'), 136);
		header.fill(0x20, 148, 156);
		header[156] = 0x30;
		header.set(enc.encode('ustar\0'), 257);
		header.set(enc.encode('00'), 263);
		let sum = 0;
		for (const byte of header) sum += byte;
		header.set(enc.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
		const body = new Uint8Array(Math.ceil(data.length / 512) * 512);
		body.set(data);
		blocks.push(header, body);
	}
	blocks.push(new Uint8Array(1024));
	return gzipSync(concat(blocks));
}

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

const COMPONENT = `<?xml version="1.0" encoding="utf-8"?>
<extension type="component" method="upgrade">
	<name>com_bsprobe</name>
	<version>1.0.0</version>
	<scriptfile>script.php</scriptfile>
	<files folder="site"><filename>bsprobe.php</filename></files>
</extension>`;

const PROBE_FILES = {
	'bsprobe.xml': COMPONENT,
	'script.php': '<?php',
	'site/bsprobe.php': '<?php echo 1;'
};

/** A fake fetch. A route is a body, a status, or a redirect to another URL. */
type Route = string | Uint8Array | { status: number } | { redirect: string };
function fetchOf(routes: Record<string, Route>): typeof fetch {
	return (async (input: RequestInfo | URL) => {
		const route = routes[String(input)];
		if (route === undefined) return new Response('', { status: 404 });
		if (typeof route === 'string' || route instanceof Uint8Array) {
			return new Response(route, { status: 200 });
		}
		if ('redirect' in route) {
			return new Response(null, { status: 302, headers: { location: route.redirect } });
		}
		return new Response('', { status: route.status });
	}) as typeof fetch;
}

function fakeRunner(host: ReturnType<typeof createMemoryHost>, report: unknown, exitCode = 0) {
	const jobs: ExecutionJob[] = [];
	const runner: Runner = {
		capabilities: [{ language: 'php', operations: [INSTALL_OPERATION] }],
		async run(job) {
			jobs.push(job);
			const digest = await putBytes(host.blobs, enc.encode(JSON.stringify(report)));
			const result: ExecutionResult = {
				exitCode,
				done: true,
				outputs: { [RESULT]: digest },
				stderr: exitCode === 0 ? '' : 'Fatal: no table',
				wallMs: 1,
				limits: { memoryBytes: job.limits.memoryBytes }
			};
			return result;
		}
	};
	return { runner, jobs };
}

const JOOMLA_TREE = {
	'installation/src/Model/SetupModel.php': '<?php',
	'libraries/vendor/autoload.php': '<?php',
	'index.php': '<?php'
};

describe('parseXml', () => {
	it('decodes predefined and numeric references and drops comments', () => {
		const { root } = parseXml('<a x="1 &amp; 2"><!-- note --><b>&lt;&#65;&#x42;</b></a>');
		expect(root.attrs.x).toBe('1 & 2');
		expect(root.children[0]!.text).toBe('<AB');
	});

	it('never expands an external entity', () => {
		const xml = '<!DOCTYPE a [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>';
		const { root, doctype } = parseXml(xml);
		expect(doctype).toBe(true);
		expect(root.text).toBe('&e;');
	});

	it('refuses a document that is not well formed', () => {
		expect(() => parseXml('<a><b></a>')).toThrow(/not well-formed/);
	});
});

describe('parseJoomlaManifest', () => {
	it('reads a component and its install roots', () => {
		expect(parseJoomlaManifest(COMPONENT)).toMatchObject({
			root: 'extension',
			type: 'component',
			name: 'com_bsprobe',
			element: 'com_bsprobe',
			version: '1.0.0',
			scriptfile: 'script.php',
			roots: ['components/com_bsprobe'],
			notes: []
		});
	});

	it('adds the administrator root only when the manifest declares administration files', () => {
		const xml = COMPONENT.replace(
			'</extension>',
			'<administration><files folder="admin"/></administration></extension>'
		);
		expect(parseJoomlaManifest(xml).roots).toEqual([
			'components/com_bsprobe',
			'administrator/components/com_bsprobe'
		]);
	});

	it('places plugins by group and modules by client', () => {
		const plugin = parseJoomlaManifest(
			'<extension type="plugin" group="system" method="upgrade"><name>PLG</name><element>bsx</element><version>1</version></extension>'
		);
		expect(plugin.roots).toEqual(['plugins/system/bsx']);
		const module = parseJoomlaManifest(
			'<extension type="module" client="administrator"><name>Mod</name><element>mod_x</element></extension>'
		);
		expect(module.roots).toEqual(['administrator/modules/mod_x']);
	});

	it('reads a legacy 1.5 manifest and notes it instead of refusing it', () => {
		const m = parseJoomlaManifest(
			'<install type="module" version="1.5.0" client="site"><name>mod_old</name><files><filename module="mod_old">mod_old.php</filename></files></install>'
		);
		expect(m.root).toBe('install');
		expect(m.type).toBe('module');
		expect(m.roots).toEqual(['modules/mod_old']);
		expect(m.notes).toEqual(['legacy root <install>', 'legacy schema version 1.5.0']);
	});

	it('gives a package no roots of its own', () => {
		expect(
			parseJoomlaManifest('<extension type="package"><name>pkg</name></extension>').roots
		).toEqual([]);
	});

	it('refuses a document whose root is not an extension manifest', () => {
		expect(() => parseJoomlaManifest('<updates/>')).toThrow(/not an extension manifest/);
	});
});

describe('update feeds', () => {
	const FEED = `<updates>
	<update><name>X</name><version>1.4.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-1.4.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="5.*"/></update>
	<update><name>X</name><version>2.0.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-2.0.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="6.*"/></update>
	<update><name>X</name><version>1.5.0</version>
		<downloads><downloadurl type="full" format="zip">https://example.test/x-1.5.zip</downloadurl></downloads>
		<targetplatform name="joomla" version="5.*"/></update>
	<update><name>X</name><version>9.0.0</version><targetplatform name="joomla" version="5.*"/></update>
</updates>`;

	it('picks the newest release for the Joomla major', () => {
		const entries = parseUpdateFeed(FEED);
		expect(pickUpdate(entries, 5)?.url).toBe('https://example.test/x-1.5.zip');
		expect(pickUpdate(entries, 6)?.version).toBe('2.0.0');
		expect(pickUpdate(entries, 4)).toBeUndefined();
	});
});

describe('pinned releases', () => {
	it('pins one release per major with a 64-digit digest', () => {
		for (const major of [3, 4, 5, 6] as const) {
			const r = JOOMLA_RELEASES[major];
			expect(r.major).toBe(major);
			expect(r.url).toContain(`/releases/download/${r.version}/`);
			expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
		}
		expect(JOOMLA_RELEASES[6].format).toBe('tar.gz');
		expect(() => joomlaRelease(7)).toThrow(/no Joomla 7 release/);
	});
});

describe('resolveExtension', () => {
	const host = () => createMemoryHost();
	const meter = () => new BudgetMeter(defaultBudget());

	it('resolves a directory source and finds the manifest at the root', async () => {
		const files = Object.entries(PROBE_FILES).map(([path, text]) => ({
			path,
			bytes: enc.encode(text)
		}));
		const pkg = await resolveExtension(
			{ kind: 'directory', files },
			{ host: host(), meter: meter(), major: 6 }
		);
		expect(pkg.manifest.name).toBe('com_bsprobe');
		expect(pkg.files.map((f) => f.path).sort()).toEqual(Object.keys(PROBE_FILES).sort());
	});

	it('refuses a directory source with no manifest', async () => {
		await expect(
			resolveExtension(
				{ kind: 'directory', files: [{ path: 'a.php', bytes: enc.encode('<?php') }] },
				{ host: host(), meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});

	it('refuses an unsafe path in a directory source', async () => {
		const files = [
			{ path: 'bsprobe.xml', bytes: enc.encode(COMPONENT) },
			{ path: '../escape.php', bytes: enc.encode('<?php') }
		];
		await expect(
			resolveExtension(
				{ kind: 'directory', files },
				{ host: host(), meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'PolicyDenied' });
	});

	it('unpacks a pinned ZIP and checks its digest', async () => {
		const zip = zipOf(PROBE_FILES);
		const url = 'https://example.test/com_bsprobe.zip';
		const sha = digestOf('sha256', zip).slice('sha256:'.length);
		const h = createMemoryHost({ fetch: fetchOf({ [url]: zip }) });
		const pkg = await resolveExtension(
			{ kind: 'archive', url, sha256: sha },
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.manifest.roots).toEqual(['components/com_bsprobe']);
		expect(pkg.files.map((f) => f.path)).toContain('site/bsprobe.php');
		expect(pkg.notes).toEqual([]);
	});

	it('unpacks a gzipped tar with its top folder stripped', async () => {
		const tgz = tarGzOf(PROBE_FILES, 'com_bsprobe-1.0');
		const url = 'https://example.test/com_bsprobe.tar.gz';
		const sha = digestOf('sha256', tgz).slice('sha256:'.length);
		const h = createMemoryHost({ fetch: fetchOf({ [url]: tgz }) });
		const pkg = await resolveExtension(
			{ kind: 'archive', url, sha256: sha },
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.manifest.name).toBe('com_bsprobe');
		expect(pkg.files.map((f) => f.path).sort()).toEqual(Object.keys(PROBE_FILES).sort());
	});

	it('refuses an archive that does not match its pinned digest', async () => {
		const zip = zipOf(PROBE_FILES);
		const url = 'https://example.test/com_bsprobe.zip';
		const h = createMemoryHost({ fetch: fetchOf({ [url]: zip }) });
		await expect(
			resolveExtension(
				{ kind: 'archive', url, sha256: 'a'.repeat(64) },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('reports a missing download as a network failure', async () => {
		const h = createMemoryHost({ fetch: fetchOf({}) });
		await expect(
			resolveExtension(
				{ kind: 'archive', url: 'https://example.test/missing.zip' },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'NetworkFailure' });
	});

	describe('download guard', () => {
		const zip = zipOf(PROBE_FILES);

		it('refuses a plain http URL', async () => {
			const h = createMemoryHost({ fetch: fetchOf({ 'http://example.test/p.zip': zip }) });
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'http://example.test/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses a URL on a private address', async () => {
			const h = createMemoryHost({ fetch: fetchOf({ 'https://10.0.0.5/p.zip': zip }) });
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'https://10.0.0.5/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses a redirect that lands on a private address', async () => {
			const h = createMemoryHost({
				fetch: fetchOf({
					'https://example.test/p.zip': { redirect: 'https://10.0.0.5/p.zip' },
					'https://10.0.0.5/p.zip': zip
				})
			});
			await expect(
				resolveExtension(
					{ kind: 'archive', url: 'https://example.test/p.zip' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});

		it('refuses an update feed whose release points at a private address', async () => {
			const feed = `<updates><update><name>x</name><version>1.0.0</version><downloads><downloadurl type="full" format="zip">https://localhost/p.zip</downloadurl></downloads><targetplatform name="joomla" version="6.*"/></update></updates>`;
			const h = createMemoryHost({
				fetch: fetchOf({
					'https://example.test/feed.xml': feed,
					'https://localhost/p.zip': zip
				})
			});
			await expect(
				resolveExtension(
					{ kind: 'update', url: 'https://example.test/feed.xml' },
					{ host: h, meter: meter(), major: 6 }
				)
			).rejects.toMatchObject({ code: 'PolicyDenied' });
		});
	});

	it('downloads the newest update for the major and notes the unpinned download', async () => {
		const zip = zipOf(PROBE_FILES);
		const feed = `<updates><update><name>x</name><version>1.0.0</version><downloads><downloadurl type="full" format="zip">https://example.test/p.zip</downloadurl></downloads><targetplatform name="joomla" version="6.*"/></update></updates>`;
		const h = createMemoryHost({
			fetch: fetchOf({
				'https://example.test/feed.xml': feed,
				'https://example.test/p.zip': zip
			})
		});
		const pkg = await resolveExtension(
			{ kind: 'update', url: 'https://example.test/feed.xml' } as ExtensionSource,
			{ host: h, meter: meter(), major: 6 }
		);
		expect(pkg.source).toBe('update');
		expect(pkg.notes).toEqual(['the update feed pins no digest for 1.0.0']);
	});

	it('refuses an update feed with no release for the major', async () => {
		const h = createMemoryHost({
			fetch: fetchOf({ 'https://example.test/feed.xml': '<updates></updates>' })
		});
		await expect(
			resolveExtension(
				{ kind: 'update', url: 'https://example.test/feed.xml' },
				{ host: h, meter: meter(), major: 6 }
			)
		).rejects.toMatchObject({ code: 'Unsatisfiable' });
	});
});

describe('fetchJoomlaTree', () => {
	it('refuses a download that does not match the pinned digest', async () => {
		const url = JOOMLA_RELEASES[6].url;
		const h = createMemoryHost({ fetch: fetchOf({ [url]: enc.encode('not joomla') }) });
		await expect(
			fetchJoomlaTree(6, { host: h, meter: new BudgetMeter(defaultBudget()) })
		).rejects.toMatchObject({ code: 'IntegrityMismatch' });
	});

	it('refuses a major with no pinned release', async () => {
		const h = createMemoryHost({ fetch: fetchOf({}) });
		await expect(
			fetchJoomlaTree(7, { host: h, meter: new BudgetMeter(defaultBudget()) })
		).rejects.toMatchObject({
			code: 'UnsupportedFeature'
		});
	});
});

describe('installJoomla', () => {
	async function packageOf() {
		return resolveExtension(
			{
				kind: 'directory',
				files: Object.entries(PROBE_FILES).map(([path, text]) => ({
					path,
					bytes: enc.encode(text)
				}))
			},
			{ host: createMemoryHost(), meter: new BudgetMeter(defaultBudget()), major: 6 }
		);
	}

	const SITE = {
		name: 'Test',
		adminName: 'Admin',
		adminUser: 'admin',
		adminEmail: 'a@example.test'
	};
	const DB = {
		host: 'db.internal',
		port: 3306,
		name: 'joomla',
		user: 'joomla',
		password: 'pw-1234567890',
		prefix: 'jos_'
	};

	it('runs one install job with the packages written under tmp and no secret in the input', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner, jobs } = fakeRunner(host, {
			joomla: '6.2.0',
			phpVersion: '8.5.0',
			tables: 3,
			extensions: []
		});
		const pkg = await packageOf();
		const outcome = await installJoomla({
			tree: handle,
			host,
			runner,
			meter: new BudgetMeter(defaultBudget()),
			site: SITE,
			database: DB,
			extensions: [pkg]
		});
		expect(outcome.report.joomla).toBe('6.2.0');
		const job = jobs[0]!;
		expect(job.operation).toBe(INSTALL_OPERATION);
		expect(job.secrets).toEqual(['adminPassword', 'dbPassword']);
		const { secrets, ...publicInput } = job.input as { secrets: Record<string, string> };
		expect(secrets).toEqual({ adminPassword: outcome.adminPassword, dbPassword: DB.password });
		const input = JSON.stringify(publicInput);
		expect(input).not.toContain(DB.password);
		expect(input).not.toContain(outcome.adminPassword);
		expect(job.input).toMatchObject({
			database: { type: 'mysqli', host: 'db.internal:3306', name: 'joomla', prefix: 'jos_' },
			extensions: [{ path: 'tmp/buildsmith-extensions/0', roots: ['components/com_bsprobe'] }]
		});
		const paths = (await host.trees.get(outcome.tree.digest))!.entries.map((e) => e.path);
		expect(paths).toContain('tmp/buildsmith-extensions/0/bsprobe.xml');
		expect(paths).toContain('installation/src/Model/SetupModel.php');
	});

	it('loads the extension namespace map before the first package installs', () => {
		const load = JOOMLA_INSTALL_SCRIPT.indexOf('$app->createExtensionNamespaceMap();');
		const install = JOOMLA_INSTALL_SCRIPT.indexOf('$installer->install(');
		expect(load).toBeGreaterThan(-1);
		expect(load).toBeLessThan(install);
	});

	it('refuses a Joomla 3 tree as unsupported until its installer is written', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, {
			'installation/model/database.php': '<?php',
			'libraries/vendor/autoload.php': '<?php'
		});
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner: fakeRunner(host, {}).runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'UnsupportedFeature' });
	});

	it('refuses a tree that already has a configuration', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, { ...JOOMLA_TREE, 'configuration.php': '<?php' });
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner: fakeRunner(host, {}).runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'Conflict' });
	});

	it('refuses an empty database password before it reaches the runner', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner, jobs } = fakeRunner(host, {});
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: { ...DB, password: '' }
			})
		).rejects.toMatchObject({ code: 'PolicyDenied' });
		expect(jobs).toHaveLength(0);
	});

	it('reports a non-zero exit as an execution failure with the stderr tail', async () => {
		const host = createMemoryHost();
		const { handle } = await makeTree(host, JOOMLA_TREE);
		const { runner } = fakeRunner(host, {}, 1);
		await expect(
			installJoomla({
				tree: handle,
				host,
				runner,
				meter: new BudgetMeter(defaultBudget()),
				site: SITE,
				database: DB
			})
		).rejects.toMatchObject({ code: 'ExecutionRequired' });
	});
});
