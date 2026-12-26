import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { nodeSql } from '../../src/hosts/node/sql';
import { MAIL_SENDER_OVERRIDE, readMailSender } from '../../src/migrate/mail-system';
import type { SqlDatabase } from '../../src/migrate/sql';
import { phpSerialize } from './helpers';

function site(rows: Record<string, unknown>): SqlDatabase {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE config (collection TEXT, name TEXT, data BLOB)');
	const put = db.prepare('INSERT INTO config VALUES (?, ?, ?)');
	for (const [name, data] of Object.entries(rows)) {
		put.run('', name, Buffer.from(phpSerialize(data), 'latin1'));
	}
	return nodeSql(db);
}

describe('readMailSender', () => {
	it('names the Mail System sender that would open its own socket', () => {
		const db = site({
			'mailsystem.settings': {
				defaults: { sender: 'SMTPMailSystem', formatter: 'mime_mail' }
			}
		});
		expect(readMailSender(db)).toBe('SMTPMailSystem');
	});

	it('is null without the module, with no sender, or when the sender is already the worker', () => {
		expect(readMailSender(site({ 'system.site': { name: 'A' } }))).toBeNull();
		expect(readMailSender(site({ 'mailsystem.settings': { defaults: {} } }))).toBeNull();
		expect(
			readMailSender(site({ 'mailsystem.settings': { defaults: { sender: 'cfw_mail' } } }))
		).toBeNull();
	});

	it('is null for a database with no config table', () => {
		expect(readMailSender(nodeSql(new DatabaseSync(':memory:')))).toBeNull();
	});

	it('moves only the sender, leaving the formatter to the site', () => {
		expect(MAIL_SENDER_OVERRIDE).toEqual({
			'mailsystem.settings': { defaults: { sender: 'cfw_mail' } }
		});
	});
});
