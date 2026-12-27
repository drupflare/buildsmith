import { BuildsmithError } from '../core/errors';
import type { Policy } from '../core/types';
import type { ParsedLock } from './lock';

/** One patch a package takes, from a composer-patches source. */
export interface PatchSpec {
	description: string;
	url: string;
	/** Lowercase hex SHA-256 of the patch file. Absent when the digest is taken on first fetch. */
	sha256?: string;
	depth: number;
	source:
		| 'root'
		| 'file'
		| 'lock'
		| 'make'
		| 'vaimo'
		| 'patch-package'
		| 'package-manager'
		| `dependency:${string}`;
}

/** The patches for each package, keyed by package name, in the order they apply. */
export type PatchSet = Map<string, PatchSpec[]>;

export interface ResolvePatchesInput {
	/** The root composer.json, parsed. */
	composerJson: Record<string, unknown>;
	lock: ParsedLock;
	/** Parsed patches files by file name. Only the name the root config selects is read. */
	files?: Readonly<Record<string, unknown>>;
	/** A parsed patches.lock.json. When given, it is the whole answer. */
	patchesLock?: unknown;
	policy: Pick<Policy, 'lock' | 'patches'>;
}

type Json = Record<string, unknown>;

interface Found {
	package: string;
	spec: PatchSpec;
}

// composer-patches' built-in depths (cweagans/composer-patches Util::getDefaultPackagePatchDepth)
const PACKAGE_DEPTHS: Readonly<Record<string, number>> = { 'drupal/core': 2 };
const DEFAULT_PER_PACKAGE = 32;
const DEFAULT_TOTAL = 500;
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

function invalid(message: string): BuildsmithError {
	return new BuildsmithError('LockMismatch', message, {
		stage: 'resolve',
		remedy: 'fix the patch definition in composer.json, the patches file or patches.lock.json'
	});
}

function configValue(extra: Json, key: string): unknown {
	const scoped = extra['composer-patches'];
	const fromScope = isObject(scoped) ? scoped[key] : undefined;
	return fromScope ?? extra[key];
}

function strings(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === 'string')
		: [];
}

function globMatches(glob: string, name: string): boolean {
	const pattern = glob
		.split('*')
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
		.join('.*');
	return new RegExp(`^${pattern}$`).test(name);
}

function levelOf(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
	if (typeof value === 'string' && /^-p\d+$/.test(value)) return Number(value.slice(2));
	return undefined;
}

function depthFor(extra: Json, pkg: string): number {
	const packageDepths = configValue(extra, 'package-depths');
	const patchLevel = extra.patchLevel;
	return (
		levelOf(isObject(packageDepths) ? packageDepths[pkg] : undefined) ??
		levelOf(isObject(patchLevel) ? patchLevel[pkg] : undefined) ??
		PACKAGE_DEPTHS[pkg] ??
		levelOf(configValue(extra, 'default-patch-depth')) ??
		1
	);
}

// vardot/varbase-patches replaces the dependency resolver when it is locked, and without an allow
// list it reads only these two packages (its DEFAULT_ALLOWED_DEPENDENCY_PATCHES).
const VARBASE_PATCHES_PLUGIN = 'vardot/varbase-patches';
const VARBASE_PATCHES_ALLOWED = [VARBASE_PATCHES_PLUGIN, 'vardot/drupal-core-patches'];

function pluginAllowsByDefault(lock: ParsedLock): boolean {
	return lock.packages.some((pkg) => pkg.name === VARBASE_PATCHES_PLUGIN);
}

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * A scheme-less patch names a file of the root project. Only the root and its patches file may
 * name one, and the path must stay inside the project.
 */
function projectUrl(pkg: string, url: string, source: PatchSpec['source']): string {
	if (URL_SCHEME.test(url) || url.startsWith('//')) return url;
	if (source !== 'root' && source !== 'file') {
		throw new BuildsmithError(
			'PolicyDenied',
			`patch for ${pkg} names a path, and only the root project's patches can name one`,
			{ stage: 'resolve', remedy: 'host the patch at an https URL' }
		);
	}
	const path = url.replace(/^(\.\/)+/, '');
	if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) {
		throw new BuildsmithError('PolicyDenied', `patch path ${url} leaves the project`, {
			stage: 'resolve',
			remedy: 'use a path inside the project'
		});
	}
	return `local:${path}`;
}

function makeSpec(pkg: string, def: Json, source: PatchSpec['source'], extra: Json): PatchSpec {
	if (typeof def.url !== 'string' || def.url === '')
		throw invalid(`a patch for ${pkg} has no url`);
	const sha = def.sha256;
	if (sha !== undefined && sha !== null && (typeof sha !== 'string' || !SHA256.test(sha))) {
		throw invalid(`the sha256 of ${def.url} is not 64 lowercase hex digits`);
	}
	return {
		description: typeof def.description === 'string' ? def.description : def.url,
		url: projectUrl(pkg, def.url, source),
		...(typeof sha === 'string' ? { sha256: sha } : {}),
		depth: levelOf(def.depth) ?? depthFor(extra, pkg),
		source
	};
}

/** Reads a composer-patches `patches` map, compact or expanded, for one source. */
function collect(defs: unknown, source: PatchSpec['source'], extra: Json): Found[] {
	if (defs === undefined || defs === null) return [];
	if (Array.isArray(defs) && defs.length === 0) return [];
	if (!isObject(defs)) throw invalid(`${source} patches must map a package to its patches`);
	const found: Found[] = [];
	for (const [pkg, value] of Object.entries(defs)) {
		if (Array.isArray(value)) {
			for (const def of value) {
				if (!isObject(def)) throw invalid(`expanded patch for ${pkg} must be an object`);
				found.push({ package: pkg, spec: makeSpec(pkg, def, source, extra) });
			}
		} else if (isObject(value)) {
			for (const [description, url] of Object.entries(value)) {
				found.push({
					package: pkg,
					spec: makeSpec(pkg, { description, url }, source, extra)
				});
			}
		} else {
			throw invalid(`patches for ${pkg} must be a map or a list`);
		}
	}
	return found;
}

function fromPatchesLock(value: unknown, extra: Json): Found[] {
	if (!isObject(value) || !isObject(value.patches)) {
		throw invalid('patches.lock.json needs a patches map');
	}
	const found: Found[] = [];
	for (const [pkg, list] of Object.entries(value.patches)) {
		if (!Array.isArray(list)) throw invalid(`patches.lock.json ${pkg} must be a list`);
		for (const entry of list) {
			if (!isObject(entry)) throw invalid(`patches.lock.json ${pkg} entry must be an object`);
			found.push({ package: pkg, spec: makeSpec(pkg, entry, 'lock', extra) });
		}
	}
	return found;
}

// an ignore entry may name a project file either way
const plainUrl = (url: string): string => url.replace(/^local:/, '').replace(/^(\.\/)+/, '');

/**
 * Drops the entries of `patches-ignore`. The 2.x shape keys a dependency, then a package, then
 * description and url. The 1.x shape keys the package directly.
 */
function applyIgnore(found: Found[], ignore: unknown): Found[] {
	if (!isObject(ignore)) return found;
	const rules: { source?: string; package: string; urls: Set<string> }[] = [];
	const urlsOf = (map: unknown) =>
		new Set(
			isObject(map)
				? Object.values(map)
						.filter((url): url is string => typeof url === 'string')
						.map(plainUrl)
				: []
		);
	for (const [key, value] of Object.entries(ignore)) {
		if (!isObject(value)) continue;
		if (Object.values(value).some(isObject)) {
			for (const [pkg, descriptions] of Object.entries(value)) {
				rules.push({
					source: `dependency:${key}`,
					package: pkg,
					urls: urlsOf(descriptions)
				});
			}
		} else {
			rules.push({ package: key, urls: urlsOf(value) });
		}
	}
	return found.filter(
		({ package: pkg, spec }) =>
			!rules.some(
				(rule) =>
					rule.package === pkg &&
					(rule.source === undefined || rule.source === spec.source) &&
					rule.urls.has(plainUrl(spec.url))
			)
	);
}

/**
 * Checks a patch set against a policy: every sha256 must be present in frozen mode, and the
 * per-package and per-build caps (defaults 32 and 500) must hold. Throws `LockMismatch` or
 * `BudgetExhausted`.
 */
export function checkPatchSet(set: PatchSet, policy: Pick<Policy, 'lock' | 'patches'>): void {
	const perPackage = policy.patches?.maxPerPackage ?? DEFAULT_PER_PACKAGE;
	const total = policy.patches?.maxTotal ?? DEFAULT_TOTAL;
	let count = 0;
	for (const [pkg, list] of set) {
		count += list.length;
		if (list.length > perPackage) {
			throw new BuildsmithError(
				'BudgetExhausted',
				`${pkg} has ${list.length} patches, the cap is ${perPackage}`,
				{
					stage: 'resolve',
					remedy: 'raise maxPerPackage or split the package',
					detail: {
						counter: 'patches',
						limit: perPackage,
						attempted: list.length,
						package: pkg
					}
				}
			);
		}
		for (const spec of list) {
			if (policy.lock === 'frozen' && spec.sha256 === undefined) {
				throw new BuildsmithError(
					'LockMismatch',
					`patch ${JSON.stringify(spec.description)} for ${pkg} has no sha256`,
					{
						stage: 'resolve',
						remedy: 'run an unfrozen resolve to record the digest, then freeze again',
						detail: { package: pkg, url: spec.url }
					}
				);
			}
		}
	}
	if (count > total) {
		throw new BuildsmithError('BudgetExhausted', `${count} patches, the cap is ${total}`, {
			stage: 'resolve',
			remedy: 'raise maxTotal or drop patches',
			detail: { counter: 'patches', limit: total, attempted: count }
		});
	}
}

function assemble(found: Found[], policy: Pick<Policy, 'lock' | 'patches'>): PatchSet {
	const set: PatchSet = new Map();
	for (const { package: pkg, spec } of found) {
		const list = set.get(pkg) ?? [];
		const repeat = list.some(
			(other) =>
				other.url === spec.url ||
				(spec.sha256 !== undefined && other.sha256 === spec.sha256)
		);
		if (repeat) continue;
		list.push(spec);
		set.set(pkg, list);
	}
	checkPatchSet(set, policy);
	return set;
}

/**
 * Resolves the patches a composer project applies, following composer-patches 2.x: root and
 * patches-file definitions, dependency `extra.patches` (filtered by the allow and ignore lists),
 * and `patches-ignore`. A supplied patches.lock.json is the whole answer. Throws `LockMismatch`
 * for a malformed definition or a missing digest in frozen mode, and `BudgetExhausted` for a cap.
 */
export function resolveComposerPatches(input: ResolvePatchesInput): PatchSet {
	const extra: Json = isObject(input.composerJson.extra) ? input.composerJson.extra : {};
	if (input.patchesLock !== undefined) {
		return assemble(fromPatchesLock(input.patchesLock, extra), input.policy);
	}

	const found: Found[] = collect(extra.patches, 'root', extra);
	const configured = configValue(extra, 'patches-file');
	const file = input.files?.[typeof configured === 'string' ? configured : 'patches.json'];
	if (isObject(file)) found.push(...collect(file.patches, 'file', extra));

	const ignored = strings(configValue(extra, 'ignore-dependency-patches'));
	const allowedValue = configValue(extra, 'allowed-dependency-patches');
	const allowed = Array.isArray(allowedValue)
		? strings(allowedValue)
		: pluginAllowsByDefault(input.lock)
			? VARBASE_PATCHES_ALLOWED
			: undefined;
	for (const pkg of input.lock.packages) {
		if (ignored.some((glob) => globMatches(glob, pkg.name))) continue;
		if (allowed !== undefined && !allowed.some((glob) => globMatches(glob, pkg.name))) continue;
		found.push(...collect(pkg.extra.patches, `dependency:${pkg.name}`, extra));
	}

	return assemble(applyIgnore(found, extra['patches-ignore']), input.policy);
}
