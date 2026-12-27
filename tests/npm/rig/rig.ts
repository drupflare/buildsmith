import { createHash } from 'node:crypto';
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { satisfies } from 'semver';
import { BudgetMeter, defaultBudget } from '../../../src/core/budget';
import type { Policy } from '../../../src/core/types';
import { installNpmLock } from '../../../src/npm/install';
import { resolveFrom, type NpmLockedPackage } from '../../../src/npm/lock';
import { parseBunLock, stripJsonc } from '../../../src/npm/lock-bun';
import { parsePackageLock } from '../../../src/npm/lock-npm';
import { npmRegistry } from '../../../src/npm/metadata';
import { resolveNpm, writePackageLock } from '../../../src/npm/resolve';
import { createMemoryBlobStore, readBytes } from '../../../src/storage/cas';

// rig tool for the npm lane: builds a subset lock, replays it, resolves, and compares trees
// usage: bun rig.js <select|replay|resolve|compare|locks> ...

const [command, ...args] = process.argv.slice(2);
const json = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const policy = (): Policy => ({
	lock: 'frozen',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'rig',
	budget: defaultBudget('latency')
});

const keyOf = (location: string) =>
	location
		.split('node_modules/')
		.filter(Boolean)
		.map((part) => part.replace(/\/$/, ''))
		.join('/');

function select(lockPath: string, manifestPath: string, outDir: string, roots: string[]) {
	const text = readFileSync(lockPath, 'utf8');
	const raw = JSON.parse(stripJsonc(text)) as {
		lockfileVersion: number;
		configVersion?: number;
		packages: Record<string, unknown>;
	};
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	const lock = parseBunLock(text);
	const byLocation = new Map(lock.packages.map((pkg) => [pkg.location, pkg] as const));
	const has = (location: string) => byLocation.has(location);
	const keep = new Set<string>();
	const walk = (pkg: NpmLockedPackage) => {
		if (keep.has(pkg.location)) return;
		keep.add(pkg.location);
		const edges = [
			...Object.keys(pkg.dependencies),
			...Object.keys(pkg.optionalDependencies),
			...Object.keys(pkg.peerDependencies).filter((name) => !pkg.optionalPeers.includes(name))
		];
		for (const name of edges) {
			const found = resolveFrom(has, pkg.location, name);
			if (found !== undefined) walk(byLocation.get(found)!);
		}
	};
	const dependencies: Record<string, string> = {};
	const devDependencies: Record<string, string> = {};
	for (const name of roots) {
		const top = byLocation.get(`node_modules/${name}`);
		if (!top) throw new Error(`${name} is not at the top level of the lock`);
		walk(top);
		const range =
			manifest.dependencies?.[name] ??
			manifest.devDependencies?.[name] ??
			lock.packages
				.map((pkg) => pkg.dependencies[name])
				.find((value) => value !== undefined && satisfies(top.version, value));
		if (range === undefined) throw new Error(`no range for ${name}`);
		if (
			manifest.devDependencies?.[name] !== undefined &&
			manifest.dependencies?.[name] === undefined
		) {
			devDependencies[name] = range;
		} else dependencies[name] = range;
	}
	const packages: Record<string, unknown> = {};
	for (const location of [...keep].sort())
		packages[keyOf(location)] = raw.packages[keyOf(location)];
	mkdirSync(outDir, { recursive: true });
	const spec = { name: 'subset', private: true, dependencies, devDependencies };
	writeFileSync(join(outDir, 'package.json'), `${JSON.stringify(spec, null, 2)}\n`);
	const subset = {
		lockfileVersion: raw.lockfileVersion,
		...(raw.configVersion !== undefined ? { configVersion: raw.configVersion } : {}),
		workspaces: { '': { name: 'subset', dependencies, devDependencies } },
		packages
	};
	writeFileSync(join(outDir, 'bun.lock'), `${JSON.stringify(subset, null, 2)}\n`);
	json({ roots, packages: keep.size, dependencies, devDependencies });
}

async function replay(lockPath: string, outDir: string) {
	const text = readFileSync(lockPath, 'utf8');
	const lock = lockPath.endsWith('.json') ? parsePackageLock(text) : parseBunLock(text);
	const blobs = createMemoryBlobStore();
	const meter = new BudgetMeter(defaultBudget('latency'));
	const started = performance.now();
	const result = await installNpmLock({
		lock,
		host: { fetch, blobs, credentials: { lease: async () => null } },
		meter,
		policy: policy(),
		target: { os: 'linux', arch: 'x64', abi: 'gnu' },
		dev: true
	});
	const wallMs = Math.round(performance.now() - started);
	for (const entry of result.manifest.entries) {
		const path = join(outDir, entry.path);
		mkdirSync(dirname(path), { recursive: true });
		if (entry.mode === '120000') symlinkSync(entry.target!, path);
		else {
			writeFileSync(path, (await readBytes(blobs, entry.digest!))!);
			chmodSync(path, entry.mode === '100755' ? 0o755 : 0o644);
		}
	}
	json({
		wallMs,
		stats: result.stats,
		peakMemoryBytes: meter.peakMemory,
		used: meter.used,
		entries: result.manifest.entries.length,
		selected: result.selected.length,
		skipped: result.skipped.map((s) => `${s.location} (${s.cause})`),
		requiresExecution: result.requiresExecution,
		warnings: result.warnings
	});
}

interface Seen {
	kind: 'file' | 'link';
	sha256?: string;
	exec?: boolean;
	mode?: string;
	target?: string;
}

function walkTree(root: string, base = root, out = new Map<string, Seen>()): Map<string, Seen> {
	for (const name of readdirSync(root).sort()) {
		const path = join(root, name);
		const stat = lstatSync(path);
		const rel = path.slice(base.length + 1);
		if (stat.isSymbolicLink()) out.set(rel, { kind: 'link', target: readlinkSync(path) });
		else if (stat.isDirectory()) walkTree(path, base, out);
		else {
			out.set(rel, {
				kind: 'file',
				sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
				exec: (stat.mode & 0o111) !== 0,
				mode: (stat.mode & 0o777).toString(8)
			});
		}
	}
	return out;
}

function compare(bunDir: string, mineDir: string) {
	const bun = walkTree(bunDir);
	const mine = walkTree(mineDir);
	const onlyBun = [...bun.keys()].filter((path) => !mine.has(path));
	const onlyMine = [...mine.keys()].filter((path) => !bun.has(path));
	const content: string[] = [];
	const execution: string[] = [];
	const links: string[] = [];
	const kinds: string[] = [];
	const modes = new Map<string, number>();
	let same = 0;
	for (const [path, a] of bun) {
		const b = mine.get(path);
		if (!b) continue;
		if (a.kind !== b.kind) kinds.push(`${path}: bun ${a.kind}, mine ${b.kind}`);
		else if (a.kind === 'link') {
			if (a.target !== b.target) links.push(`${path}: bun ${a.target}, mine ${b.target}`);
			else same++;
		} else {
			if (a.sha256 !== b.sha256) content.push(path);
			else if (a.exec !== b.exec) execution.push(`${path}: bun ${a.mode}, mine ${b.mode}`);
			else same++;
			modes.set(a.mode!, (modes.get(a.mode!) ?? 0) + 1);
		}
	}
	json({
		bunEntries: bun.size,
		mineEntries: mine.size,
		identical: same,
		onlyBun,
		onlyMine,
		contentDiffers: content,
		execBitDiffers: execution,
		linkDiffers: links,
		kindDiffers: kinds,
		bunModeCounts: Object.fromEntries(modes)
	});
}

async function resolveManifest(manifestPath: string, outLock: string) {
	const blobs = createMemoryBlobStore();
	const meter = new BudgetMeter(defaultBudget('latency'));
	const registry = npmRegistry({
		host: { fetch, blobs, credentials: { lease: async () => null } },
		meter
	});
	const started = performance.now();
	const result = await resolveNpm({
		manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>,
		registry,
		meter
	});
	writeFileSync(outLock, writePackageLock(result.lock));
	json({
		wallMs: Math.round(performance.now() - started),
		packages: result.selected.length,
		requests: meter.used.requests,
		transferBytes: meter.used.transfer,
		decisions: meter.used.decisions,
		warnings: result.warnings
	});
}

function locks(mineLock: string, npmLock: string) {
	const read = (path: string) =>
		new Map(
			parsePackageLock(readFileSync(path, 'utf8')).packages.map(
				(pkg) => [pkg.location, pkg.version] as const
			)
		);
	const mine = read(mineLock);
	const npm = read(npmLock);
	json({
		mine: mine.size,
		npm: npm.size,
		identical: [...mine].filter(([location, version]) => npm.get(location) === version).length,
		onlyMine: [...mine].filter(([location]) => !npm.has(location)),
		onlyNpm: [...npm].filter(([location]) => !mine.has(location)),
		versionDiffers: [...mine]
			.filter(([location, version]) => npm.has(location) && npm.get(location) !== version)
			.map(([location, version]) => `${location}: mine ${version}, npm ${npm.get(location)}`)
	});
}

if (command === 'select') select(args[0]!, args[1]!, args[2]!, args.slice(3));
else if (command === 'replay') await replay(args[0]!, args[1]!);
else if (command === 'compare') compare(args[0]!, args[1]!);
else if (command === 'resolve') await resolveManifest(args[0]!, args[1]!);
else if (command === 'locks') locks(args[0]!, args[1]!);
else throw new Error('usage: rig.js <select|replay|resolve|compare|locks> ...');
