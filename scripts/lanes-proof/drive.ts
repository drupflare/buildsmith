import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installerLayout, installLock } from '../../src/composer/install';
import { binLinks, type RootManifest } from '../../src/composer/installers';
import { lockedPackages, parseLock } from '../../src/composer/lock';
import { BudgetMeter, defaultBudget } from '../../src/core/budget';
import { sha256Hex } from '../../src/core/hash';
import type { Policy } from '../../src/core/types';
import { createMemoryBlobStore } from '../../src/storage/cas';
import { lazyPack } from '../../src/storage/lazy-pack';
import { memberDigest } from './members';

const [lockPath, composerPath, distDir, workerUrl, outPath] = process.argv.slice(2) as [
	string,
	string,
	string,
	string,
	string
];

interface Io {
	heads: number;
	reads: number;
	writes: number;
	deletes: number;
}

interface FetchedDist {
	name: string;
	url: string;
	file: string;
}

// the same rewrite composer/install.ts makes for an api.github.com zipball
function codeload(url: string): string {
	const match =
		/^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/zipball\/([0-9a-f]{40})$/.exec(url);
	return match ? `https://codeload.github.com/${match[1]}/legacy.zip/${match[2]}` : url;
}

const manifest = JSON.parse(readFileSync(join(distDir, 'manifest.json'), 'utf8')) as {
	dists: FetchedDist[];
};
const fileOf = new Map<string, string>();
for (const dist of manifest.dists) {
	fileOf.set(dist.url, dist.file);
	fileOf.set(codeload(dist.url), dist.file);
}

const served = (async (href: string) => {
	const file = fileOf.get(href);
	if (!file) return new Response('no such dist', { status: 404 });
	return new Response(readFileSync(join(distDir, file)));
}) as typeof fetch;

const lock = parseLock(readFileSync(lockPath, 'utf8'));
const composerJson = JSON.parse(readFileSync(composerPath, 'utf8')) as Record<string, unknown>;
const budget = defaultBudget('latency');
const policy: Policy = {
	lock: 'prefer',
	objective: 'latency',
	compression: { mode: 'auto' },
	trustScope: 'proof',
	budget
};

const serialStart = performance.now();
const serialBlobs = createMemoryBlobStore();
const serial = await installLock({
	lock,
	composerJson,
	host: { fetch: served, blobs: serialBlobs, credentials: { lease: async () => null } },
	meter: new BudgetMeter(budget),
	policy
});
const serialInstallMs = performance.now() - serialStart;

const packStart = performance.now();
const serialPack = await lazyPack(serial.manifest, serialBlobs);
const serialPackMs = performance.now() - packStart;
const serialPlain = await memberDigest(serialPack.blob, serialPack.index);

const lockedByName = new Map(lockedPackages(lock).map((pkg) => [pkg.name, pkg]));
const urlOf = new Map([...lockedByName].map(([name, pkg]) => [name, pkg.dist?.url ?? '']));
const selected = serial.selected.filter((pkg) => pkg.digest !== undefined);
const dists = selected.map((pkg) => ({
	url: codeload(urlOf.get(pkg.name)!),
	dir: pkg.installPath,
	name: pkg.name
}));

const layout = installerLayout(lock, false);
const bins = selected.flatMap((pkg) =>
	binLinks(lockedByName.get(pkg.name)!, composerJson as RootManifest, layout).map((link) => ({
		...link,
		package: pkg.name
	}))
);

const scope = `r${Date.now().toString(36)}.`;
const laneStart = performance.now();
const response = await fetch(`${workerUrl}/bake`, {
	method: 'POST',
	headers: {
		'content-type': 'application/json',
		authorization: `Bearer ${process.env.BAKE_TOKEN ?? ''}`
	},
	body: JSON.stringify({ scope, dists: dists.map(({ url, dir }) => ({ url, dir })), bins })
});
if (!response.ok) throw new Error(`worker answered ${response.status}`);
const lane = (await response.json()) as {
	digests: string[];
	manifest: string;
	entries: number;
	pack: { bytes: number; blob: string; index: string; entries: number; plain: string };
	wall: Record<string, number>;
	io: { coordinator: Io; lanes: Io; total: Io };
	tasks: {
		id: string;
		name: string;
		state: string;
		attempt: number;
		ms: number | null;
		bytes?: number;
	}[];
};
const laneMs = performance.now() - laneStart;

// checks that must pass
const failed: string[] = [];
const fetchRows = lane.tasks.filter((task) => task.name === 'fetch');
const fetchDetail: unknown[] = [];
dists.forEach((dist, i) => {
	const local = readFileSync(join(distDir, fileOf.get(dist.url)!));
	const localDigest = `sha256:${sha256Hex(local)}`;
	if (lane.digests[i] === localDigest) return;
	failed.push(`fetched bytes ${dist.name}`);
	fetchDetail.push({
		name: dist.name,
		laneDigest: lane.digests[i],
		localDigest,
		localBytes: local.byteLength,
		laneBytes: fetchRows[i]?.bytes ?? null
	});
});
if (lane.manifest !== serial.manifest.digest) failed.push('manifest digest');
if (lane.entries !== serial.manifest.entries.length) failed.push('entry count');
if (lane.pack.plain !== serialPlain) failed.push('pack member content');
if (lane.pack.entries !== serialPack.index.length) failed.push('pack entry count');
if (lane.tasks.some((task) => task.state !== 'done')) failed.push('a task did not finish');

// differences measured and explained, not failures
const known = {
	packCompressed: {
		serialBytes: serialPack.blob.byteLength,
		laneBytes: lane.pack.bytes,
		cause: 'deflate output differs between bun and workerd; offsets and lengths follow it'
	}
};

const perName = (name: string) =>
	lane.tasks.filter((task) => task.name === name).map((task) => task.ms ?? 0);
const summary = (values: number[]) => ({
	count: values.length,
	sum: values.reduce((a, b) => a + b, 0),
	max: Math.max(0, ...values)
});

const result = {
	scope,
	failed,
	fetchDetail,
	known,
	r2: lane.io,
	r2Before: {
		note: 'derived from the per-file code path, not counted',
		files: serialPack.index.length,
		ops: 4 * serialPack.index.length
	},
	dists: dists.length,
	serial: {
		installMs: Math.round(serialInstallMs),
		packMs: Math.round(serialPackMs),
		entries: serial.manifest.entries.length,
		packBytes: serialPack.blob.byteLength,
		packEntries: serialPack.index.length
	},
	lanes: {
		wallMs: Math.round(laneMs),
		phases: lane.wall,
		packBytes: lane.pack.bytes,
		packEntries: lane.pack.entries,
		fetch: summary(perName('fetch')),
		extract: summary(perName('extract')),
		pack: summary(perName('pack'))
	}
};
writeFileSync(outPath, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result, null, 1));
