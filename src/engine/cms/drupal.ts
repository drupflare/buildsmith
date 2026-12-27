import { overlayFiles } from '../../bake/overlay';
import { anachronBootstrap, hasLegacyInfo } from '../../cms/drupal/bootstrap';
import { patchDrupalCore } from '../../cms/drupal/core-patches';
import { exportBundle } from '../../cms/drupal/export';
import { PROVISION_OPERATION, provisionDrupal } from '../../cms/drupal/install';
import {
	PROFILE_DIR,
	packageProject,
	profileProject,
	repositoryProject,
	stockProject,
	tolerantPatches,
	withRequire,
	type PackageResult,
	type ProjectResult,
	type ProjectSpec
} from '../../cms/drupal/project/build';
import { PACKAGE_DIR, enablesOf, type InfoFile } from '../../cms/drupal/project/package';
import {
	STOCK_COMMIT,
	STOCK_VERSION,
	stockComposerJson,
	stockCore
} from '../../cms/drupal/project/stock';
import { projectTree } from '../../cms/drupal/project/tree';
import type { PathFile } from '../../composer/install';
import { readJsonLoose } from '../../composer/json';
import { phpOnlyTree } from '../../composer/platform-tree';
import { findTemplate, templateComposerJson } from '../../composer/template';
import { canonicalDigest } from '../../core/canonical';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import type {
	ExportRequest,
	ProvisionRequest,
	Task,
	TreeEntry,
	TreeManifest
} from '../../core/types';
import { overlayOutputs } from '../../php/job';
import { putBytes, readBytes } from '../../storage/cas';
import { buildManifest } from '../../storage/manifest';
import { installComposer, type ComposerInput } from '../composer';
import {
	COMMIT,
	assertOnline,
	pinnedOutput,
	planSource,
	recordInstall,
	requireRunner,
	siteName,
	task,
	textOf,
	treeOf,
	type CmsProvision,
	type Ctx,
	type PlanContext
} from '../context';

/** Input of a Drupal `provision` request. `site.name` is required. */
export interface DrupalInput {
	site: { name: string; mail?: string; adminName?: string; adminMail?: string; dir?: string };
	modules?: string[];
	postInstall?: string;
	/** Install form values by form ID and field, as drush's `form.field=value` arguments name them. */
	forms?: Record<string, Record<string, string>>;
	/** Recipe name to the recipes its `recipes` key must also list. For a profile's own recipe. */
	recipeRequires?: Record<string, string[]>;
	/** What to build. Without it the source tree is the project. */
	project?: ProjectSpec;
}

/** Input of an `export` request. Header fields the caller knows and the tree does not. */
export interface ExportInput {
	entryId: string;
	commit: string;
	phpVersion: string;
	buildSeconds: number;
	/** The database file in the tree. Left out for a host whose exporter reads an open database. */
	databasePath?: string;
	filesRoot: string;
	patchesFailed?: { package: string; patch: string }[];
}

const DRUSH = { name: 'drush/drush', rule: 'project:drush' };
const KINDS = ['stock', 'profile', 'repository', 'package'];
const LAYOUT: [from: string, to: string][] = [
	['recipes', 'recipes'],
	['starter-theme', 'themes/custom']
];

export function drupalInput(request: ProvisionRequest): DrupalInput {
	siteName(request);
	const input = request.input as unknown as DrupalInput;
	const kind = input.project?.kind;
	if (kind !== undefined && !KINDS.includes(kind)) {
		throw new BuildsmithError(
			'PolicyDenied',
			`input.project.kind ${String(kind)} is not valid`,
			{ stage: 'plan', remedy: 'use stock, profile, repository or package' }
		);
	}
	return input;
}

async function plan(request: ProvisionRequest, ctx: PlanContext) {
	const input = drupalInput(request);
	const project = input.project;
	const policy = project?.kind === 'profile' ? tolerantPatches(ctx.policy) : ctx.policy;
	let sourceTasks: Task[] = [];
	if (request.source !== undefined) {
		if (project?.kind === 'stock') {
			throw new BuildsmithError('PolicyDenied', 'a stock project takes no source', {
				stage: 'plan',
				remedy: 'remove source, or use a profile or repository project'
			});
		}
		sourceTasks = await planSource(request.source, { ...ctx, policy });
	} else if (project?.kind !== 'stock') {
		throw new BuildsmithError('Unsatisfiable', 'a provision request needs a source', {
			stage: 'plan',
			remedy: 'set source, or set input.project to a stock project'
		});
	}
	const last = sourceTasks[sourceTasks.length - 1];
	if (project?.kind === 'stock' && stockCore(request.cms.version) === STOCK_VERSION) {
		ctx.pins['project.commit'] = STOCK_COMMIT;
	}
	if (project?.kind === 'profile' && typeof project.template === 'string') {
		assertOnline(policy);
		const release = await findTemplate(project.template, { ...ctx, policy });
		ctx.pins['project.template'] = `${release.name}:${release.version}`;
	}
	const projectTasks = project
		? [
				task('project.inputs', 'layout', 'project-inputs', {
					needs: last ? [last.id] : [],
					inputs: last ? [`${last.id}/tree`] : [],
					outputs: ['tree'],
					key: `project:${canonicalDigest({ project, source: last?.idempotencyKey ?? null, template: ctx.pins['project.template'] ?? null, ...(input.recipeRequires ? { recipeRequires: input.recipeRequires } : {}) })}`
				})
			]
		: [];
	const from = projectTasks[0]?.id ?? last!.id;
	const profile = request.profile ?? defaultProfile(project);
	return {
		policy,
		operations: [PROVISION_OPERATION],
		tasks: [
			...sourceTasks,
			...projectTasks,
			task('provision.prepare', 'layout', 'composer-prepare', {
				needs: [from],
				inputs: [`${from}/tree`],
				outputs: ['tree'],
				key: `prepare:${projectTasks[0]?.idempotencyKey ?? last!.idempotencyKey}`
			}),
			task('provision.install', 'execute', 'drupal-install', {
				needs: ['provision.prepare'],
				inputs: ['provision.prepare/tree'],
				outputs: ['tree', 'database'],
				key: `drupal:${profile}:${(input.modules ?? []).join(',')}:${input.site.dir ?? 'default'}:${input.site.name}${input.forms ? `:${canonicalDigest(input.forms)}` : ''}`
			})
		]
	};
}

export function exportInput(request: ExportRequest): ExportInput {
	const input = request.input as Partial<ExportInput> | undefined;
	const required = ['entryId', 'commit', 'phpVersion', 'filesRoot'] as const;
	for (const key of required) {
		if (typeof input?.[key] !== 'string' || input[key] === '') {
			throw new BuildsmithError('Unsatisfiable', `an export request needs input.${key}`, {
				stage: 'plan',
				remedy: `set input.${key}`
			});
		}
	}
	if (!COMMIT.test(input!.commit!)) {
		throw new BuildsmithError('Unsatisfiable', 'input.commit must be a 40-digit commit ID', {
			stage: 'plan',
			remedy: 'pin the source commit'
		});
	}
	if (typeof input!.buildSeconds !== 'number') {
		throw new BuildsmithError('Unsatisfiable', 'an export request needs input.buildSeconds', {
			stage: 'plan',
			remedy: 'set input.buildSeconds'
		});
	}
	return input as ExportInput;
}

/** An export is the DFTB1 bundle of an installed Drupal site. */
export function planExport(request: ExportRequest): Task {
	const input = exportInput(request);
	return task('export.bundle', 'transform', 'dftb1-bundle', {
		inputs: [request.tree],
		outputs: ['bundle'],
		key: `dftb1:${request.tree}:${canonicalDigest(input)}`
	});
}

function projectOf(ctx: Ctx): ProjectSpec | undefined {
	return drupalInput(ctx.plan.request as ProvisionRequest).project;
}

/** The profile an install runs when the request names none: the stock profile, else standard. */
function defaultProfile(project: ProjectSpec | undefined): string {
	return project?.kind === 'stock' ? project.profile : 'standard';
}

/** The tree directory a profile or package repository moves under. */
function localDir(spec: ProjectSpec): string | undefined {
	return spec.kind === 'profile'
		? PROFILE_DIR
		: spec.kind === 'package'
			? PACKAGE_DIR
			: undefined;
}

const isFile = (entry: TreeEntry) => entry.mode === '100644' || entry.mode === '100755';

async function composerProvision(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const base = await treeOf(ctx, t.needs[0]!);
	const composerDigest = base.entries.find((e) => e.path === 'composer.json')?.digest;
	if (!composerDigest) {
		throw new BuildsmithError('Unsatisfiable', 'the source tree has no composer.json', {
			stage: 'layout',
			remedy: 'point the source at a Drupal project root'
		});
	}
	const composerText = await textOf(ctx.host, composerDigest, 'the composer.json bytes');
	const lockDigest = base.entries.find((e) => e.path === 'composer.lock')?.digest;
	const lockText = lockDigest
		? await textOf(ctx.host, lockDigest, 'the composer.lock bytes')
		: undefined;
	const spec = projectOf(ctx);
	const dir = spec ? localDir(spec) : undefined;
	const local = dir !== undefined ? await localPath(ctx, base, dir) : undefined;
	const legacyInfo = await hasLegacyInfo(base.entries, ctx.host);
	const { manifest } = await installComposer(ctx, {
		composerText,
		...(lockText !== undefined ? { lockText } : {}),
		base,
		...(local ?? {}),
		// drush is ours to add, so it must not be what fails a build
		...(spec && spec.kind !== 'stock' ? { optional: [DRUSH] } : {}),
		bootstrap: (relaxations) => drupalBootstrap(relaxations, { legacyInfo })
	});
	let kept = manifest;
	if (dir !== undefined) {
		kept = await buildManifest(manifest.entries.filter((e) => !e.path.startsWith(`${dir}/`)));
		await ctx.host.trees.put(kept.entries);
	}
	return { tree: (await phpOnlyTree(kept, ctx.host)).digest };
}

/** Anachron's switches for the relaxations a solve applied and for a legacy-converted tree. */
export function drupalBootstrap(
	relaxations: readonly { ruleId: string }[],
	options: { legacyInfo?: boolean } = {}
) {
	const file = anachronBootstrap(relaxations, options);
	return file ? [file] : [];
}

/** The repository copy under `dir` in the base tree, as the path package the root composer.json names. */
async function localPath(
	ctx: Ctx,
	base: TreeManifest,
	dir: string
): Promise<Pick<ComposerInput, 'paths' | 'pathSources'>> {
	const files = base.entries.filter(
		(e) => e.path.startsWith(`${dir}/`) && e.digest !== undefined && isFile(e)
	);
	const composer = files.find((e) => e.path === `${dir}/composer.json`);
	if (!composer?.digest) {
		throw new BuildsmithError('Unsatisfiable', `the ${dir} repository has no composer.json`, {
			stage: 'layout',
			remedy: 'point the source at a repository with a composer.json'
		});
	}
	const text = await textOf(ctx.host, composer.digest, `the ${dir} composer.json bytes`);
	const json = readJsonLoose(text, 'composer.json').value as Record<string, unknown>;
	return {
		paths: [{ composerJson: json, url: dir, fallbackVersion: 'dev-main' }],
		pathSources: async (url) => {
			const prefix = `${url}/`;
			const out = new Map<string, Uint8Array | PathFile>();
			for (const e of files) {
				if (!e.path.startsWith(prefix)) continue;
				const bytes = await readBytes(ctx.host.blobs, e.digest!);
				if (bytes === null) {
					throw new BuildsmithError(
						'Unsatisfiable',
						`${e.path} is not in the blob store`,
						{ stage: 'fetch' }
					);
				}
				out.set(e.path.slice(prefix.length), {
					bytes,
					mode: e.mode === '100755' ? 0o755 : 0o644
				});
			}
			return out;
		}
	};
}

/**
 * The project a request names, as the tree the composer step reads: a stock project comes from the
 * shipped lock, a profile or repository from the source tree with its root composer.json rewritten.
 */
async function projectInputs(ctx: Ctx, t: Task): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ProvisionRequest;
	const spec = projectOf(ctx);
	if (!spec) {
		throw new BuildsmithError('UnsupportedFeature', 'the request names no project', {
			stage: 'plan'
		});
	}
	let result: ProjectResult;
	let base: TreeManifest | undefined;
	if (spec.kind === 'stock') {
		result = stockProject(request.cms.version);
	} else if (spec.kind === 'package') {
		const packaged = await packageInputs(
			ctx,
			t,
			spec.drush ?? ctx.plan.policy.lock !== 'frozen'
		);
		result = packaged.result;
		base = packaged.base;
	} else {
		base = await treeOf(ctx, t.needs[0]!);
		const composerDigest = base.entries.find((e) => e.path === 'composer.json')?.digest;
		if (!composerDigest) {
			throw new BuildsmithError('Unsatisfiable', 'the source tree has no composer.json', {
				stage: 'layout',
				remedy: 'point the source at a project root'
			});
		}
		const json = readJsonLoose(
			await textOf(ctx.host, composerDigest, 'the composer.json bytes'),
			'composer.json'
		).value as Record<string, unknown>;
		const lockDigest = base.entries.find((e) => e.path === 'composer.lock')?.digest;
		const lock = lockDigest
			? await textOf(ctx.host, lockDigest, 'the composer.lock bytes')
			: undefined;
		// adding drush drops the lock, which a frozen build cannot solve again
		const drush = spec.drush ?? ctx.plan.policy.lock !== 'frozen';
		result =
			spec.kind === 'profile'
				? profileProject({ profile: json, template: await templateOf(ctx, spec), drush })
				: repositoryProject({ composerJson: json, lock, omit: spec.omit, drush });
	}
	result = withRequire(result, spec.require);
	for (const r of result.relaxations) ctx.acc.relaxations.push({ ...r });
	for (const warning of result.warnings) ctx.emit(t, warning);
	const manifest = await projectTree(ctx.host, result, base, { dir: localDir(spec) });
	if (spec.kind !== 'profile') return { tree: manifest.digest };
	const laid = await profileLayout(
		ctx,
		manifest.entries,
		drupalInput(request).recipeRequires ?? {}
	);
	return { tree: laid.digest };
}

/** The tree path a profile file is laid at, or undefined when the install does not read it there. */
export function layoutPath(path: string): string | undefined {
	for (const [from, to] of LAYOUT) {
		const prefix = `${PROFILE_DIR}/${from}/`;
		if (path.startsWith(prefix)) return `${to}/${path.slice(prefix.length)}`;
	}
	return undefined;
}

/** Lists each name in the file's `recipes` key, adding the key when the file has none. */
export function addRecipes(text: string, names: readonly string[]): string {
	const items = names.map((name) => `  - ${name}\n`).join('');
	return /^recipes:/m.test(text)
		? text.replace(/^recipes:.*\n/m, (line) => line + items)
		: `recipes:\n${items}${text}`;
}

/**
 * Copies a profile's recipes and starter theme to where its install reads them, beside the web
 * root, as the native build does. A recipe named in `requires` lists the names it needs.
 */
async function profileLayout(
	ctx: Ctx,
	entries: readonly TreeEntry[],
	requires: Readonly<Record<string, readonly string[]>>
): Promise<TreeManifest> {
	const kept = new Map(entries.map((entry) => [entry.path, entry] as const));
	for (const entry of entries) {
		const path = layoutPath(entry.path);
		if (path === undefined || !isFile(entry) || entry.digest === undefined) continue;
		const name = /^recipes\/([^/]+)\/recipe\.yml$/.exec(path)?.[1];
		const names = name === undefined ? undefined : requires[name];
		if (names === undefined || names.length === 0) {
			kept.set(path, { ...entry, path });
			continue;
		}
		const bytes = new TextEncoder().encode(
			addRecipes(await textOf(ctx.host, entry.digest, 'the recipe.yml bytes'), names)
		);
		const digest = await putBytes(ctx.host.blobs, bytes);
		kept.set(path, { path, mode: entry.mode, size: bytes.byteLength, digest });
	}
	const manifest = await buildManifest([...kept.values()]);
	await ctx.host.trees.put(manifest.entries);
	return manifest;
}

/** The template a profile is installed into: the one given, or the release the plan pinned. */
async function templateOf(
	ctx: Ctx,
	spec: Extract<ProjectSpec, { kind: 'profile' }>
): Promise<Record<string, unknown> | undefined> {
	if (typeof spec.template !== 'string') return spec.template;
	const options = {
		host: ctx.host,
		meter: ctx.meter,
		policy: ctx.plan.policy,
		...(ctx.signal ? { signal: ctx.signal } : {})
	};
	const release = await findTemplate(ctx.plan.pins['project.template']!, options);
	return templateComposerJson(release, options);
}

/**
 * A package repository as the tree the composer step reads. Its composer.json comes from the
 * repository, or is synthesised from its info files and added to the base.
 */
async function packageInputs(
	ctx: Ctx,
	t: Task,
	drush: boolean
): Promise<{ result: PackageResult; base: TreeManifest }> {
	const base = await treeOf(ctx, t.needs[0]!);
	const digest = base.entries.find((e) => e.path === 'composer.json')?.digest;
	const composerJson = digest
		? (readJsonLoose(await textOf(ctx.host, digest, 'the composer.json bytes'), 'composer.json')
				.value as Record<string, unknown>)
		: undefined;
	const result = packageProject({
		...(composerJson !== undefined ? { composerJson } : {}),
		infos: await infoFiles(ctx, base, ''),
		template: stockComposerJson((ctx.plan.request as ProvisionRequest).cms.version),
		drush
	});
	if (!result.synthesized) return { result, base };
	const bytes = new TextEncoder().encode(`${JSON.stringify(result.packageJson, null, 4)}\n`);
	const entry: TreeEntry = {
		path: 'composer.json',
		mode: '100644',
		size: bytes.byteLength,
		digest: await putBytes(ctx.host.blobs, bytes)
	};
	return { result, base: { ...base, entries: [...base.entries, entry] } };
}

/** The `*.info.yml` files under `prefix`, with paths relative to it. */
async function infoFiles(ctx: Ctx, base: TreeManifest, prefix: string): Promise<InfoFile[]> {
	const out: InfoFile[] = [];
	for (const e of base.entries) {
		if (!e.path.startsWith(prefix) || !e.path.endsWith('.info.yml')) continue;
		if (e.digest === undefined || !isFile(e)) continue;
		out.push({
			path: e.path.slice(prefix.length),
			text: await textOf(ctx.host, e.digest, 'the info file bytes')
		});
	}
	return out;
}

/** The modules and themes a package build enables, from the info files under its copy. */
async function packageEnables(ctx: Ctx): Promise<ReturnType<typeof enablesOf>> {
	if (projectOf(ctx)?.kind !== 'package') return { modules: [], themes: [], warnings: [] };
	const inputs = await treeOf(ctx, 'project.inputs');
	return enablesOf(await infoFiles(ctx, inputs, `${PACKAGE_DIR}/`));
}

async function drupalInstall(ctx: Ctx): Promise<Record<string, Digest>> {
	const { plan: built, host, acc, clock } = ctx;
	const request = built.request as ProvisionRequest;
	const input = drupalInput(request);
	const prepared = pinnedOutput(ctx, 'provision.prepare', 'tree');
	const runner = requireRunner(ctx, PROVISION_OPERATION);
	const enables = await packageEnables(ctx);
	acc.remaining.push(...enables.warnings);
	const base = await treeOf(ctx, 'provision.prepare');
	const started = clock();
	// a real Fiber aborts the interpreter; the port is for the run, and the output keeps `base`
	const { files: ported } = await patchDrupalCore(
		{ tree: base, blobs: host.blobs },
		{ fibersOnly: true }
	);
	const running = ported.length
		? (
				await host.trees.put(
					(await overlayFiles({ tree: base, blobs: host.blobs }, ported)).tree.entries
				)
			).digest
		: prepared;
	const outcome = await provisionDrupal({
		tree: { digest: running },
		profile: request.profile ?? defaultProfile(input.project),
		site: {
			...input.site,
			...(host.adminPassword !== undefined ? { adminPassword: host.adminPassword } : {})
		},
		modules: [...new Set([...(input.modules ?? []), ...enables.modules])],
		themes: enables.themes,
		...(host.drupalDatabase ? { database: host.drupalDatabase } : {}),
		onProgress: (done, total, task) =>
			ctx.step({
				seq: 0,
				task: '',
				stage: 'execute',
				severity: 'info',
				message: `Drupal installer task ${done} of ${total}${task ? `: ${task}` : ''}`,
				step: { done, total }
			}),
		onLog: (message) =>
			ctx.step({ seq: 0, task: '', stage: 'execute', severity: 'info', message }),
		runner,
		host,
		meter: ctx.meter,
		...(input.postInstall !== undefined ? { postInstall: input.postInstall } : {}),
		...(input.forms !== undefined ? { forms: input.forms } : {}),
		...(ctx.signal ? { signal: ctx.signal } : {})
	});
	const manifest = await overlayOutputs(host, base, outcome.result.outputs);
	recordInstall(ctx, PROVISION_OPERATION, started, outcome.result.exitCode);
	const database = outcome.result.outputs[outcome.databasePath];
	return { tree: manifest.digest, ...(database ? { database } : {}) };
}

async function dftbBundle(ctx: Ctx): Promise<Record<string, Digest>> {
	const request = ctx.plan.request as ExportRequest;
	const input = exportInput(request);
	const { host } = ctx;
	const exporter = host.exporter;
	if (!exporter) {
		throw new BuildsmithError('ExecutionRequired', 'the host has no database exporter', {
			stage: 'transform',
			remedy: 'give the host an exporter, such as the PHP or Node database exporter',
			detail: { capability: 'db-exporter' }
		});
	}
	const manifest = await host.trees.get(request.tree);
	if (!manifest) {
		throw new BuildsmithError(
			'Unsatisfiable',
			`the tree ${request.tree} is not in the tree store`,
			{ stage: 'transform', remedy: 'put the tree into the store before exporting it' }
		);
	}
	const outputs = Object.fromEntries(
		manifest.entries.flatMap((e) => (e.digest ? [[e.path, e.digest] as const] : []))
	);
	const bundle = await exportBundle({
		tree: { digest: request.tree },
		outputs,
		...(input.databasePath ? { databasePath: input.databasePath } : {}),
		filesRoot: input.filesRoot,
		host,
		exporter,
		header: {
			entryId: input.entryId,
			commit: input.commit,
			phpVersion: input.phpVersion,
			buildSeconds: input.buildSeconds,
			advisories: null,
			patchesFailed: input.patchesFailed ?? []
		}
	});
	return { bundle: await host.blobs.putVerified(undefined, bundle.stream()) };
}

export const drupal: CmsProvision = {
	plan,
	tasks: {
		'project-inputs': projectInputs,
		'composer-prepare': composerProvision,
		'drupal-install': drupalInstall,
		'dftb1-bundle': dftbBundle
	}
};
