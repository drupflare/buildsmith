import { describe, expect, it } from 'vitest';
import { findTemplate, templateComposerJson } from '../../src/composer/template';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import type { Policy } from '../../src/core/types';
import { createMemoryHost } from '../../src/hosts/memory';
import { fakeHost, tgz } from '../npm/helpers';

const REPO = 'https://repo.packagist.org';
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'none' },
	trustScope: 'template-test',
	budget: defaultBudget('latency')
};

async function world() {
	const fake = fakeHost();
	const release = async (version: string, normalized: string) => {
		const url = `https://dist.example.test/${version}.tgz`;
		fake.served.set(
			url,
			await tgz({ 'composer.json': { text: `{"name":"acme/project","x":"${version}"}` } })
		);
		return {
			name: 'acme/project',
			version,
			version_normalized: normalized,
			type: 'project',
			dist: { type: 'tar', url }
		};
	};
	const tagged = [await release('2.0.0', '2.0.0.0'), await release('1.0.0', '1.0.0.0')];
	const branches = [await release('3.x-dev', '3.9999999.9999999.9999999-dev')];
	fake.served.set(`${REPO}/packages.json`, enc({ 'metadata-url': '/p2/%package%.json' }));
	fake.served.set(`${REPO}/p2/acme/project.json`, enc({ packages: { 'acme/project': tagged } }));
	fake.served.set(
		`${REPO}/p2/acme/project~dev.json`,
		enc({ packages: { 'acme/project': branches } })
	);
	return {
		host: createMemoryHost({ fetch: fake.fetch }),
		meter: new BudgetMeter(policy.budget),
		policy
	};
}

describe('project templates', () => {
	it('takes the newest stable release, or the one a constraint names', async () => {
		const options = await world();
		expect((await findTemplate('acme/project', options)).version).toBe('2.0.0');
		expect((await findTemplate('acme/project:3.x-dev', options)).version).toBe('3.x-dev');
		expect((await findTemplate('acme/project:^1', options)).version).toBe('1.0.0');
		await expect(findTemplate('acme/project:^9', options)).rejects.toMatchObject({
			code: 'Unsatisfiable'
		});
	});

	it('reads the composer.json a create-project would start from', async () => {
		const options = await world();
		const release = await findTemplate('acme/project', options);
		expect(await templateComposerJson(release, options)).toEqual({
			name: 'acme/project',
			x: '2.0.0'
		});
	});
});
