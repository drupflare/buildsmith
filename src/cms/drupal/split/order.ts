import { BuildsmithError } from '../../../core/errors';
import type { ModuleInfo } from './scan';

/**
 * `first` is installed before anything else. Then each wave in turn: its batches do not depend on
 * each other, so they can install at once. Every name appears once.
 */
export interface ModuleOrder {
	/** batches that install one after another, on the primary */
	first: string[][];
	waves: string[][][];
}

/**
 * Orders the modules of a split install. The install is `install` plus everything it depends on.
 * The first wave is each installed implementer of `hook_modules_installed` with its dependencies.
 * The rest is grouped by dependency depth and cut into batches of at most `max`, so no batch holds
 * a module that depends on another module in the same batch.
 */
export function orderModules(
	infos: readonly ModuleInfo[],
	install: readonly string[],
	max = 24
): ModuleOrder {
	if (!Number.isInteger(max) || max < 1) {
		throw new BuildsmithError('Unsatisfiable', `batch size must be at least 1, got ${max}`);
	}
	const byName = new Map<string, ModuleInfo>();
	for (const info of infos) {
		if (byName.has(info.name)) {
			throw new BuildsmithError('Conflict', `module ${info.name} is listed twice`);
		}
		byName.set(info.name, info);
	}

	const universe = closure(install, byName);
	const implementers = [...universe].filter((n) => byName.get(n)!.implementsModulesInstalled);
	const wave = closure(implementers, byName);
	const sorted = dependenciesFirst(universe, byName);

	const batches = (names: string[]) =>
		Array.from({ length: Math.ceil(names.length / max) }, (_, i) =>
			names.slice(i * max, (i + 1) * max)
		);
	// one call with every implementer fails on large sites: trash asks for an action not yet there
	const first = batches(sorted.filter((n) => wave.has(n)));
	const depth = new Map<string, number>();
	const levels: string[][] = [];
	for (const name of sorted) {
		if (wave.has(name)) continue;
		const d = byName
			.get(name)!
			.dependencies.reduce(
				(m, dep) => (wave.has(dep) ? m : Math.max(m, depth.get(dep)! + 1)),
				0
			);
		depth.set(name, d);
		(levels[d] ??= []).push(name);
	}

	return { first, waves: levels.map(batches) };
}

// every module reachable from `start` through dependencies
function closure(start: readonly string[], byName: ReadonlyMap<string, ModuleInfo>): Set<string> {
	const seen = new Set<string>();
	const pending = start.map((name) => ({ name, from: undefined as string | undefined }));
	while (pending.length > 0) {
		const { name, from } = pending.pop()!;
		if (seen.has(name)) continue;
		const info = byName.get(name);
		if (info === undefined) {
			const why = from === undefined ? `${name} is in the install` : `${from} needs ${name}`;
			throw new BuildsmithError('Unsatisfiable', `${why}, which is not in the module list`, {
				remedy: 'scan the tree that declares the missing module'
			});
		}
		seen.add(name);
		for (const dep of info.dependencies) pending.push({ name: dep, from: name });
	}
	return seen;
}

// depth-first, names in sorted order: each module comes after everything it depends on
function dependenciesFirst(
	names: ReadonlySet<string>,
	byName: ReadonlyMap<string, ModuleInfo>
): string[] {
	const out: string[] = [];
	const state = new Map<string, 'open' | 'done'>();
	const visit = (name: string, path: string[]): void => {
		const s = state.get(name);
		if (s === 'done') return;
		if (s === 'open') {
			const cycle = [...path.slice(path.indexOf(name)), name].join(' > ');
			throw new BuildsmithError('Unsatisfiable', `dependency cycle: ${cycle}`, {
				remedy: 'remove one dependency from the cycle'
			});
		}
		state.set(name, 'open');
		for (const dep of byName.get(name)!.dependencies) visit(dep, [...path, name]);
		state.set(name, 'done');
		out.push(name);
	};
	for (const name of [...names].sort()) visit(name, []);
	return out;
}
