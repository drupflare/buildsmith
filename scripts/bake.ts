import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { bakeBooted } from '../src/hosts/node/bake-booted';
import { bakeRuntime, type Cms, type DriverDirs } from '../src/hosts/node/bake-runtime';
import {
	checkoutSource,
	hydrateWorker,
	isDirSpec,
	type SourceInput
} from '../src/hosts/node/resolve-source';
import { createNodeHost } from '../src/hosts/node/store';

const FLAGS = new Set([
	'cms',
	'worker',
	'src',
	'profile',
	'module',
	'drupflare',
	'rom',
	'stream-http',
	'cache',
	'out',
	'cpus',
	'dep'
]);
const CMSES: readonly Cms[] = ['drupal', 'wordpress', 'joomla'];

/**
 * The flags of a bake run. Each source is a directory or a git spec (see `parseSourceSpec`); unset
 * paths take the defaults bakeRuntime applies. `dep` may repeat: `--dep <npm name>=<spec>`.
 */
export function parseBakeArgs(argv: readonly string[]) {
	const values = new Map<string, string>();
	const deps: { name: string; spec: string }[] = [];
	const modules: string[] = [];
	let noBoot = false;
	for (let at = 0; at < argv.length;) {
		const name = argv[at] ?? '';
		if (name === '--no-boot') {
			noBoot = true;
			at += 1;
			continue;
		}
		at += 2;
		if (!name.startsWith('--') || !FLAGS.has(name.slice(2)))
			throw new Error(`unknown argument ${name}`);
		const value = argv[at - 1];
		if (value === undefined || value.startsWith('--'))
			throw new Error(`pass a value after ${name}`);
		if (name === '--module') {
			modules.push(value);
			continue;
		}
		if (name === '--dep') {
			const eq = value.indexOf('=');
			if (eq <= 0 || eq === value.length - 1) throw new Error('pass --dep <npm name>=<spec>');
			deps.push({ name: value.slice(0, eq), spec: value.slice(eq + 1) });
			continue;
		}
		values.set(name.slice(2), value);
	}
	const cms = values.get('cms') as Cms | undefined;
	if (cms === undefined || !CMSES.includes(cms))
		throw new Error('pass --cms drupal|wordpress|joomla');
	const worker = values.get('worker');
	if (worker === undefined) throw new Error('pass --worker <checkout or git spec>');
	const drivers: DriverDirs = {
		drupflare: values.get('drupflare'),
		rom: values.get('rom'),
		streamHttp: values.get('stream-http')
	};
	return {
		cms,
		worker,
		src: values.get('src'),
		profile: values.get('profile'),
		modules,
		cache: values.get('cache'),
		out: values.get('out'),
		cpus: values.get('cpus') ?? 'unset',
		boot: !noBoot,
		deps,
		drivers: Object.fromEntries(
			Object.entries(drivers).filter(([, dir]) => dir !== undefined)
		) as DriverDirs
	};
}

async function main(argv: readonly string[]) {
	const args = parseBakeArgs(argv);
	const log = (line: string) => console.log(line);
	const specs = [args.worker, ...Object.values(args.drivers), ...args.deps.map((d) => d.spec)];
	const anyGit = specs.some((spec) => !isDirSpec(spec));
	if (args.deps.length > 0 && isDirSpec(args.worker))
		throw new Error('--dep needs a git --worker spec; a directory is used as it is');
	const cacheRoot = resolve(args.cache ?? 'bake-cache');
	const host = createNodeHost({ root: join(cacheRoot, 'store') });

	const overrides: Record<string, string> = {};
	for (const dep of args.deps) {
		overrides[dep.name] = (await checkoutSource(dep.spec, { cache: cacheRoot, host, log })).dir;
	}
	const suffix =
		args.deps.length > 0
			? createHash('sha256')
					.update(JSON.stringify(Object.entries(overrides).sort()))
					.digest('hex')
					.slice(0, 12)
			: undefined;
	const worker = await checkoutSource(args.worker, {
		cache: cacheRoot,
		host,
		input: 'worker',
		...(suffix ? { suffix } : {}),
		hydrate: (dir) => hydrateWorker(dir, { host, overrides, log }),
		log
	});
	log(`worker ${worker.dir}${worker.commit ? ` (${worker.commit})` : ''}`);

	const driverInputs: Record<keyof DriverDirs, SourceInput> = {
		drupflare: 'drupflare',
		rom: 'rom',
		streamHttp: 'stream-http'
	};
	const drivers: DriverDirs = {};
	for (const key of Object.keys(driverInputs) as (keyof DriverDirs)[]) {
		const spec = args.drivers[key];
		if (spec === undefined) continue;
		drivers[key] = (
			await checkoutSource(spec, { cache: cacheRoot, host, input: driverInputs[key], log })
		).dir;
	}

	const result = await bakeRuntime(worker.dir, {
		cms: args.cms,
		src: args.src,
		profile: args.profile,
		modules: args.modules,
		cache: args.cache ?? (anyGit ? cacheRoot : undefined),
		drivers,
		log
	});
	const out = args.out ?? `${result.cache}/${args.cms}-row.json`;
	const writeRow = (booted?: Awaited<ReturnType<typeof bakeBooted>>) =>
		writeFileSync(
			out,
			`${JSON.stringify({ ...result, ...(booted ? { booted } : {}), containerCpus: args.cpus }, null, 2)}\n`
		);
	writeRow();
	const booted = args.boot ? await bakeBooted(worker.dir, { cms: args.cms, log }) : undefined;
	if (booted) writeRow(booted);
	const seconds = (ms: number) => (ms / 1000).toFixed(2);
	console.log('stage\twall_s\trss_MB\tpeak_MB(process)');
	for (const stage of result.stages) {
		console.log(
			`${stage.stage}\t${seconds(stage.wallMs)}\t${stage.rssMb.toFixed(0)}\t${stage.peakRssMb.toFixed(0)}`
		);
	}
	for (const stage of booted?.stages ?? []) {
		console.log(`booted:${stage.stage}\t${seconds(stage.wallMs)}\t-\t-`);
	}
	for (const skip of booted?.skipped ?? []) {
		console.log(`skipped\t${skip.artifact}\t${skip.reason}`);
	}
	console.log('php operation\tcalls\twall_s');
	for (const [name, value] of Object.entries(result.operations)) {
		console.log(`${name}\t${value.calls}\t${seconds(value.wallMs)}`);
	}
	console.log(`total\t${seconds(result.totalMs)}`);
	console.log(
		JSON.stringify({
			cms: args.cms,
			files: result.files,
			bytes: result.bytes,
			written: result.written.length
		})
	);
}

if (import.meta.main) {
	await main(process.argv.slice(2));
}
