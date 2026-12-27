import { parse as parseYaml } from 'yaml';
import { parseLock } from '../../composer/lock';
import { isBuildsmithError } from '../../core/errors';
import type { TreeEntry } from '../../core/types';
import { allowsDrupal11 } from '../../migrate/source-code';
import type { Check, CheckContext, CheckOutput, Draft, Unchecked } from '../../repair/types';
import { coalesceExtensions } from './coalesce';
import { runtimePackages } from './delivery';

const EXTENSION_FILES = /(^|\/)(modules|themes|profiles)\//;
const INFO_FILES = /(^|\/)(modules|themes|profiles)\/.+\.info\.yml$/;
const NOT_EXTENSIONS = /(^|\/)(vendor|core|node_modules|tests?)\//;
const CORE_LIST = 'the core module list, to tell a core module from a missing one';
const ENABLED_LIST =
	'the enabled extensions, from a core.extension.yml, to tell an enabled extension from an optional one';
const CORE_EXTENSION = /(^|\/)core\.extension\.yml$/;

const at = (root: string, rel: string) => (root === '' ? rel : `${root}/${rel}`);
const none: CheckOutput = { findings: [], unchecked: [] };

/**
 * The extensions a config export enables, or undefined when the tree holds no readable export. The
 * machine names are the info files' base names, so they match `enabled.has(owner)`.
 */
async function enabledOf(
	entries: readonly TreeEntry[],
	text: (path: string) => Promise<string | undefined>
): Promise<Set<string> | undefined> {
	const path = entries
		.map((entry) => entry.path)
		.filter((p) => CORE_EXTENSION.test(p) && !NOT_EXTENSIONS.test(p))
		.sort((a, b) => a.length - b.length)[0];
	if (path === undefined) return undefined;
	const raw = await text(path);
	if (raw === undefined) return undefined;
	let data: unknown;
	try {
		data = parseYaml(raw);
	} catch {
		return undefined;
	}
	if (!isMap(data) || !isMap(data.module) || !isMap(data.theme)) return undefined;
	return new Set([
		...Object.keys(data.module),
		...Object.keys(data.theme),
		...(typeof data.profile === 'string' ? [data.profile] : [])
	]);
}

const isMap = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const coreRequirement: Check = {
	id: 'core-requirement',
	stages: ['preinstall'],
	async run({ detection, text }) {
		if (detection.kind !== 'site' && detection.kind !== 'project') return none;
		const path = at(detection.root, 'composer.json');
		const raw = await text(path);
		if (raw === undefined) return none;
		let json: { require?: Record<string, string> | null };
		try {
			json = JSON.parse(raw);
		} catch {
			return {
				findings: [],
				unchecked: [{ id: 'core-requirement', needs: [`a parsable ${path}`] }]
			};
		}
		const requirement =
			json.require?.['drupal/core'] ?? json.require?.['drupal/core-recommended'];
		if (requirement === undefined) {
			return {
				findings: [
					{
						code: 'core-requirement-missing',
						stage: 'preinstall',
						severity: 'block',
						file: path,
						package: 'drupal/core',
						detail: `${path} requires neither drupal/core nor drupal/core-recommended, so the core version is not declared`,
						evidence: 'composer.json require',
						repair: null
					}
				],
				unchecked: []
			};
		}
		if (!allowsDrupal11(requirement)) {
			return {
				findings: [
					{
						code: 'core-requirement-unsupported',
						stage: 'preinstall',
						severity: 'block',
						file: path,
						package: 'drupal/core',
						detail: `drupal/core is required as ${requirement}, which does not admit Drupal 11`,
						evidence: 'composer.json require',
						repair: null
					}
				],
				unchecked: []
			};
		}
		return none;
	}
};

const packageVersions: Check = {
	id: 'package-version',
	stages: ['preinstall'],
	async run({ detection, runtime, text }) {
		const path = at(detection.root, 'composer.lock');
		const raw = await text(path);
		if (raw === undefined) return none;
		if (runtime === undefined) {
			return {
				findings: [],
				unchecked: [{ id: 'package-version', needs: ['the runtime lock'] }]
			};
		}
		let lock: ReturnType<typeof parseLock>;
		try {
			lock = parseLock(raw);
		} catch {
			return {
				findings: [],
				unchecked: [{ id: 'package-version', needs: [`a parsable ${path}`] }]
			};
		}
		const carried = runtimePackages(runtime);
		const findings: Draft[] = [];
		for (const pkg of [...lock.packages, ...lock.packagesDev]) {
			const version = carried.get(pkg.name);
			if (version === undefined || version === pkg.version) continue;
			findings.push({
				code: 'package-version-differs',
				stage: 'preinstall',
				severity: 'warn',
				file: path,
				package: pkg.name,
				detail: `${pkg.name} is ${pkg.version} in the tree and ${version} in the runtime, which a delivery keeps and the tree's copy does not replace`,
				evidence: 'composer.lock against the runtime lock',
				repair: null
			});
		}
		return { findings, unchecked: [] };
	}
};

const extensionDependencies: Check = {
	id: 'extension-dependency',
	stages: ['preinstall'],
	async run({ tree, runtime, text }) {
		const infos = tree.entries.filter(
			(entry) => INFO_FILES.test(entry.path) && !NOT_EXTENSIONS.test(entry.path)
		);
		const names = new Set(
			infos.map((entry) =>
				entry.path
					.split('/')
					.at(-1)!
					.replace(/\.info\.yml$/, '')
			)
		);
		const carried = runtime === undefined ? undefined : runtimePackages(runtime);
		const enabled = await enabledOf(tree.entries, text);
		const findings: Draft[] = [];
		const needs = new Set<string>();
		for (const info of infos) {
			const raw = await text(info.path);
			if (raw === undefined) continue;
			let data: unknown;
			try {
				data = parseYaml(raw);
			} catch {
				needs.add(`a parsable ${info.path}`);
				continue;
			}
			const deps = (data as { dependencies?: unknown } | null)?.dependencies;
			if (!Array.isArray(deps)) continue;
			const owner = info.path
				.split('/')
				.at(-1)!
				.replace(/\.info\.yml$/, '');
			for (const dep of deps) {
				if (typeof dep !== 'string') continue;
				const spec = dep.replace(/\s*\(.*\)\s*$/, '').trim();
				const colon = spec.indexOf(':');
				const prefix = colon === -1 ? '' : spec.slice(0, colon);
				const module = colon === -1 ? spec : spec.slice(colon + 1);
				if (names.has(module)) continue;
				if (prefix === '' || prefix === 'drupal') {
					needs.add(CORE_LIST);
					continue;
				}
				if (carried === undefined) {
					needs.add('the runtime lock');
					continue;
				}
				if (carried.has(`drupal/${prefix}`)) continue;
				if (enabled === undefined) {
					needs.add(ENABLED_LIST);
					continue;
				}
				if (!enabled.has(owner)) continue;
				findings.push({
					code: 'extension-dependency-missing',
					stage: 'preinstall',
					severity: 'block',
					file: info.path,
					package: `drupal/${prefix}`,
					detail: `${owner} depends on ${spec}, which is neither in the tree nor in the runtime lock`,
					evidence: 'info.yml dependencies against the tree and the runtime lock',
					repair: null
				});
			}
		}
		const unchecked: Unchecked[] =
			needs.size === 0 ? [] : [{ id: 'extension-dependency', needs: [...needs].sort() }];
		return { findings, unchecked };
	}
};

const codeRewrite: Check = {
	id: 'code-refused',
	stages: ['build'],
	async run(ctx: CheckContext) {
		const files = ctx.tree.entries.filter(
			(entry) =>
				EXTENSION_FILES.test(entry.path) &&
				entry.mode !== '120000' &&
				entry.mode !== '160000' &&
				entry.digest !== undefined
		);
		if (files.length === 0) return none;
		const held = files.reduce((sum, entry) => sum + entry.size, 0);
		ctx.meter.reserve(held * 2);
		try {
			const input = new Map<string, Uint8Array>();
			for (const entry of files) {
				const bytes = await ctx.bytes(entry.path);
				if (bytes !== undefined) input.set(entry.path, bytes);
			}
			const { report } = coalesceExtensions(input);
			const findings: Draft[] = [
				...report.refused.map(({ file, reason }) => ({
					code: 'code-refused',
					stage: 'build' as const,
					severity: 'warn' as const,
					file,
					detail: `the legacy rewrite left this as written: ${reason}`,
					evidence: 'rewrite report, refused',
					repair: null
				})),
				...Object.entries(report.requires).map(([name, version]) => ({
					code: 'dropped-dependency',
					stage: 'build' as const,
					severity: 'info' as const,
					package: name,
					detail: `Drupal 11 core no longer ships ${name}; add ${name} ${version} to the project before install`,
					evidence: 'rewrite report, requires',
					repair: null
				}))
			];
			return { findings, unchecked: [] };
		} catch (err) {
			if (isBuildsmithError(err, 'BudgetExhausted')) throw err;
			const why = err instanceof Error ? err.message : String(err);
			return {
				findings: [],
				unchecked: [{ id: 'code-refused', needs: [`a rewrite that runs (${why})`] }]
			};
		} finally {
			ctx.meter.release(held * 2);
		}
	}
};

export const drupalChecks: Check[] = [
	coreRequirement,
	packageVersions,
	extensionDependencies,
	codeRewrite
];
