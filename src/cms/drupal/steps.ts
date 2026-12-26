import { BuildsmithError } from '../../core/errors';

/** Where the project source comes from: a commit on GitHub, or an https tarball. */
export type BuildSource =
	{ kind: 'commit'; repo: string; sha: string } | { kind: 'tarball'; url: string };

/**
 * One build request. `custom` runs the profile's own composer settings and `template` runs the
 * profile repository as a path repository, as the Dashboard's two modes do.
 */
export interface BuildRequest {
	/** Entry id, lowercase letters, digits and hyphens, up to 41 characters. */
	id: string;
	source: BuildSource;
	/** Machine name of the Drupal profile the site installs. */
	profile: string;
	mode: 'template' | 'custom';
	/** The `create-project` package, with an optional `:version` suffix. */
	template: string;
	/** The root package the site requires, at `@dev`. */
	package: string;
	/** Extra packages required next to the root package. */
	extra?: string[];
	/**
	 * Plugins the build may run, by package name. The caller supplies every entry. The Dashboard
	 * allows all plugins; this port does not.
	 */
	allowPlugins: Record<string, boolean>;
	/** Lets a patch that does not apply record a failure instead of stopping the build. */
	patchTolerant?: boolean;
	/** Sets `audit.block-insecure` to false. */
	auditOff?: boolean;
	/** Turns on `extra.enable-patching`. Ignored in template mode, as the Dashboard does. */
	enablePatching?: boolean;
}

/** The step kinds, in the order a plan uses them. Each kind has one structured input shape. */
export type BuildStep =
	| { id: string; kind: 'fetch'; input: { source: BuildSource } }
	| {
			id: string;
			kind: 'create-project';
			input: { template: string; stability: 'dev'; into: 'site' };
	  }
	| {
			id: string;
			kind: 'path-repository';
			input: { name: 'profile'; from: 'clone'; symlink: false };
	  }
	| {
			id: string;
			kind: 'write-file';
			input: { path: 'composer.json'; edit: 'profile-repositories'; from: 'clone' };
	  }
	| { id: string; kind: 'config'; input: { key: string; value: boolean | string } }
	| { id: string; kind: 'require'; input: { packages: string[]; update: 'with-dependencies' } }
	| { id: string; kind: 'solve'; input: { file: 'composer.lock' } }
	| { id: string; kind: 'install'; input: { dev: true } }
	| { id: string; kind: 'scaffold'; input: Record<string, never> }
	| { id: string; kind: 'autoload'; input: Record<string, never> }
	| { id: string; kind: 'locate-webroot'; input: { candidates: string[] } }
	| {
			id: string;
			kind: 'run-php';
			input: { program: 'php' | 'drush'; argv: string[]; cwd: 'work' | 'webroot' };
	  }
	| { id: string; kind: 'audit'; input: { locked: true; format: 'json' } }
	| {
			id: string;
			kind: 'export';
			input:
				| { artifact: 'database.sql'; via: 'sqlite3-dump' }
				| { artifact: 'files.tar'; exclude: string[] }
				| { artifact: 'bundle'; sections: string[]; requireRows: true };
	  };

/** The web directories a site may use, in the order the Dashboard looks for them. */
export const WEB_DIRS = ['web', 'docroot', 'html'] as const;

/** The password placeholder in drush argv. An executor replaces it per run and never writes it to a plan. */
export const ADMIN_PASSWORD = '{admin-password}';

const PACKAGE = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;

function refuse(field: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', `the build request field ${field} is not valid`, {
		stage: 'plan',
		remedy: `correct ${field} in the request`
	});
}

function checkSource(source: BuildSource): void {
	if (source.kind === 'commit') {
		if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(source.repo))
			throw refuse('source.repo');
		if (!/^[0-9a-f]{40}$/.test(source.sha)) throw refuse('source.sha');
		return;
	}
	let url: URL;
	try {
		url = new URL(source.url);
	} catch {
		throw refuse('source.url');
	}
	if (url.protocol !== 'https:') throw refuse('source.url');
}

/**
 * Turns a build request into the ordered steps a build runs. Pure: it reads no file and runs no
 * command, and no step holds a shell string. Throws `PolicyDenied` for a field that is not valid.
 */
export function planBuild(request: BuildRequest): BuildStep[] {
	const extra = request.extra ?? [];
	if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(request.id)) throw refuse('id');
	checkSource(request.source);
	if (!/^[a-z][a-z0-9_]*$/.test(request.profile)) throw refuse('profile');
	if (request.mode !== 'template' && request.mode !== 'custom') throw refuse('mode');
	if (
		!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*(:[A-Za-z0-9.^~*-]+)?$/.test(request.template)
	) {
		throw refuse('template');
	}
	if (!PACKAGE.test(request.package)) throw refuse('package');
	if (!extra.every((name) => PACKAGE.test(name))) throw refuse('extra');
	const plugins = Object.entries(request.allowPlugins);
	if (!plugins.every(([name, allowed]) => PACKAGE.test(name) && typeof allowed === 'boolean')) {
		throw refuse('allowPlugins');
	}

	const steps: BuildStep[] = [
		{ id: 'fetch', kind: 'fetch', input: { source: request.source } },
		{
			id: 'create-project',
			kind: 'create-project',
			input: { template: request.template, stability: 'dev', into: 'site' }
		}
	];
	if (request.mode === 'template') {
		steps.push({
			id: 'profile-repository',
			kind: 'path-repository',
			input: { name: 'profile', from: 'clone', symlink: false }
		});
	} else {
		steps.push({
			id: 'profile-repositories',
			kind: 'write-file',
			input: { path: 'composer.json', edit: 'profile-repositories', from: 'clone' }
		});
		steps.push(
			{
				id: 'config:minimum-stability',
				kind: 'config',
				input: { key: 'minimum-stability', value: 'dev' }
			},
			{
				id: 'config:prefer-stable',
				kind: 'config',
				input: { key: 'prefer-stable', value: true }
			},
			{
				id: 'config:repositories.assets',
				kind: 'config',
				input: { key: 'repositories.assets', value: 'https://asset-packagist.org' }
			}
		);
	}
	for (const [name, allowed] of plugins) {
		steps.push({
			id: `config:allow-plugins.${name}`,
			kind: 'config',
			input: { key: `allow-plugins.${name}`, value: allowed }
		});
	}
	if (request.auditOff) {
		steps.push({
			id: 'config:audit.block-insecure',
			kind: 'config',
			input: { key: 'audit.block-insecure', value: false }
		});
	}
	if (request.mode === 'custom' && request.enablePatching) {
		steps.push({
			id: 'config:enable-patching',
			kind: 'config',
			input: { key: 'extra.enable-patching', value: true }
		});
	}
	if (request.patchTolerant) {
		steps.push({
			id: 'config:composer-exit-on-patch-failure',
			kind: 'config',
			input: { key: 'extra.composer-exit-on-patch-failure', value: false }
		});
	}

	steps.push(
		{
			id: 'require',
			kind: 'require',
			input: { packages: [`${request.package}:@dev`, ...extra], update: 'with-dependencies' }
		},
		{ id: 'solve', kind: 'solve', input: { file: 'composer.lock' } },
		{ id: 'install', kind: 'install', input: { dev: true } },
		{ id: 'scaffold', kind: 'scaffold', input: {} },
		{ id: 'autoload', kind: 'autoload', input: {} },
		{ id: 'webroot', kind: 'locate-webroot', input: { candidates: [...WEB_DIRS] } },
		{
			id: 'site-install',
			kind: 'run-php',
			input: {
				program: 'drush',
				argv: [
					'site:install',
					request.profile,
					'--db-url=sqlite://sites/default/files/.ht.sqlite',
					'--account-name=admin',
					`--account-pass=${ADMIN_PASSWORD}`,
					`--site-name=${request.id}`,
					'-y'
				],
				cwd: 'webroot'
			}
		},
		{
			id: 'cache-rebuild',
			kind: 'run-php',
			input: { program: 'drush', argv: ['cache:rebuild'], cwd: 'webroot' }
		},
		{
			id: 'export:database',
			kind: 'export',
			input: { artifact: 'database.sql', via: 'sqlite3-dump' }
		},
		{
			id: 'export:files',
			kind: 'export',
			input: { artifact: 'files.tar', exclude: ['.ht.sqlite*', './php'] }
		},
		{ id: 'audit', kind: 'audit', input: { locked: true, format: 'json' } },
		{
			id: 'php-version',
			kind: 'run-php',
			input: { program: 'php', argv: ['-r', 'echo PHP_VERSION;'], cwd: 'work' }
		},
		{
			id: 'export:bundle',
			kind: 'export',
			input: {
				artifact: 'bundle',
				sections: ['database.sql', 'composer.lock', 'composer.json', 'files.tar'],
				requireRows: true
			}
		}
	);
	return steps;
}
