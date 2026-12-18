import { BuildsmithError } from '../core/errors';
import { delim, encodePacket, flush, gitProtocolError, joinPackets, pktReader } from './pktline';

/**
 * Finds the highest stable `vMAJOR.MINOR.PATCH` tag in Git's `ls-remote --tags --refs` output.
 * Prereleases and tags with other names are excluded. Returns `null` when no stable tag is found.
 *
 * @param listing - Text returned by `git ls-remote --tags --refs`.
 * @returns The highest stable tag, or `null`.
 * @since 1.0.0
 */
export function latestRelease(listing: string): string | null {
	let latest: { tag: string; parts: bigint[] } | undefined;
	for (const match of listing.matchAll(/(?:^|\s)refs\/tags\/(v(\d+)\.(\d+)\.(\d+))\s*$/gm)) {
		const parts = [BigInt(match[2]!), BigInt(match[3]!), BigInt(match[4]!)];
		if (!latest) {
			latest = { tag: match[1]!, parts };
			continue;
		}
		for (let i = 0; i < 3; i++) {
			if (parts[i]! > latest.parts[i]!) {
				latest = { tag: match[1]!, parts };
				break;
			}
			if (parts[i]! < latest.parts[i]!) break;
		}
	}
	return latest?.tag ?? null;
}

/** Refs and `HEAD` as a server lists them. */
export interface RefListing {
	/** Ref name to object ID, including `HEAD` when the server lists it. */
	refs: Map<string, string>;
	/** Tag name to the object ID its annotated tag peels to. Keys carry no `^{}` suffix. */
	peeled: Map<string, string>;
	/** What `HEAD` points at, when the server names the target. */
	head?: { target: string; oid: string };
}

/** A protocol v0 or v1 ref advertisement. */
export interface RefAdvertisement extends RefListing {
	capabilities: string[];
	objectFormat: 'sha1';
}

/** A protocol v2 capability advertisement. */
export interface CapabilityAdvertisement {
	capabilities: string[];
	objectFormat: 'sha1';
}

/** Options for {@link buildLsRefsRequest}. */
export interface LsRefsOptions {
	/** Lists only refs whose names start with one of these prefixes. */
	refPrefixes?: readonly string[];
	/** Asks for the object each annotated tag peels to. */
	peel?: boolean;
	/** Asks for the target of symbolic refs such as `HEAD`. */
	symrefs?: boolean;
}

const OID = /^[0-9a-f]{40}$/;
const decoder = new TextDecoder();

/**
 * Parses a protocol v0 or v1 ref advertisement, including the `# service=` banner that smart HTTP
 * adds. Streams the response, so only the refs themselves are held in memory. Throws
 * UnsupportedFeature for a non-sha1 object format or an unexpected protocol version, and a
 * NetworkFailure for a malformed line or an `ERR` packet.
 */
export async function parseRefAdvertisement(
	stream: ReadableStream<Uint8Array>
): Promise<RefAdvertisement> {
	const refs = new Map<string, string>();
	const peeled = new Map<string, string>();
	let capabilities: string[] | undefined;
	let afterBanner = false;

	for await (const event of pktReader(stream)) {
		if (event.kind === 'flush') {
			if (afterBanner) {
				afterBanner = false;
				continue;
			}
			break;
		}
		if (event.kind !== 'data')
			throw gitProtocolError(`unexpected ${event.kind} packet in refs`);

		const line = decoder.decode(event.data).replace(/\n$/, '');
		if (line.startsWith('# service=')) {
			afterBanner = true;
			continue;
		}
		if (line === 'version 1') continue;
		if (line.startsWith('version '))
			throw new BuildsmithError(
				'UnsupportedFeature',
				`Expected protocol v0 or v1, got "${line}"`,
				{
					stage: 'fetch',
					remedy: 'request protocol version 0 or 2'
				}
			);
		if (line.startsWith('ERR ')) throw gitProtocolError(line.slice(4));

		const [ref = '', capList] = line.split('\0');
		if (capList !== undefined && capabilities === undefined) {
			capabilities = capList.split(' ').filter((cap) => cap !== '');
			checkObjectFormat(capabilities);
		}
		if (capabilities === undefined)
			throw gitProtocolError('Ref advertisement has no capability list');

		const oid = ref.slice(0, 40);
		const name = ref.slice(41);
		if (ref[40] !== ' ' || !OID.test(oid) || name === '')
			throw gitProtocolError('Malformed line in ref advertisement');
		if (name === 'capabilities^{}') continue;
		if (name.endsWith('^{}')) peeled.set(name.slice(0, -3), oid);
		else refs.set(name, oid);
	}

	if (capabilities === undefined) throw gitProtocolError('Ref advertisement is empty');
	const listing = withHead(
		refs,
		peeled,
		capabilities.find((cap) => cap.startsWith('symref=HEAD:'))
	);
	return { ...listing, capabilities, objectFormat: 'sha1' };
}

/**
 * Parses a protocol v2 capability advertisement. Throws UnsupportedFeature when the server does not
 * answer with `version 2`, which is what an older server does when it ignores `Git-Protocol`.
 */
export async function parseCapabilityAdvertisement(
	stream: ReadableStream<Uint8Array>
): Promise<CapabilityAdvertisement> {
	const capabilities: string[] = [];
	let versioned = false;
	// smart HTTP servers put `# service=git-upload-pack` and a flush before the advertisement
	let service = false;

	for await (const event of pktReader(stream)) {
		if (event.kind === 'flush') {
			if (service && !versioned) {
				service = false;
				continue;
			}
			break;
		}
		if (event.kind !== 'data')
			throw gitProtocolError(`unexpected ${event.kind} packet in capability advertisement`);
		const line = decoder.decode(event.data).replace(/\n$/, '');
		if (!versioned && !service && line.startsWith('# service=')) {
			service = true;
			continue;
		}
		if (!versioned) {
			if (line !== 'version 2')
				throw new BuildsmithError(
					'UnsupportedFeature',
					'The remote did not answer with protocol v2',
					{
						stage: 'fetch',
						remedy: 'use protocol version 0 for this remote'
					}
				);
			versioned = true;
			continue;
		}
		if (line.startsWith('ERR ')) throw gitProtocolError(line.slice(4));
		capabilities.push(line);
	}

	if (!versioned) throw gitProtocolError('Capability advertisement is empty');
	return { capabilities, objectFormat: checkObjectFormat(capabilities) };
}

/** Builds a protocol v2 `ls-refs` request body. Throws a TypeError for a prefix with a newline or NUL byte. */
export function buildLsRefsRequest(options: LsRefsOptions = {}): Uint8Array {
	const parts: Uint8Array[] = [
		encodePacket('command=ls-refs\n'),
		encodePacket('object-format=sha1\n'),
		delim
	];
	if (options.peel) parts.push(encodePacket('peel\n'));
	if (options.symrefs) parts.push(encodePacket('symrefs\n'));
	for (const prefix of options.refPrefixes ?? []) {
		if (/[\0\n]/.test(prefix)) throw new TypeError('Ref prefix contains a newline or NUL byte');
		parts.push(encodePacket(`ref-prefix ${prefix}\n`));
	}
	parts.push(flush);
	return joinPackets(parts);
}

/** Parses a protocol v2 `ls-refs` response. Peeled objects are keyed by the tag name. */
export async function parseLsRefs(stream: ReadableStream<Uint8Array>): Promise<RefListing> {
	const refs = new Map<string, string>();
	const peeled = new Map<string, string>();
	let target: string | undefined;

	for await (const event of pktReader(stream)) {
		if (event.kind === 'flush') break;
		if (event.kind !== 'data')
			throw gitProtocolError(`unexpected ${event.kind} packet in ls-refs`);
		const [oid = '', name = '', ...attributes] = decoder
			.decode(event.data)
			.replace(/\n$/, '')
			.split(' ');
		if (!OID.test(oid) || name === '') throw gitProtocolError('Malformed ls-refs line');
		refs.set(name, oid);
		for (const attribute of attributes) {
			if (attribute.startsWith('symref-target:')) {
				if (name === 'HEAD') target = attribute.slice('symref-target:'.length);
			} else if (attribute.startsWith('peeled:')) {
				const peel = attribute.slice('peeled:'.length);
				if (!OID.test(peel)) throw gitProtocolError('Malformed ls-refs line');
				peeled.set(name, peel);
			}
		}
	}

	return withHead(refs, peeled, target === undefined ? undefined : `symref=HEAD:${target}`);
}

/** Throws UnsupportedFeature for anything but sha1 and returns the format. */
function checkObjectFormat(capabilities: readonly string[]): 'sha1' {
	const prefix = 'object-format=';
	const format =
		capabilities.find((cap) => cap.startsWith(prefix))?.slice(prefix.length) ?? 'sha1';
	if (format !== 'sha1')
		throw new BuildsmithError(
			'UnsupportedFeature',
			`Git object format ${format} is not supported`,
			{
				stage: 'fetch',
				remedy: 'use a repository with sha1 object IDs'
			}
		);
	return 'sha1';
}

/** Adds `head` when `HEAD` has an object ID and its target is known. `symref` is `symref=HEAD:<target>` or a bare target. */
function withHead(
	refs: Map<string, string>,
	peeled: Map<string, string>,
	symref: string | undefined
): RefListing {
	const oid = refs.get('HEAD');
	const target = symref?.replace(/^symref=HEAD:/, '');
	if (oid === undefined || target === undefined) return { refs, peeled };
	return { refs, peeled, head: { target, oid } };
}
