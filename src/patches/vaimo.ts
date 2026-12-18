import type { PatchSet, PatchSpec } from '../composer/patches';
import { BuildsmithError } from '../core/errors';

/** A sha1 checksum from a vaimo declaration. It is not a sha256, so it never sets `PatchSpec.sha256`. */
export interface VaimoSha1 {
	package: string;
	description: string;
	url: string;
	sha1: string;
}

export interface VaimoInput {
	/** The root composer.json, parsed. */
	composerJson: Record<string, unknown>;
	/** Installed packages whose `extra` may declare patches for other packages. */
	dependencies?: readonly { name: string; extra?: Record<string, unknown> }[];
}

export interface VaimoResult {
	set: PatchSet;
	sha1: VaimoSha1[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === 'object' && value !== null && !Array.isArray(value);
const SHA1 = /^[0-9a-f]{40}$/;
const KNOWN_LABEL_KEYS = ['source', 'sha1'];

function refuse(message: string): BuildsmithError {
	return new BuildsmithError('UnsupportedFeature', message, {
		stage: 'resolve',
		remedy: 'rewrite the declaration in a shape the vaimo README documents'
	});
}

/**
 * Reads vaimo/composer-patches `extra.patches` from the root and from dependencies. A label maps to
 * a URL string, or to `{ source, sha1 }`. The sha1 goes to `sha1`, not to a sha256 field. Refuses
 * `patches-file`, depth keys, per-version conditions and list-form patches by name, because the
 * README this was written from does not document them.
 */
export function vaimoPatchSet(input: VaimoInput): VaimoResult {
	const set: PatchSet = new Map();
	const sha1: VaimoSha1[] = [];
	const sources: { source: PatchSpec['source']; extra: Json }[] = [];
	if (isObject(input.composerJson.extra)) {
		sources.push({ source: 'vaimo', extra: input.composerJson.extra });
	}
	for (const dep of input.dependencies ?? []) {
		if (isObject(dep.extra))
			sources.push({ source: `dependency:${dep.name}`, extra: dep.extra });
	}

	for (const { source, extra } of sources) {
		if ('patches-file' in extra) throw refuse('patches-file is not supported by this reader');
		if ('patchLevel' in extra || 'default-patch-depth' in extra || 'package-depths' in extra) {
			throw refuse('patch depth keys are not supported by this reader');
		}
		const patches = extra.patches;
		if (patches === undefined || patches === null) continue;
		if (!isObject(patches)) throw refuse(`${source} patches must map a package to its labels`);
		for (const [pkg, labels] of Object.entries(patches)) {
			if (!isObject(labels)) throw refuse(`patches for ${pkg} must map labels to patches`);
			const list = set.get(pkg) ?? [];
			for (const [label, value] of Object.entries(labels)) {
				if (typeof value === 'string') {
					list.push({ description: label, url: value, depth: 1, source });
					continue;
				}
				if (!isObject(value))
					throw refuse(`patch ${label} of ${pkg} must be a URL or an object`);
				for (const key of Object.keys(value)) {
					if (!KNOWN_LABEL_KEYS.includes(key)) {
						throw refuse(`patch ${label} of ${pkg} has ${key}, which is not supported`);
					}
				}
				if (typeof value.source !== 'string' || value.source === '') {
					throw refuse(`patch ${label} of ${pkg} has no source URL`);
				}
				list.push({ description: label, url: value.source, depth: 1, source });
				if (value.sha1 !== undefined) {
					if (typeof value.sha1 !== 'string' || !SHA1.test(value.sha1)) {
						throw refuse(
							`the sha1 of patch ${label} of ${pkg} is not 40 lowercase hex digits`
						);
					}
					sha1.push({
						package: pkg,
						description: label,
						url: value.source,
						sha1: value.sha1
					});
				}
			}
			if (list.length > 0) set.set(pkg, list);
		}
	}
	return { set, sha1 };
}
