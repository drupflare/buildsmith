import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	appStaticFiles,
	appStaticIgnoreBlock,
	appStaticRoots,
	refuseReservedRoots,
	withAppStaticBlock,
	type AppStaticRoots
} from '../../apps/static';
import type { BakeInput, BakedFile } from '../../bake/types';
import type { OwnedPath } from './runtime-dir';

export interface AppStaticOutput {
	/** the public files at `assets/`, where the deploy serves them from */
	files: BakedFile[];
	/** the root names the files own, for `writeRuntime` to replace as a whole */
	owned: OwnedPath[];
	roots: AppStaticRoots;
}

/**
 * The public tree of an application, placed at the root of `assets/` for the worker's static assets.
 * Refuses a root name the deploy already uses. Writes nothing; {@link writeAppStaticBlock} records the
 * roots once the files are on disk.
 *
 * @throws {BuildsmithError} Conflict when a public name collides with a served or written one
 */
export async function bakeAppStatic(input: BakeInput): Promise<AppStaticOutput> {
	const statics = await appStaticFiles(input);
	refuseReservedRoots(statics);
	const roots = appStaticRoots(statics);
	return {
		files: statics.map((file) => ({ ...file, path: `assets/${file.path}` })),
		owned: [
			...roots.dirs.map((dir) => ({ path: `assets/${dir}`, dir: true })),
			...roots.files.map((file) => ({ path: `assets/${file}` }))
		],
		roots
	};
}

/**
 * Rewrites the managed block of the checkout's `assets/.assetsignore` to serve these roots. Run after
 * the files are written, so a failed write never leaves the ignore file naming files that are absent.
 */
export function writeAppStaticBlock(worker: string, roots: AppStaticRoots): void {
	const path = join(worker, 'assets/.assetsignore');
	const next = withAppStaticBlock(readFileSync(path, 'utf8'), appStaticIgnoreBlock(roots));
	writeFileSync(path, next);
}
