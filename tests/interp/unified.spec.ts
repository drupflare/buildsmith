import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { interpreterLock } from '../../src/hosts/node/interp/restore';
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

/** An edit to the pass or the clone list changes what every consumer builds, so it needs a re-pin. */
describe('the committed interpreter lock', () => {
	it('names the pass and clone files as this package holds them', () => {
		const { unified } = interpreterLock();
		expect(unified.pass.files.length).toBeGreaterThan(0);
		for (const file of unified.pass.files) expect(digest(file.name)).toBe(file.sha256);
		expect(digest('unified-clone.json')).toBe(unified.clones.sha256);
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
