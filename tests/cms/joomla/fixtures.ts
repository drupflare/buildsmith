import { crc32, gzipSync } from 'node:zlib';
import { INSTALL_OPERATION } from '../../../src/cms/joomla';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';

export const enc = new TextEncoder();
const RESULT = 'tmp/buildsmith-result.json';

/** A stored (uncompressed) ZIP holding `files`. */
export function zipOf(files: Record<string, string>): Uint8Array {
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
export function tarGzOf(files: Record<string, string>, top?: string): Uint8Array {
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

export const COMPONENT = `<?xml version="1.0" encoding="utf-8"?>
<extension type="component" method="upgrade">
	<name>com_bsprobe</name>
	<version>1.0.0</version>
	<scriptfile>script.php</scriptfile>
	<files folder="site"><filename>bsprobe.php</filename></files>
</extension>`;

export const PROBE_FILES = {
	'bsprobe.xml': COMPONENT,
	'script.php': '<?php',
	'site/bsprobe.php': '<?php echo 1;'
};

/** A fake fetch. A route is a body, a status, or a redirect to another URL. */
type Route = string | Uint8Array | { status: number } | { redirect: string };
export function fetchOf(routes: Record<string, Route>): typeof fetch {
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

export function fakeRunner(
	host: ReturnType<typeof createMemoryHost>,
	report: unknown,
	exitCode = 0
) {
	const jobs: ExecutionJob[] = [];
	const trees: TreeHandle[] = [];
	const runner: Runner = {
		capabilities: [{ language: 'php', operations: [INSTALL_OPERATION] }],
		async run(job, tree) {
			jobs.push(job);
			trees.push(tree);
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
	return { runner, jobs, trees };
}

export const JOOMLA_TREE = {
	'installation/src/Model/SetupModel.php': '<?php',
	'libraries/vendor/autoload.php': '<?php',
	'index.php': '<?php'
};

/** The anachron package a tree carries for the install's rewriter and bootstrap. */
export const ANACHRON_TREE = {
	'vendor/drupflare/anachron/bin/rewrite-syntax.php': '<?php',
	'vendor/drupflare/anachron/src/Joomla/bootstrap.php': '<?php',
	'vendor/drupflare/anachron/src/Joomla/Rewrite/InstallSqlRewriter.php': '<?php'
};
