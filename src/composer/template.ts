import { BudgetMeter } from '../core/budget';
import { BuildsmithError } from '../core/errors';
import type { Host, Policy } from '../core/types';
import { readBytes } from '../storage/cas';
import { satisfies } from './constraint';
import { installLock } from './install';
import { readJsonLoose } from './json';
import { packagist } from './registry';
import type { Candidate } from './repository';
import { stabilityOf } from './version';

export interface TemplateOptions {
	host: Pick<Host, 'fetch' | 'blobs' | 'credentials'>;
	meter: BudgetMeter;
	policy: Policy;
	signal?: AbortSignal;
}

/**
 * The packagist release a `create-project` argument names: `vendor/name` or
 * `vendor/name:constraint`. Without a constraint it is the newest stable release, else the newest.
 */
export async function findTemplate(spec: string, options: TemplateOptions): Promise<Candidate> {
	const [name = '', constraint] = spec.split(':', 2);
	const { host, meter, signal } = options;
	const versions = (await packagist({ host, meter, dev: true }).versions(name, signal)) ?? [];
	const found = constraint
		? versions.find((c) => satisfies(c.version, constraint) === 'yes')
		: (versions.find((c) => stabilityOf(c.version) === 'stable') ?? versions[0]);
	if (!found) {
		throw new BuildsmithError('Unsatisfiable', `packagist has no release for ${spec}`, {
			stage: 'resolve',
			remedy: 'check the template name and constraint'
		});
	}
	return found;
}

/** The root composer.json a `create-project` of this release starts from. */
export async function templateComposerJson(
	release: Candidate,
	options: TemplateOptions
): Promise<Record<string, unknown>> {
	const { manifest } = await installLock({
		...options,
		composerJson: {},
		lock: {
			contentHash: '',
			minimumStability: 'dev',
			preferStable: true,
			platform: {},
			platformDev: {},
			stabilityFlags: {},
			packages: [release],
			packagesDev: [],
			aliases: []
		}
	});
	const path = `vendor/${release.name}/composer.json`;
	const digest = manifest.entries.find((e) => e.path === path)?.digest;
	const bytes = digest ? await readBytes(options.host.blobs, digest) : null;
	if (bytes === null) {
		throw new BuildsmithError('Unsatisfiable', `${release.name} has no composer.json`, {
			stage: 'extract',
			remedy: 'use a project template package'
		});
	}
	return readJsonLoose(new TextDecoder().decode(bytes), 'composer.json').value as Record<
		string,
		unknown
	>;
}
