import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { perFilePack } from '../../../src/bake/pack';
import { createMemoryHost } from '../../../src/hosts/memory';
import { checkPackSecrets, repackDrupalSql } from '../../../src/hosts/node/checkout';
import { putBytes } from '../../../src/storage/cas';

const INSTALL = 'modules/custom/drupflare/drupflare.install';
const SALT = "<?php\n$settings['hash_salt'] = 'shared-by-every-site';\n";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function checkout(files: Record<string, string | Uint8Array> = {}): string {
	const root = mkdtempSync(join(tmpdir(), 'checkout-'));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

/** a database left open in WAL mode, as a checkout's is after something migrates it */
function migrated(root: string): DatabaseSync {
	mkdirSync(join(root, 'assets/drupal'), { recursive: true });
	const db = new DatabaseSync(join(root, 'assets/drupal/site.sqlite'));
	db.exec('PRAGMA journal_mode = WAL');
	db.exec('CREATE TABLE config (collection TEXT, name TEXT, data BLOB)');
	db.exec('CREATE TABLE key_value (collection TEXT, name TEXT, value BLOB)');
	db.exec("INSERT INTO key_value VALUES ('system.schema', 'drupflare', 'i:9000;')");
	db.exec("INSERT INTO key_value VALUES ('state', 'kept', 'only-in-the-wal')");
	return db;
}

const driver = JSON.stringify({ [INSTALL]: 'function drupflare_update_9001() {}' });

describe('repackDrupalSql', () => {
	it('writes the chunks from the database and its wal, and drops the old ones', async () => {
		const root = checkout({
			'assets/driver.json': driver,
			'assets/drupal-sql/9999.json': '{}'
		});
		const db = migrated(root);

		const report = await repackDrupalSql(root);
		db.close();

		expect(report.removed).toEqual(['assets/drupal-sql/9999.json']);
		expect(report.written).toContain('assets/drupal-sql/manifest.json');
		const text = report.written.map((path) => readFileSync(join(root, path), 'utf8')).join('');
		expect(text).toContain('only-in-the-wal');
		expect(text).toContain('i:9001;');
		expect(existsSync(join(root, 'assets/drupal-sql/9999.json'))).toBe(false);
	});

	it('names what to run when the checkout has no database', async () => {
		await expect(repackDrupalSql(checkout({ 'assets/driver.json': driver }))).rejects.toThrow(
			/no assets\/drupal\/site\.sqlite/
		);
	});
});

async function packed(settings: string): Promise<Record<string, Uint8Array>> {
	const host = createMemoryHost();
	const entries = [];
	for (const [path, text] of [
		['core/lib/Drupal.php', '<?php\n'],
		['sites/default/settings.php', settings]
	] as const) {
		const bytes = new TextEncoder().encode(text);
		const digest = await putBytes(host.blobs, bytes);
		entries.push({ path, mode: '100644' as const, size: bytes.byteLength, digest });
	}
	const handle = await host.trees.put(entries);
	const tree = (await host.trees.get(handle.digest))!;
	const files = await perFilePack({ tree, blobs: host.blobs }, 'assets/drupal-pf/core', {
		include: () => true,
		stripComments: false
	});
	return Object.fromEntries(files.map((file) => [file.path, file.bytes]));
}

describe('checkPackSecrets', () => {
	it('names the file that carries a salt, and never the salt', async () => {
		const report = await checkPackSecrets(checkout(await packed(SALT)));

		expect(report.checked).toBe(2);
		expect(report.found).toEqual([
			{
				pack: 'assets/drupal-pf/core',
				path: 'sites/default/settings.php',
				kind: 'Drupal hash_salt'
			}
		]);
		expect(JSON.stringify(report)).not.toContain('shared-by-every-site');
	});

	it('passes a pack whose salt is blank', async () => {
		const root = checkout(await packed("<?php\n$settings['hash_salt'] = '';\n"));

		expect((await checkPackSecrets(root)).found).toEqual([]);
	});

	it('refuses to call a checkout with no pack clean', async () => {
		await expect(checkPackSecrets(checkout())).rejects.toThrow(/no built pack/);
	});
});
