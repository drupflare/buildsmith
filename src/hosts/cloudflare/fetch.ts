/**
 * The `fetch` for a host on Workers. The runtime sends no `user-agent` and GitHub's API answers 403
 * without one, so this adds it when the request has none.
 */
export const workerFetch = ((input, init) => {
	const headers = new Headers(
		init?.headers ?? (input instanceof Request ? input.headers : undefined)
	);
	if (!headers.has('user-agent')) headers.set('user-agent', 'buildsmith');
	return globalThis.fetch(input, { ...init, headers });
	// bun's types add `preconnect` to `typeof fetch`
}) as typeof fetch;
