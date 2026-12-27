import { parse } from 'yaml';
import type { FetchLike } from './payload';

/** one prefilled page, in the shape `assets/prefill.json` stores and `/__migrate` reads back */
export type PrefilledPage = {
	status: number;
	contentType: string;
	html: string;
	renderMs: number;
};

/** `/serve` answers 202 until a cold object finishes its first render, so a page is retried */
const RENDER_ATTEMPTS = 12;
const RENDER_RETRY_MS = 1_500;

/** the paths `config/prefill.yml` declares, rendered in the order they are listed */
export function prefillPaths(yamlText: string): string[] {
	const paths = (parse(yamlText) as { paths?: unknown } | null)?.paths;
	if (!Array.isArray(paths) || paths.length === 0) {
		throw new Error('config/prefill.yml declares no paths');
	}
	const bad = paths.filter((p) => typeof p !== 'string' || !p.startsWith('/'));
	if (bad.length > 0)
		throw new Error(`config/prefill.yml has non-path entries: ${bad.join(', ')}`);
	return paths as string[];
}

/**
 * Migrates a site to completion with prefill off.
 *
 * Prefill has to stay off here: `/migrate` seeds the serving table from the file being rebuilt, and
 * every page lifted afterwards would be that old file copied back.
 *
 * @returns the number of passes it took
 * @throws when a pass prefills anyway, or the route does not finish in `maxPasses`
 */
export async function migrateSite(
	origin: string,
	site: string,
	fetcher: FetchLike,
	maxPasses = 200
): Promise<number> {
	for (let pass = 0; pass < maxPasses; pass++) {
		const url = new URL('/migrate', origin);
		url.searchParams.set('site', site);
		url.searchParams.set('all', '1');
		url.searchParams.set('prefill', '0');
		const res = await fetcher(url.href, { signal: AbortSignal.timeout(300_000) });
		const text = await res.text();
		let body: { done?: boolean; prefilled?: number };
		try {
			body = JSON.parse(text) as { done?: boolean; prefilled?: number };
		} catch {
			throw new Error(
				`/migrate returned no JSON (HTTP ${res.status}): ${text.slice(0, 400)}`
			);
		}
		if ((body.prefilled ?? 0) > 0) {
			throw new Error(`/migrate prefilled ${body.prefilled} page(s) after prefill=0`);
		}
		if (body.done === true) return pass + 1;
	}
	throw new Error(`/migrate did not finish in ${maxPasses} passes`);
}

/**
 * Renders each path through the running worker and records the bytes it returns.
 *
 * Recording the runtime's own output is the point: a prefilled path is a HIT on its first request,
 * so the file has to hold what the site produces, not what a second renderer would.
 */
export async function liftPages(
	origin: string,
	site: string,
	paths: readonly string[],
	fetcher: FetchLike,
	wait: () => Promise<void> = () => sleep(RENDER_RETRY_MS)
): Promise<Record<string, PrefilledPage>> {
	const pages: Record<string, PrefilledPage> = {};
	for (const path of paths) pages[path] = await renderPage(origin, site, path, fetcher, wait);
	return pages;
}

/** the bytes `assets/prefill.json` holds for a set of lifted pages */
export function prefillJson(pages: Record<string, PrefilledPage>): string {
	return JSON.stringify(pages);
}

async function renderPage(
	origin: string,
	site: string,
	path: string,
	fetcher: FetchLike,
	wait: () => Promise<void>
): Promise<PrefilledPage> {
	const url = new URL('/serve', origin);
	url.searchParams.set('site', site);
	url.searchParams.set('path', path);
	for (let attempt = 0; attempt < RENDER_ATTEMPTS; attempt++) {
		const res = await fetcher(url.href, { signal: AbortSignal.timeout(120_000) });
		const html = await res.text();
		if (res.status === 200 && html.length > 200) {
			return {
				status: res.status,
				contentType: res.headers.get('content-type') ?? 'text/html; charset=utf-8',
				html,
				renderMs: Number(res.headers.get('x-cfw-render-ms') ?? 0)
			};
		}
		await wait();
	}
	throw new Error(`${path}: never returned a rendered 200 from ${origin}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
