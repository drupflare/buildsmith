import { describe, expect, it } from 'vitest';
import {
	holdsText,
	MYSQL_HOST_FUNCTION,
	mysqlHostFunction,
	mysqlSetup,
	requireOk,
	type MysqlDatabase,
	type MysqlReply,
	type MysqlRequest,
	type MysqlWire
} from '../../src/bake/mysql';
import { isBuildsmithError } from '../../src/core/errors';

/** The wire with no transform, so the test reads what the bridge sends and answers. */
const plain: MysqlWire = { encode: (value) => value, decode: (value) => value };

/** A database that records each request and answers with the reply it is given. */
function recording(
	answer: (request: MysqlRequest) => MysqlReply = () => ({ ok: true, kind: 'none' })
) {
	const seen: MysqlRequest[] = [];
	const database: MysqlDatabase = {
		run(request) {
			seen.push(request);
			return answer(request);
		},
		export: () => new Uint8Array([1, 2, 3])
	};
	return { database, seen };
}

/** Sends one request the way PHP does: the codec's JSON in, the codec's JSON out. */
function call(fn: (json: string) => string, request: unknown): MysqlReply {
	return JSON.parse(fn(JSON.stringify(request))) as MysqlReply;
}

describe('mysqlHostFunction', () => {
	it('passes a statement and its bindings to the database and answers its reply', () => {
		const { database, seen } = recording(() => ({
			ok: true,
			kind: 'rows',
			columns: ['n'],
			rows: [[1]]
		}));
		const fn = mysqlHostFunction(database, plain);
		const reply = call(fn, { sql: 'SELECT ?', params: [1, 'a', null, true] });
		expect(seen).toEqual([{ sql: 'SELECT ?', params: [1, 'a', null, 1] }]);
		expect(reply).toEqual({ ok: true, kind: 'rows', columns: ['n'], rows: [[1]] });
	});

	it('sends a statement without bindings as a request with no params', () => {
		const { database, seen } = recording();
		call(mysqlHostFunction(database, plain), { sql: 'DELETE FROM t' });
		expect(seen).toEqual([{ sql: 'DELETE FROM t' }]);
	});

	it('passes the multi flag through for a multi-statement text', () => {
		const { database, seen } = recording();
		call(mysqlHostFunction(database, plain), { sql: 'SET a = 1; SET b = 2', multi: true });
		expect(seen).toEqual([{ sql: 'SET a = 1; SET b = 2', multi: true }]);
	});

	it('refuses a request without a sql string and never reaches the database', () => {
		const { database, seen } = recording();
		const reply = call(mysqlHostFunction(database, plain), { sql: 3 });
		expect(reply).toMatchObject({
			ok: false,
			errno: 1105,
			error: 'cfwMysqlExec needs a sql string'
		});
		expect(seen).toHaveLength(0);
	});

	it('refuses params that are not a list', () => {
		const { database, seen } = recording();
		const reply = call(mysqlHostFunction(database, plain), { sql: 'SELECT 1', params: 'x' });
		expect(reply).toMatchObject({ ok: false, error: 'cfwMysqlExec params must be a list' });
		expect(seen).toHaveLength(0);
	});

	it('refuses an object binding as a binding-type refusal, before the database sees it', () => {
		const { database, seen } = recording();
		const reply = call(mysqlHostFunction(database, plain), { sql: 'SELECT ?', params: [{}] });
		expect(reply).toMatchObject({ ok: false, errno: 1235, refused: 'binding-type' });
		expect(seen).toHaveLength(0);
	});

	it('binds a bigint inside the safe range and refuses one outside it', () => {
		const { database, seen } = recording();
		// JSON has no bigint; the codec is what turns one into the wire's form
		let next = 0n;
		const wire: MysqlWire = {
			encode: (value) => value,
			decode: () => ({ sql: 'SELECT ?', params: [next] })
		};
		const fn = mysqlHostFunction(database, wire);
		next = 10n;
		expect(call(fn, {})).toEqual({ ok: true, kind: 'none' });
		expect(seen).toEqual([{ sql: 'SELECT ?', params: [10] }]);
		next = 2n ** 70n;
		expect(call(fn, {})).toMatchObject({
			ok: false,
			errno: 1235,
			refused: 'binding-type'
		});
		expect(seen).toHaveLength(1);
	});

	it('turns a throw from the database into a failure reply', () => {
		const database: MysqlDatabase = {
			run: () => {
				throw new Error('disk full');
			},
			export: () => new Uint8Array()
		};
		expect(call(mysqlHostFunction(database, plain), { sql: 'SELECT 1' })).toEqual({
			ok: false,
			errno: 1105,
			sqlstate: 'HY000',
			error: 'disk full'
		});
	});

	it('runs the codec on both sides of the wire', () => {
		const { database, seen } = recording();
		const wire: MysqlWire = {
			decode: (value) => ({ ...(value as object), sql: 'SELECT 2' }),
			encode: (value) => ({ wrapped: value })
		};
		const raw = mysqlHostFunction(database, wire)(JSON.stringify({ sql: 'SELECT 1' }));
		expect(seen).toEqual([{ sql: 'SELECT 2' }]);
		expect(JSON.parse(raw)).toEqual({ wrapped: { ok: true, kind: 'none' } });
	});
});

describe('mysqlSetup', () => {
	it('installs the host function on the module under the bridge name', () => {
		const { database } = recording(() => ({
			ok: true,
			kind: 'write',
			affected: 2,
			insertId: 0
		}));
		const module: Record<string, unknown> = {};
		mysqlSetup(database, plain)(module);
		const fn = module[MYSQL_HOST_FUNCTION] as (json: string) => string;
		expect(MYSQL_HOST_FUNCTION).toBe('cfwMysqlExec');
		expect(call(fn, { sql: 'UPDATE t SET a = 1' })).toEqual({
			ok: true,
			kind: 'write',
			affected: 2,
			insertId: 0
		});
	});
});

describe('requireOk', () => {
	it('returns a success reply unchanged', () => {
		const reply: MysqlReply = { ok: true, kind: 'none' };
		expect(requireOk(reply, 'the scrub')).toBe(reply);
	});

	it('throws ExecutionRequired with the database message for a failure', () => {
		try {
			requireOk(
				{ ok: false, errno: 1146, sqlstate: '42S02', error: 'no such table' },
				'the scrub'
			);
			expect.unreachable();
		} catch (cause) {
			expect(isBuildsmithError(cause, 'ExecutionRequired')).toBe(true);
			expect((cause as Error).message).toBe('the scrub failed: no such table');
		}
	});
});

describe('holdsText', () => {
	const bytes = new TextEncoder().encode('the admin hash is s3cret-value here');

	it('finds the text inside the bytes', () => {
		expect(holdsText(bytes, 's3cret-value')).toBe(true);
	});

	it('does not find text that is absent', () => {
		expect(holdsText(bytes, 'other')).toBe(false);
	});

	it('never reports an empty text as held', () => {
		expect(holdsText(bytes, '')).toBe(false);
	});
});
