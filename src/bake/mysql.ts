import { BuildsmithError } from '../core/errors';

/** The host function PHP reaches through `cfw_host()`. The name is the bridge contract. */
export const MYSQL_HOST_FUNCTION = 'cfwMysqlExec';

/** One request the PHP bridge sends: a statement with its `?` bindings, or a multi-statement text. */
export interface MysqlRequest {
	sql: string;
	params?: readonly unknown[];
	multi?: boolean;
}

/** The reply the PHP bridge decodes. Rows cross as the database returns them. */
export type MysqlReply =
	| { ok: true; kind: 'rows'; columns: string[]; rows: unknown[][] }
	| { ok: true; kind: 'write'; affected: number; insertId: number }
	| { ok: true; kind: 'none' }
	| { ok: true; kind: 'multi'; replies: MysqlReply[] }
	| { ok: false; errno: number; sqlstate: string; error: string; refused?: string };

/**
 * The database an install runs on. The consumer supplies it, the way it supplies the interpreter;
 * Buildsmith never runs SQL itself. `run` is synchronous because PHP calls it synchronously.
 */
export interface MysqlDatabase {
	/** Runs one request. A refused or failed statement is a failure reply, not a throw. */
	run(request: MysqlRequest): MysqlReply;
	/** The database file as it stands, for the leak scan and the pack. */
	export(): Uint8Array;
}

/** The codec the PHP side wraps every bridge message in (`pw_encode` and `pw_decode`). */
export interface MysqlWire {
	encode(value: unknown): unknown;
	decode(value: unknown): unknown;
}

const failure = (error: string): MysqlReply => ({
	ok: false,
	errno: 1105,
	sqlstate: 'HY000',
	error
});

/** A bound value the bridge takes, or undefined for one it refuses. */
function bindable(value: unknown): string | number | null | ArrayBuffer | undefined {
	if (value === null || typeof value === 'string' || typeof value === 'number') return value;
	if (typeof value === 'boolean') return value ? 1 : 0;
	if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value);
	if (value instanceof ArrayBuffer) return value;
	return undefined;
}

function answer(database: MysqlDatabase, wire: MysqlWire, json: string): MysqlReply {
	try {
		const request = wire.decode(JSON.parse(json)) as {
			sql?: unknown;
			params?: unknown;
			multi?: unknown;
		} | null;
		if (typeof request?.sql !== 'string') return failure('cfwMysqlExec needs a sql string');
		if (request.params !== undefined && !Array.isArray(request.params)) {
			return failure('cfwMysqlExec params must be a list');
		}
		if (request.multi === true) return database.run({ sql: request.sql, multi: true });
		if (!Array.isArray(request.params)) return database.run({ sql: request.sql });
		const params: unknown[] = [];
		for (const value of request.params) {
			const bound = bindable(value);
			if (bound === undefined) {
				return {
					ok: false,
					errno: 1235,
					sqlstate: '42000',
					error: 'refused a bound value of this type',
					refused: 'binding-type'
				};
			}
			params.push(bound);
		}
		return database.run({ sql: request.sql, params });
	} catch (cause) {
		return failure(String((cause as Error)?.message ?? cause));
	}
}

/**
 * The function PHP calls for one statement. It takes the codec's JSON and answers the codec's JSON,
 * and it refuses a request the bridge contract does not allow without touching the database.
 */
export function mysqlHostFunction(
	database: MysqlDatabase,
	wire: MysqlWire
): (json: string) => string {
	return (json) => JSON.stringify(wire.encode(answer(database, wire, json)));
}

/**
 * The interpreter setup hook that installs {@link MYSQL_HOST_FUNCTION} on the booted module. Pass it
 * as the `setup` option of `phpWasmInterpreter`.
 */
export function mysqlSetup(database: MysqlDatabase, wire: MysqlWire): (module: object) => void {
	const host = mysqlHostFunction(database, wire);
	return (module) => {
		(module as Record<string, unknown>)[MYSQL_HOST_FUNCTION] = host;
	};
}

/** Whether an exported database holds `text` as UTF-8 bytes. An empty text is never held. */
export function holdsText(bytes: Uint8Array, text: string): boolean {
	const needle = new TextEncoder().encode(text);
	if (needle.byteLength === 0) return false;
	outer: for (let i = 0; i + needle.byteLength <= bytes.byteLength; i++) {
		for (let j = 0; j < needle.byteLength; j++) {
			if (bytes[i + j] !== needle[j]) continue outer;
		}
		return true;
	}
	return false;
}

/** Throws `ExecutionRequired` when a bake statement got a failure reply, with the database's message. */
export function requireOk(reply: MysqlReply, what: string): MysqlReply {
	if (!reply.ok) {
		throw new BuildsmithError('ExecutionRequired', `${what} failed: ${reply.error}`, {
			stage: 'execute',
			remedy: 'read the database error; the statement is a Buildsmith bake step'
		});
	}
	return reply;
}
