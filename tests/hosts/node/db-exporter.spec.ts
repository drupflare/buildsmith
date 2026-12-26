/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { countRows } from '../../../src/cms/drupal/export';
import { digestOf } from '../../../src/core/hash';
import { nativeDbExporter } from '../../../src/hosts/node/db-exporter';

const hasSqlite = spawnSync('sqlite3', ['-version']).status === 0;

describe.skipIf(!hasSqlite)('nativeDbExporter', () => {
	const makeDb = () => {
		const dir = mkdtempSync(join(tmpdir(), 'buildsmith-dbtest-'));
		const file = join(dir, 'site.sqlite');
		const made = spawnSync('sqlite3', [file], {
			input: "CREATE TABLE users (uid INTEGER, name TEXT); INSERT INTO users VALUES (1, 'admin'); INSERT INTO users VALUES (2, 'it''s');",
			encoding: 'utf8'
		});
		expect(made.status).toBe(0);
		return new Uint8Array(readFileSync(file));
	};

	it('dumps a database as logical SQL text with its rows', async () => {
		const bytes = makeDb();
		const out = await nativeDbExporter().dump({
			path: 'site.sqlite',
			digest: digestOf('sha256', bytes),
			bytes: async () => bytes
		});
		const text = new TextDecoder().decode(out as Uint8Array);
		expect(text).toContain('CREATE TABLE users');
		expect(text).toContain("INSERT INTO users VALUES(2,'it''s');");
		expect(countRows(out as Uint8Array)).toBe(2);
	});

	it('throws ExecutionRequired for bytes that are not a database', async () => {
		const bytes = new TextEncoder().encode(
			'this is not a sqlite file at all, just text padding'.repeat(20)
		);
		await expect(
			nativeDbExporter().dump({
				path: 'x',
				digest: digestOf('sha256', bytes),
				bytes: async () => bytes
			})
		).rejects.toMatchObject({ code: 'ExecutionRequired' });
	});
});
