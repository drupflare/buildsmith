/** One host and port a build will contact, and what asks for it. */
export interface BuildHost {
	host: string;
	port: number;
	from: ('composer' | 'patch' | 'npm' | 'git')[];
}

export interface BuildHostsInput {
	composerJson?: string | object;
	composerLock?: string | object;
	/** A package-lock.json. */
	npmLock?: string | object;
	/** The project's own git remotes, as URLs or `user@host:path`. */
	gitRemotes?: readonly string[];
}

type Kind = BuildHost['from'][number];
type Json = Record<string, unknown>;

const PORTS: Record<string, number> = { 'http:': 80, 'https:': 443, 'ssh:': 22, 'git:': 9418 };
const PACKAGIST = 'https://repo.packagist.org';

const object = (value: unknown): Json =>
	typeof value === 'object' && value !== null ? (value as Json) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const parsed = (value: string | object | undefined): Json =>
	object(typeof value === 'string' ? JSON.parse(value) : value);

/**
 * Lists every host and port the inputs name, read before a build starts, so a caller can give a
 * private one a route. Local paths are left out. A redirect can still reach a host not listed.
 */
export function buildHosts(input: BuildHostsInput): BuildHost[] {
	const found = new Map<string, BuildHost>();
	const add = (url: unknown, kind: Kind) => {
		const at = typeof url === 'string' ? hostOf(url) : undefined;
		if (!at) return;
		const key = `${at.host}:${at.port}`;
		const entry = found.get(key) ?? { ...at, from: [] };
		if (!entry.from.includes(kind)) entry.from.push(kind);
		found.set(key, entry);
	};

	const root = parsed(input.composerJson);
	const lock = parsed(input.composerLock);
	const repositories = Object.entries(object(root.repositories));
	for (const [, value] of repositories) {
		const repository = object(value);
		if (repository.type === 'path') continue;
		add(repository.url, 'composer');
		for (const definition of [repository.package].flat()) {
			add(object(object(definition).dist).url, 'composer');
			add(object(object(definition).source).url, 'composer');
		}
	}
	for (const pkg of [...list(lock.packages), ...list(lock['packages-dev'])]) {
		add(object(object(pkg).dist).url, 'composer');
		add(object(object(pkg).source).url, 'composer');
	}
	// without a lock the solver reads packagist, unless the project turns it off
	const off = repositories.some(
		([name, value]) =>
			(value === false && /^packagist(\.org)?$/.test(name)) ||
			object(value)['packagist.org'] === false
	);
	if (input.composerJson !== undefined && input.composerLock === undefined && !off) {
		add(PACKAGIST, 'composer');
	}
	for (const patches of Object.values(object(object(root.extra).patches))) {
		for (const patch of Object.values(object(patches))) {
			add(typeof patch === 'string' ? patch : object(patch).url, 'patch');
		}
	}

	for (const pkg of Object.values(object(parsed(input.npmLock).packages))) {
		add(object(pkg).resolved, 'npm');
	}
	for (const remote of input.gitRemotes ?? []) add(remote, 'git');

	return [...found.values()].sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);
}

function hostOf(url: string): { host: string; port: number } | undefined {
	// scp syntax, `git@host:path`, has no scheme and is ssh
	const scp = /^[\w.-]+@([\w.-]+):(?!\/\/)/.exec(url);
	if (scp) return { host: scp[1]!.toLowerCase(), port: 22 };
	const at = URL.canParse(url) ? new URL(url) : undefined;
	if (!at) return undefined;
	const protocol = at.protocol.replace(/^git\+/, '');
	const port = at.port ? Number(at.port) : PORTS[protocol];
	return at.hostname && port ? { host: at.hostname.toLowerCase(), port } : undefined;
}
