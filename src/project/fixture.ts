import type { ProvisionRequest } from '../core/types';

/** A corpus repository as `config/corpus.yml` states it; only the fields a fixture build reads. */
export interface CorpusFixture {
	id: string;
	repo: string;
	sha: string;
	core: string;
	shape: string;
	install: string;
	root?: string;
	install_args?: string[];
	omit?: string[];
}

/** The install profile a distribution installs, and the project template its documentation creates. */
export interface FixtureProfile {
	profile: string;
	template?: string;
	require?: Record<string, string>;
}

/** Distributions the fixture build knows. A fixture not listed here is refused, not guessed. */
export const FIXTURE_PROFILES: Record<string, FixtureProfile> = {
	thunder: {
		profile: 'thunder',
		template: 'thunder/thunder-project',
		require: { 'drupal/gin_toolbar': '^3.0', 'drupflare/rom': '0.*' }
	},
	farmos: { profile: 'farm', template: 'farmos/project:4.x-dev' },
	yusaopeny: { profile: 'openy', template: 'ycloudyusa/yusaopeny-project' },
	varbase: { profile: 'varbase', template: 'drupal/varbase_project:~11.0.0' },
	govcms: { profile: 'govcms' },
	open_social: { profile: 'social' },
	droopler: { profile: 'droopler' },
	openintranet: { profile: 'openintranet' }
};

export type FixtureRequest =
	| { ok: true; kind: 'profile' | 'repository'; request: ProvisionRequest }
	| { ok: false; why: string };

/** The php a fixture runs on: its version and loaded extensions, as the runner reports them. */
export interface FixtureTarget {
	phpVersion: string;
	extensions: Record<string, string>;
}

/**
 * The provision request for one corpus fixture, or the reason it cannot be built yet.
 *
 * `install: profile` builds a distribution from its profile; `install: project` builds the
 * repository's own composer tree, with `omit` dropping the packages the fixture lacks credentials for.
 */
export function fixtureRequest(fixture: CorpusFixture, target: FixtureTarget): FixtureRequest {
	if (fixture.root !== undefined && fixture.root !== '.')
		return {
			ok: false,
			why: `${fixture.id} lives under ${fixture.root}; roots are not built yet`
		};
	if ((fixture.install_args ?? []).some((arg) => !arg.includes('=')))
		return {
			ok: false,
			why: `${fixture.id} passes a drush flag, which the fixture build does not take`
		};
	const forms = parseForms(fixture.install_args ?? []);
	const source = { kind: 'git' as const, remote: fixture.repo, ref: fixture.sha };
	const runtime = { name: 'php', version: target.phpVersion, extensions: target.extensions };
	const cms = { name: 'drupal' as const, version: fixture.core };
	const input = {
		site: { name: `corpus ${fixture.id}` },
		...(Object.keys(forms).length > 0 ? { forms } : {})
	};
	if (fixture.install === 'project')
		return {
			ok: true,
			kind: 'repository',
			request: {
				kind: 'provision',
				source,
				cms,
				target: { os: 'linux', arch: 'x64', runtime },
				input: {
					...input,
					project: {
						kind: 'repository',
						...(fixture.omit ? { omit: fixture.omit } : {})
					}
				}
			}
		};
	if (fixture.install !== 'profile')
		return {
			ok: false,
			why: `${fixture.id} installs by ${fixture.install}, not a profile or project`
		};
	const known = FIXTURE_PROFILES[fixture.id];
	if (known === undefined)
		return {
			ok: false,
			why: `no install profile is known for ${fixture.id}; add it to FIXTURE_PROFILES`
		};
	return {
		ok: true,
		kind: 'profile',
		request: {
			kind: 'provision',
			source,
			cms,
			profile: known.profile,
			target: { os: 'linux', arch: 'x64', runtime },
			input: {
				...input,
				project: {
					kind: 'profile',
					...(known.template ? { template: known.template } : {}),
					require: { 'drupal/core': fixture.core, ...known.require }
				}
			}
		}
	};
}

/** Parses drush's `form.field=value` install arguments into install form values. */
export function parseForms(args: string[]): Record<string, Record<string, string>> {
	const forms: Record<string, Record<string, string>> = {};
	for (const arg of args) {
		const pair = /^([a-z_]+)\.([a-z_]+)=(.*)$/.exec(arg);
		if (pair) (forms[pair[1]!] ??= {})[pair[2]!] = pair[3]!;
	}
	return forms;
}
