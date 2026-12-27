import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	exportNames,
	lockMismatch,
	missingExports,
	patchGlue,
	type UnifiedLock
} from '../../src/interp/unified';

const dir = join(import.meta.dirname, '../../src/interp');
const digest = (name: string) =>
	createHash('sha256')
		.update(readFileSync(join(dir, name)))
		.digest('hex');

/** The pass files are copies of the worker's, and the worker's lock hashes their exact bytes. */
describe('the pass files the unified lock pins', () => {
	it('match the digests config/unified.lock.json records for them', () => {
		expect(digest('unified-pass.ts')).toBe(
			'5ca6afd2ed14aaea69eb4a1c7aab97982575ecaa1e60de631fbe5a1069beadbd'
		);
		expect(digest('unified-walk.ts')).toBe(
			'967d0e924ff78248d4ec0140590c1d1efed2c4bce5d1312402356e5a408dbb07'
		);
	});
});

/** A module whose only export is its memory, with the memory defined. */
const withMemoryExport = Uint8Array.from([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x0a, 0x01,
	0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00
]);
const withoutExports = Uint8Array.from([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01
]);

describe('exportNames and missingExports', () => {
	it('lists the exports of a module', () => {
		expect([...exportNames(withMemoryExport)]).toEqual(['memory']);
	});

	it('reports a source export the output dropped and the mode globals it lacks', () => {
		expect(missingExports(withMemoryExport, withoutExports)).toEqual({
			missing: ['memory'],
			absent: ['cfw_mode', 'cfw_pin', 'cfw_stack_floor']
		});
	});
});

describe('lockMismatch', () => {
	const section = (sha256: string) => ({ path: 'p', bytes: 1, sha256 });
	const lock = (module: string): UnifiedLock =>
		({
			clones: { ...section('c'), count: 1 },
			source: section('s'),
			glueSource: section('g'),
			pass: { files: [], sha256: 'p' },
			module: section(module),
			glue: section('o'),
			layout: section('l'),
			exports: 2
		}) as unknown as UnifiedLock;

	it('answers nothing when the build reproduces the lock', () => {
		expect(lockMismatch(lock('m'), lock('m'))).toBeUndefined();
	});

	it('names the first field that differs and what the lock holds', () => {
		expect(lockMismatch(lock('built'), lock('held'))).toBe(
			'module is built, the lock names held'
		);
	});
});

describe('patchGlue', () => {
	it('refuses a glue that lacks one of its anchors', () => {
		expect(() => patchGlue('var x=1;', 1, 2)).toThrow(/anchor not found once/);
	});
});
