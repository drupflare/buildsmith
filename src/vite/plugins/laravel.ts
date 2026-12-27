import type { KnownPlugin, ViteProject } from '../types';
import { globToRegExp, joinTree, treeFiles } from './tree';

type Laravel = Extract<KnownPlugin, { name: 'laravel' }>;

/** Where laravel-vite-plugin writes: `publicDirectory/buildDirectory`, relative to the Vite root. */
export function laravelOutDir(plugin: Laravel): string {
	return joinTree(plugin.publicDirectory, plugin.buildDirectory);
}

/** The base laravel-vite-plugin sets for a build: `ASSET_URL`, then the build directory. */
export function laravelBase(plugin: Laravel, assetUrl: string): string {
	return `${assetUrl}${assetUrl.endsWith('/') ? '' : '/'}${plugin.buildDirectory}/`;
}

/**
 * Tree paths of the static files laravel-vite-plugin copies into the manifest. Globs are relative
 * to the Vite root, which is `dir` inside the tree.
 */
export function laravelAssetFiles(project: ViteProject, dir: string, globs: string[]): string[] {
	const matchers = globs.map((glob) => globToRegExp(joinTree(dir, glob)));
	return treeFiles(project)
		.filter((path) => !path.split('/').some((segment) => segment.startsWith('.')))
		.filter((path) => matchers.some((re) => re.test(path)))
		.sort();
}
