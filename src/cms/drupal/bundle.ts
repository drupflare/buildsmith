import { BuildsmithError } from '../../core/errors';
import { createHasher, hashBytes, toHex } from '../../core/hash';

/** The first six bytes of a DFTB1 bundle. */
export const BUNDLE_MAGIC = 'DFTB1\n';
export const BUNDLE_VERSION = 1;
/** Largest bundle a reader takes in one piece. Larger writes fail with `BudgetExhausted`. */
export const MAX_BUNDLE_BYTES = 48 * 1024 * 1024;

const PREFIX_BYTES = BUNDLE_MAGIC.length + 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The manifest at the front of a bundle. Its key order is part of the format. */
export interface BundleHeader {
	version: typeof BUNDLE_VERSION;
	entryId: string;
	/** Forty lowercase hex digits: the pinned source commit. */
	commit: string;
	phpVersion: string;
	buildSeconds: number;
	rows: number;
	/** Null when the advisory check could not be read, which is not the same as no advisories. */
	advisories: { id: string; package: string }[] | null;
	patchesFailed: { package: string; patch: string }[];
	packages: number;
}

/** One named section with its bytes in memory. */
export interface BundleSection {
	name: string;
	bytes: Uint8Array;
}

/** The result of {@link decodeBundle}. Section bytes are views into the input. */
export interface DecodedBundle {
	header: BundleHeader;
	sections: BundleSection[];
}

/**
 * A section for {@link bundleStream}. The size and digest must be known before the first byte is
 * written, because the header lists them; `body` is read once.
 */
export interface StreamSection {
	name: string;
	bytes: number;
	/** Lowercase hex SHA-256 of the body. */
	sha256: string;
	body: AsyncIterable<Uint8Array>;
}

interface SectionMeta {
	name: string;
	bytes: number;
	sha256: string;
}

const sha256Hex = (bytes: Uint8Array) => toHex(hashBytes('sha256', bytes));

function headerBytes(header: BundleHeader, sections: SectionMeta[]): Uint8Array {
	const total = sections.reduce((sum, section) => sum + section.bytes, 0);
	if (total + PREFIX_BYTES > MAX_BUNDLE_BYTES) {
		throw new BuildsmithError(
			'BudgetExhausted',
			`the bundle would be ${total} bytes, over the ${MAX_BUNDLE_BYTES} byte cap`,
			{ stage: 'publish', remedy: 'split the files or drop the largest section' }
		);
	}
	const head = {
		version: header.version,
		entryId: header.entryId,
		commit: header.commit,
		phpVersion: header.phpVersion,
		buildSeconds: header.buildSeconds,
		rows: header.rows,
		advisories: header.advisories,
		patchesFailed: header.patchesFailed,
		packages: header.packages,
		sections
	};
	const json = encoder.encode(JSON.stringify(head));
	const prefix = new Uint8Array(PREFIX_BYTES);
	prefix.set(encoder.encode(BUNDLE_MAGIC), 0);
	new DataView(prefix.buffer).setUint32(BUNDLE_MAGIC.length, json.byteLength);
	const out = new Uint8Array(PREFIX_BYTES + json.byteLength);
	out.set(prefix, 0);
	out.set(json, PREFIX_BYTES);
	return out;
}

/**
 * Writes a bundle: the magic, the manifest length, the manifest, then the sections in order. Each
 * section's size and SHA-256 go into the manifest. Throws `BudgetExhausted` when the result would
 * pass {@link MAX_BUNDLE_BYTES}.
 */
export function encodeBundle(header: BundleHeader, sections: BundleSection[]): Uint8Array {
	const meta = sections.map((section) => ({
		name: section.name,
		bytes: section.bytes.byteLength,
		sha256: sha256Hex(section.bytes)
	}));
	const head = headerBytes(header, meta);
	const out = new Uint8Array(head.byteLength + meta.reduce((sum, s) => sum + s.bytes, 0));
	out.set(head, 0);
	let at = head.byteLength;
	for (const section of sections) {
		out.set(section.bytes, at);
		at += section.bytes.byteLength;
	}
	return out;
}

function malformed(message: string): BuildsmithError {
	return new BuildsmithError('IntegrityMismatch', message, {
		stage: 'inspect',
		remedy: 'rebuild the bundle; it does not match the format'
	});
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
	typeof value === 'number' && Number.isInteger(value) && value >= 0;

function parseHeader(value: unknown): { header: BundleHeader; sections: SectionMeta[] } {
	if (!isObject(value)) throw malformed('the bundle manifest is not an object');
	if (value.version !== BUNDLE_VERSION) {
		if (typeof value.version === 'number') {
			throw new BuildsmithError(
				'UnsupportedFeature',
				`bundle version ${value.version} is not read by this build`,
				{ stage: 'inspect', remedy: 'read the bundle with a build that knows its version' }
			);
		}
		throw malformed('the bundle manifest has no version');
	}
	const { entryId, commit, phpVersion, buildSeconds, rows, advisories, patchesFailed } = value;
	const { packages, sections } = value;
	const advisoriesOk =
		advisories === null ||
		(Array.isArray(advisories) &&
			advisories.every(
				(a) => isObject(a) && typeof a.id === 'string' && typeof a.package === 'string'
			));
	const patchesOk =
		Array.isArray(patchesFailed) &&
		patchesFailed.every(
			(p) => isObject(p) && typeof p.package === 'string' && typeof p.patch === 'string'
		);
	const sectionsOk =
		Array.isArray(sections) &&
		sections.every(
			(s) =>
				isObject(s) &&
				typeof s.name === 'string' &&
				s.name !== '' &&
				isCount(s.bytes) &&
				typeof s.sha256 === 'string' &&
				/^[0-9a-f]{64}$/.test(s.sha256)
		);
	if (
		typeof entryId !== 'string' ||
		entryId === '' ||
		typeof commit !== 'string' ||
		!/^[0-9a-f]{40}$/.test(commit) ||
		typeof phpVersion !== 'string' ||
		typeof buildSeconds !== 'number' ||
		!Number.isFinite(buildSeconds) ||
		buildSeconds < 0 ||
		!isCount(rows) ||
		!advisoriesOk ||
		!patchesOk ||
		!isCount(packages) ||
		!sectionsOk
	) {
		throw malformed('the bundle manifest has a field that is not valid');
	}
	const header: BundleHeader = {
		version: BUNDLE_VERSION,
		entryId,
		commit,
		phpVersion,
		buildSeconds,
		rows,
		advisories: advisories as BundleHeader['advisories'],
		patchesFailed: patchesFailed as BundleHeader['patchesFailed'],
		packages
	};
	return { header, sections: sections as SectionMeta[] };
}

/**
 * Reads a bundle back into its header and sections. Each section is cut by its stated size and
 * checked against its SHA-256, so a cut or swapped section is never returned. Throws
 * `BudgetExhausted` over {@link MAX_BUNDLE_BYTES}, `UnsupportedFeature` for a version this build does
 * not read, and `IntegrityMismatch` for a bad magic, a short or long body, a malformed manifest or a
 * section whose digest differs.
 */
export function decodeBundle(bytes: Uint8Array): DecodedBundle {
	if (bytes.byteLength > MAX_BUNDLE_BYTES) {
		throw new BuildsmithError(
			'BudgetExhausted',
			'the bundle is larger than a reader takes in one piece',
			{ stage: 'inspect', remedy: 'split the bundle or raise the cap in the reader' }
		);
	}
	if (
		bytes.byteLength < PREFIX_BYTES ||
		decoder.decode(bytes.subarray(0, BUNDLE_MAGIC.length)) !== BUNDLE_MAGIC
	) {
		throw malformed('the bundle does not start with the DFTB1 magic');
	}
	const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
		BUNDLE_MAGIC.length
	);
	if (PREFIX_BYTES + length > bytes.byteLength)
		throw malformed('the bundle manifest is cut short');
	let parsed: unknown;
	try {
		parsed = JSON.parse(decoder.decode(bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + length)));
	} catch {
		throw malformed('the bundle manifest is not JSON');
	}
	const { header, sections: metas } = parseHeader(parsed);
	const names = new Set<string>();
	const sections: BundleSection[] = [];
	let at = PREFIX_BYTES + length;
	for (const meta of metas) {
		if (names.has(meta.name)) throw malformed(`the bundle lists section ${meta.name} twice`);
		names.add(meta.name);
		if (at + meta.bytes > bytes.byteLength) {
			throw malformed(`the section ${meta.name} is cut short`);
		}
		const part = bytes.subarray(at, at + meta.bytes);
		if (sha256Hex(part) !== meta.sha256) {
			throw malformed(`the section ${meta.name} does not match its digest`);
		}
		sections.push({ name: meta.name, bytes: part });
		at += meta.bytes;
	}
	if (at !== bytes.byteLength) throw malformed('the bundle has bytes after its last section');
	return { header, sections };
}

/**
 * Streams a bundle without holding the sections in memory. The header is written first, so every
 * section's size and digest must be known up front. A body that yields other than its stated size
 * or digest errors the stream with `IntegrityMismatch` at the end of that section. Throws
 * `BudgetExhausted` when the declared sizes pass {@link MAX_BUNDLE_BYTES}.
 */
export function bundleStream(
	header: BundleHeader,
	sections: readonly StreamSection[]
): ReadableStream<Uint8Array> {
	const head = headerBytes(
		header,
		sections.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }))
	);
	let sentHead = false;
	let index = -1;
	let body: AsyncIterator<Uint8Array> | undefined;
	let seen = 0;
	let hasher = createHasher('sha256');
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (!sentHead) {
				sentHead = true;
				controller.enqueue(head);
				return;
			}
			for (;;) {
				if (body === undefined) {
					index++;
					const next = sections[index];
					if (next === undefined) {
						controller.close();
						return;
					}
					body = next.body[Symbol.asyncIterator]();
					seen = 0;
					hasher = createHasher('sha256');
				}
				const section = sections[index] as StreamSection;
				const chunk = await body.next();
				if (chunk.done) {
					body = undefined;
					if (seen !== section.bytes) {
						controller.error(
							malformed(`the section ${section.name} is shorter than declared`)
						);
						return;
					}
					if (toHex(hasher.digest()) !== section.sha256) {
						controller.error(
							malformed(`the section ${section.name} does not match its digest`)
						);
						return;
					}
					continue;
				}
				seen += chunk.value.byteLength;
				if (seen > section.bytes) {
					controller.error(
						malformed(`the section ${section.name} is longer than declared`)
					);
					return;
				}
				hasher.update(chunk.value);
				controller.enqueue(chunk.value);
				return;
			}
		}
	});
}
