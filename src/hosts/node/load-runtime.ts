import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	checkPackPin,
	fetchPayload,
	isSafePayloadPath,
	payloadOwnership,
	type OpenedPayload,
	type PayloadFetchOptions,
	type PayloadManifest,
	type PayloadTarget
} from '../../bake/payload';
import { BuildsmithError } from '../../core/errors';
import { writeRuntime, type OwnedPath, type RuntimeWriteReport } from './runtime-dir';

export interface PackPin {
	digest: string;
	length: number;
}

export interface WritePayloadOptions {
	/** the pack the checkout's source expects; defaults to what `pinnedPack(root)` reads; false skips */
	pin?: PackPin | false;
	/** paths or directories the payload leaves as they are, see `writeRuntime` */
	keep?: readonly string[];
}

export type LoadRuntimeOptions = PayloadFetchOptions & WritePayloadOptions;

/** the Drupal pack digest and length a checkout's source pins, or undefined when it pins none */
export function pinnedPack(root: string): PackPin | undefined {
	const path = join(root, 'src', 'ops', 'generated', 'core-pack.ts');
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, 'utf8');
	const digest = /CORE_PACK_DIGEST = '([0-9a-f]{64})'/.exec(text)?.[1];
	const length = Number(/CORE_PACK_LENGTH = (\d+)/.exec(text)?.[1]);
	if (!digest || !Number.isSafeInteger(length)) return undefined;
	return { digest, length };
}

/**
 * Writes an opened payload into a checkout. A directory the payload carries is replaced whole; one
 * it does not carry is left alone. Refuses before anything is written when the pack is not the one
 * the checkout's source pins.
 *
 * @throws {BuildsmithError} IntegrityMismatch when the pack is not the pinned one, and Conflict as
 *   `writeRuntime` does. Nothing is written then.
 */
export function writePayload(
	root: string,
	opened: OpenedPayload,
	options: WritePayloadOptions = {}
): RuntimeWriteReport & { manifest: PayloadManifest } {
	const { manifest, files } = opened;
	// a caller can build `opened` itself, so the reader's path rule is checked again here
	const outside = files.find((file) => !isSafePayloadPath(file.path));
	if (outside) {
		throw new BuildsmithError('Conflict', `${outside.path} is outside its roots`, {
			stage: 'layout',
			remedy: 'open the payload with openPayload or fetchPayload'
		});
	}
	const mismatch = checkPackPin(
		files,
		options.pin === false ? undefined : (options.pin ?? pinnedPack(root))
	);
	if (mismatch) {
		throw new BuildsmithError('IntegrityMismatch', mismatch, {
			stage: 'verify',
			remedy: "load the payload built from the checkout's source"
		});
	}
	const covers = (entry: OwnedPath, path: string) =>
		path === entry.path || (entry.dir === true && path.startsWith(`${entry.path}/`));
	const planned = payloadOwnership(manifest.interpreter).filter((entry) =>
		files.some((file) => covers(entry, file.path))
	);
	// a release may carry a file newer than this list; it is owned as that one file
	const newer = files
		.filter((file) => !planned.some((entry) => covers(entry, file.path)))
		.map((file) => ({ path: file.path }));
	return {
		manifest,
		...writeRuntime(root, files, { owned: [...planned, ...newer], keep: options.keep })
	};
}

/**
 * Loads a released runtime into a worker checkout: finds the payload for a tag or a development
 * line, verifies it and writes it with `writePayload`.
 *
 * @throws {BuildsmithError} as `fetchPayload` and `writePayload` do.
 */
export async function loadRuntime(
	root: string,
	target: PayloadTarget,
	options: LoadRuntimeOptions = {}
): Promise<RuntimeWriteReport & { manifest: PayloadManifest }> {
	const { manifest, files } = await fetchPayload(target, options);
	return writePayload(root, { manifest, files }, options);
}
