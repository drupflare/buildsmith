import { parse as parseYaml } from 'yaml';
import { BuildsmithError } from '../../../core/errors';

/** The tree directory a package repository is copied into. The path repository names it. */
export const PACKAGE_DIR = 'package';

const MACHINE_NAME = /^[a-z][a-z0-9_]*$/;
const SKIPPED_DIRS = new Set(['test', 'tests', 'fixtures', 'node_modules', 'vendor']);

/** A `*.info.yml` file of the repository, with its path relative to the package root. */
export interface InfoFile {
	path: string;
	text: string;
}

/** The modules and themes a package enables. Names are machine names, sorted. */
export interface Enables {
	modules: string[];
	themes: string[];
	warnings: string[];
}

/** A composer.json synthesised from the info files of a repository with none. */
export interface Synthesis {
	name: string;
	json: Record<string, unknown>;
	/** The info file the package is named after. */
	source: string;
	warnings: string[];
}

interface Info {
	path: string;
	name: string;
	type: string;
	dependencies: string[];
}

/** The modules and themes an info file set enables, leaving out tests, fixtures and vendor code. */
export function enablesOf(infos: InfoFile[]): Enables {
	const warnings: string[] = [];
	const modules = new Set<string>();
	const themes = new Set<string>();
	for (const info of packageInfos(infos, warnings)) {
		if (info.type !== 'module' && info.type !== 'theme') continue;
		if (!MACHINE_NAME.test(info.name)) {
			warnings.push(
				`${info.path}: ${info.name} is not a machine name, so it was not enabled`
			);
			continue;
		}
		(info.type === 'module' ? modules : themes).add(info.name);
	}
	return { modules: [...modules].sort(), themes: [...themes].sort(), warnings };
}

/**
 * A composer.json for a repository with none. The package is the shallowest info file; a suite
 * with several modules under one directory is one package. Dependencies name a project as
 * `project:module`. Bare names are core or suite modules, so they are not required.
 */
export function synthesize(infos: InfoFile[]): Synthesis {
	const warnings: string[] = [];
	const found = packageInfos(infos, warnings).sort(
		(a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : 1)
	);
	const primary = found[0];
	if (primary === undefined) {
		throw new BuildsmithError(
			'Unsatisfiable',
			'the repository has no composer.json and no *.info.yml',
			{ stage: 'resolve', remedy: 'add a composer.json to the repository' }
		);
	}
	if (!MACHINE_NAME.test(primary.name)) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`${primary.path} is not named by a machine name`,
			{
				stage: 'resolve',
				remedy: 'rename the info file to its machine name'
			}
		);
	}
	const name = `drupal/${primary.name}`;
	const own = new Set(found.map((info) => info.name));
	const require: Record<string, string> = {};
	const bare = new Set<string>();
	for (const info of found) {
		for (const dep of info.dependencies) {
			const at = dep.indexOf(':');
			if (at < 0) {
				if (!own.has(dep)) bare.add(dep);
				continue;
			}
			const project = dep.slice(0, at);
			if (project === 'drupal' || `drupal/${project}` === name) continue;
			require[`drupal/${project}`] = '*';
		}
	}
	if (bare.size > 0) {
		warnings.push(
			`dependencies without a project prefix were not added to require: ${[...bare].sort().join(', ')}`
		);
	}
	if (found.length > 1) {
		warnings.push(
			`${found
				.slice(1)
				.map((info) => info.name)
				.join(', ')} installed as part of ${name}`
		);
	}
	return {
		name,
		json: {
			name,
			type: primary.type === 'theme' ? 'drupal-theme' : 'drupal-module',
			require
		},
		source: primary.path,
		warnings
	};
}

/** The info files that are not under a test, fixture or vendor directory, parsed. */
function packageInfos(infos: InfoFile[], warnings: string[]): Info[] {
	const out: Info[] = [];
	for (const file of infos) {
		if (file.path.split('/').some((part) => SKIPPED_DIRS.has(part.toLowerCase()))) continue;
		const info = parseInfo(file, warnings);
		if (info !== undefined) out.push(info);
	}
	return out;
}

function parseInfo(file: InfoFile, warnings: string[]): Info | undefined {
	let data: unknown;
	try {
		data = parseYaml(file.text) ?? {};
	} catch {
		warnings.push(`${file.path} is not valid YAML, so it was skipped`);
		return undefined;
	}
	const record = data as Record<string, unknown>;
	const dependencies = Array.isArray(record.dependencies)
		? record.dependencies.filter((dep): dep is string => typeof dep === 'string')
		: [];
	return {
		path: file.path,
		name: file.path.slice(file.path.lastIndexOf('/') + 1).slice(0, -'.info.yml'.length),
		type: typeof record.type === 'string' ? record.type : '',
		dependencies
	};
}

function depth(path: string): number {
	return path.split('/').length;
}
