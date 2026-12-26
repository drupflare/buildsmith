/**
 * The database shape of a Durable Object's `SqlStorage`, so `ctx.storage.sql` works unadapted.
 * `hosts/node` has the adapter for a database file.
 */
export interface SqlDatabase {
	exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}
