import { describe, expect, it } from 'vitest';
import { renderFrontPage } from '../../../src/cms/wordpress/front';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { ExecutionJob, ExecutionResult, Runner, TreeHandle } from '../../../src/core/types';
import { createMemoryBlobStore, putBytes, readBytes } from '../../../src/storage/cas';
import { createMemoryTreeStore } from '../../../src/storage/manifest';
import { dec, enc } from './fixtures';

const ORIGIN = 'http://localhost:8799';

async function render(page: { status: number; location: string | null; html: string }) {
	const blobs = createMemoryBlobStore();
	const trees = createMemoryTreeStore();
	const tree: TreeHandle = { digest: (await trees.put([])).digest };
	const jobs: ExecutionJob[] = [];
	const runner: Runner = {
		capabilities: [{ language: 'php', operations: ['activate-wordpress'] }],
		async run(job): Promise<ExecutionResult> {
			jobs.push(job);
			return {
				exitCode: 0,
				done: true,
				outputs: {
					'tmp/buildsmith-front.json': await putBytes(
						blobs,
						enc(JSON.stringify({ status: page.status, location: page.location }))
					),
					'tmp/buildsmith-front.html': await putBytes(blobs, enc(page.html))
				},
				wallMs: 1,
				limits: { memoryBytes: 1 }
			};
		}
	};
	const front = await renderFrontPage({
		runner,
		host: { blobs, trees },
		meter: new BudgetMeter(defaultBudget('economy')),
		tree,
		origin: ORIGIN,
		core: 'web/wp',
		env: { AUTH_KEY: 'key-material' }
	});
	const script = dec(await readBytes(blobs, jobs[0]!.scriptDigest));
	return { front, job: jobs[0]!, script };
}

describe('renderFrontPage', () => {
	it('requests the front page as a visitor does, with the origin as the host', async () => {
		const { job } = await render({ status: 200, location: null, html: '' });
		const input = job.input as { core: string; server: Record<string, string> };
		expect(input.server).toMatchObject({
			HTTP_HOST: 'localhost:8799',
			SERVER_NAME: 'localhost',
			SERVER_PORT: '8799',
			REQUEST_METHOD: 'GET',
			REQUEST_URI: '/'
		});
		expect(input.core).toBe('web/wp');
		expect(job.secrets).toEqual(['AUTH_KEY']);
		expect(job.mount).toBe('all');
	});

	it('switches the theme loader on before the front controller, as the stock index.php does', async () => {
		const { script } = await render({ status: 200, location: null, html: '' });
		expect(script).toContain("define('WP_USE_THEMES', true);");
		expect(script.indexOf('WP_USE_THEMES')).toBeLessThan(
			script.indexOf("'wp-blog-header.php'")
		);
	});

	it('reports the status, the title and the size of the page the visitor gets', async () => {
		const html =
			'<!DOCTYPE html><html><head><title>Example Site</title></head><body>x</body></html>';
		const { front } = await render({ status: 200, location: null, html });
		expect(front).toEqual({
			status: 200,
			location: null,
			bytes: html.length,
			title: 'Example Site'
		});
	});

	it('reports a redirect with its location, and no title when the page is empty', async () => {
		const { front } = await render({
			status: 302,
			location: '/wp-admin/install.php',
			html: ''
		});
		expect(front).toEqual({
			status: 302,
			location: '/wp-admin/install.php',
			bytes: 0,
			title: null
		});
	});
});
