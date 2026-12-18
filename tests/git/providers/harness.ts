import { vi } from 'vitest';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { ProviderContext } from '../../../src/git/providers/types';

export const SECRET = 'tok-SECRET-value';
export const FIXED_NOW = 1_700_000_000_000;

export interface Call {
	url: string;
	method: string;
	headers: Headers;
	body: string | Uint8Array | undefined;
}

export interface HarnessOptions {
	allowRemote?: (url: URL) => boolean;
	lease?: { scheme: 'bearer' | 'basic'; value: string } | null;
}

/** A fake fetch that records every call and answers from `handler`. */
export function harness(
	handler: (call: Call) => Response | Promise<Response> | Promise<never>,
	options: HarnessOptions = {}
) {
	const calls: Call[] = [];
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			body: init?.body as string | Uint8Array | undefined
		};
		calls.push(call);
		return handler(call);
	});
	const lease =
		options.lease === undefined ? { scheme: 'bearer' as const, value: SECRET } : options.lease;
	const ctx: ProviderContext = {
		host: {
			fetch: fetch as unknown as typeof globalThis.fetch,
			credentials: { lease: async () => lease },
			clock: () => FIXED_NOW
		},
		meter: new BudgetMeter(defaultBudget('latency'), () => FIXED_NOW),
		allowRemote: options.allowRemote ?? (() => true)
	};
	return { ctx, calls, fetch };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
}

export const sha = (char: string) => char.repeat(40);

/** Decodes base64 to bytes for integrity checks. */
export function decode(text: string): Uint8Array {
	return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}
