import {
	createReadStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';
import { expect } from 'vitest';
import type { MigrateErrorKind } from '../../src/migrate/errors';
import type { WritableFiles } from '../../src/migrate/files';
import type { CommandResult } from '../../src/migrate/transport';

/** matches the BuildsmithError a migrate function throws for one kind of refusal */
export const refusal = (kind: MigrateErrorKind) =>
	expect.objectContaining({
		name: 'BuildsmithError',
		detail: expect.objectContaining({ kind })
	});

export const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });
export const fail = (code: number, stderr = ''): CommandResult => ({ code, stdout: '', stderr });

/** Wraps a handler as a `fetch`, recording every URL it was asked for. */
export function fakeFetch(
	handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): typeof fetch & { urls: string[] } {
	const urls: string[] = [];
	const fn = async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		urls.push(url);
		return await handler(url, init);
	};
	return Object.assign(fn, { urls }) as unknown as typeof fetch & { urls: string[] };
}

async function* slices(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
	for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/** A filesystem over a flat path map; holds bytes, and directories fall out of the keys. */
export function memoryFiles(seed: Record<string, string> = {}): WritableFiles {
	const files = new Map<string, Uint8Array>(
		Object.entries(seed).map(([path, text]) => [
			path,
			new Uint8Array(Buffer.from(text, 'utf8'))
		])
	);
	const isDir = (path: string): boolean => {
		const prefix = path.endsWith('/') ? path : `${path}/`;
		for (const key of files.keys()) if (key.startsWith(prefix)) return true;
		return false;
	};
	const read = (path: string): Uint8Array => {
		const hit = files.get(path);
		if (hit === undefined) throw new Error(`ENOENT: ${path}`);
		return hit;
	};
	return {
		exists: (path) => files.has(path) || isDir(path),
		readText: (path) => Buffer.from(read(path)).toString('utf8'),
		readBytes: (path) => read(path),
		chunks: (path, size = 65_536) => slices(read(path), size),
		writeBytes: (path, bytes) => {
			files.set(path, new Uint8Array(bytes));
		},
		readDir: (path) => {
			const prefix = path.endsWith('/') ? path : `${path}/`;
			const seen = new Map<string, boolean>();
			for (const key of files.keys()) {
				if (!key.startsWith(prefix)) continue;
				const rest = key.slice(prefix.length);
				const slash = rest.indexOf('/');
				const name = slash === -1 ? rest : rest.slice(0, slash);
				if (name !== '') seen.set(name, slash !== -1 || (seen.get(name) ?? false));
			}
			if (seen.size === 0 && !files.has(path)) throw new Error(`ENOENT: ${path}`);
			return [...seen].map(([name, directory]) => ({ name, directory }));
		},
		size: (path) => read(path).length
	};
}

/** The real filesystem, for the specs that need one. */
export function nodeFiles(): WritableFiles {
	return {
		exists: (path) => existsSync(path),
		readText: (path) => readFileSync(path, 'utf8'),
		readBytes: (path) => new Uint8Array(readFileSync(path)),
		chunks: (path, size) =>
			createReadStream(path, size === undefined ? {} : { highWaterMark: size }),
		writeBytes: (path, bytes) => {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, bytes);
		},
		readDir: (path) =>
			readdirSync(path, { withFileTypes: true }).map((e) => ({
				name: e.name,
				directory: e.isDirectory()
			})),
		size: (path) => statSync(path).size
	};
}

/** PHP serialize() for the shapes config uses, so a fixture is the bytes Drupal would store */
export function phpSerialize(value: unknown): string {
	if (value === null) return 'N;';
	if (typeof value === 'boolean') return `b:${value ? 1 : 0};`;
	if (typeof value === 'number') return `i:${value};`;
	if (typeof value === 'string') return `s:${Buffer.byteLength(value, 'latin1')}:"${value}";`;
	const entries = Object.entries(value as Record<string, unknown>);
	return `a:${entries.length}:{${entries.map(([k, v]) => phpSerialize(k) + phpSerialize(v)).join('')}}`;
}
