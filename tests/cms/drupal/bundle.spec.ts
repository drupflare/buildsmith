import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	BUNDLE_MAGIC,
	bundleStream,
	decodeBundle,
	encodeBundle,
	MAX_BUNDLE_BYTES,
	type BundleHeader,
	type BundleSection
} from '../../../src/cms/drupal/bundle';

const FIXTURES = JSON.parse(
	readFileSync(
		join(dirname(fileURLToPath(import.meta.url)), 'fixtures/dashboard-bundles.json'),
		'utf8'
	)
) as { full: string; empty: string };

const enc = (text: string) => new TextEncoder().encode(text);
const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// the same inputs the Dashboard's own encoder was run on to make the fixtures
const FULL_HEADER: BundleHeader = {
	version: 1,
	entryId: 'thunder',
	commit: '50686db3e03c3749588dc9aa7a65cf8cea8b0879',
	phpVersion: '8.3.14',
	buildSeconds: 42.5,
	rows: 2,
	advisories: [{ id: 'SA-CONTRIB-2026-001', package: 'drupal/foo' }],
	patchesFailed: [{ package: 'drupal/core', patch: 'https://example.test/p.patch' }],
	packages: 3
};
const FULL_SECTIONS: BundleSection[] = [
	{
		name: 'database.sql',
		bytes: enc('CREATE TABLE x (a);\nINSERT INTO x VALUES (1);\nINSERT INTO x VALUES (2);\n')
	},
	{ name: 'composer.lock', bytes: enc('{"packages":[{"name":"a/b"}]}') },
	{ name: 'composer.json', bytes: enc('{"name":"x/y"}') },
	{ name: 'files.tar', bytes: Uint8Array.from({ length: 256 }, (_, i) => i) }
];
const EMPTY_HEADER: BundleHeader = {
	version: 1,
	entryId: 'govcms',
	commit: 'b68803ff8d0f71d62a58a747b3dfac3a992f3991',
	phpVersion: '8.3.14',
	buildSeconds: 0,
	rows: 0,
	advisories: null,
	patchesFailed: [],
	packages: 0
};
const EMPTY_SECTIONS: BundleSection[] = [
	{ name: 'database.sql', bytes: new Uint8Array(0) },
	{ name: 'composer.lock', bytes: enc('{}') },
	{ name: 'composer.json', bytes: enc('{}') },
	{ name: 'files.tar', bytes: new Uint8Array(0) }
];

// frames a hand-written manifest, for the refusals
function frame(json: string, body: Uint8Array = new Uint8Array(0)): Uint8Array {
	const text = enc(json);
	const out = new Uint8Array(BUNDLE_MAGIC.length + 4 + text.byteLength + body.byteLength);
	out.set(enc(BUNDLE_MAGIC), 0);
	new DataView(out.buffer).setUint32(BUNDLE_MAGIC.length, text.byteLength);
	out.set(text, BUNDLE_MAGIC.length + 4);
	out.set(body, BUNDLE_MAGIC.length + 4 + text.byteLength);
	return out;
}

const manifestOf = (overrides: Record<string, unknown>, sections: unknown[] = []) =>
	JSON.stringify({ ...EMPTY_HEADER, ...overrides, sections });

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const chunk of stream) parts.push(chunk);
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

describe('encodeBundle', () => {
	it('writes the same bytes as the Dashboard encoder for a full bundle', () => {
		expect(encodeBundle(FULL_HEADER, FULL_SECTIONS)).toEqual(fromBase64(FIXTURES.full));
	});

	it('writes the same bytes as the Dashboard encoder for empty sections and no advisory list', () => {
		expect(encodeBundle(EMPTY_HEADER, EMPTY_SECTIONS)).toEqual(fromBase64(FIXTURES.empty));
	});

	it('refuses a bundle that would pass the cap, with BudgetExhausted', () => {
		const huge = [{ name: 'files.tar', bytes: new Uint8Array(MAX_BUNDLE_BYTES) }];
		expect(() => encodeBundle(FULL_HEADER, huge)).toThrow(
			expect.objectContaining({ code: 'BudgetExhausted' })
		);
	});
});

describe('decodeBundle', () => {
	it('reads the Dashboard bundles back to the same header and section bytes', () => {
		const full = decodeBundle(fromBase64(FIXTURES.full));
		expect(full.header).toEqual(FULL_HEADER);
		expect(full.sections.map((s) => s.name)).toEqual(FULL_SECTIONS.map((s) => s.name));
		for (const [i, section] of full.sections.entries()) {
			expect(section.bytes).toEqual(FULL_SECTIONS[i]!.bytes);
		}
		expect(decodeBundle(fromBase64(FIXTURES.empty)).header).toEqual(EMPTY_HEADER);
	});

	it('round-trips a bundle it wrote', () => {
		const back = decodeBundle(encodeBundle(FULL_HEADER, FULL_SECTIONS));
		expect(back.header).toEqual(FULL_HEADER);
		expect(back.sections.at(-1)?.bytes.byteLength).toBe(256);
	});

	it('refuses bytes that do not start with the magic, with IntegrityMismatch', () => {
		const bytes = fromBase64(FIXTURES.full);
		bytes[0] = 0x58;
		expect(() => decodeBundle(bytes)).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses a manifest longer than the bytes, with IntegrityMismatch', () => {
		const bytes = fromBase64(FIXTURES.full).subarray(0, 40);
		expect(() => decodeBundle(bytes)).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses a section cut short, and a section whose bytes changed', () => {
		const bytes = fromBase64(FIXTURES.full);
		expect(() => decodeBundle(bytes.subarray(0, bytes.byteLength - 1))).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
		const changed = fromBase64(FIXTURES.full);
		changed[changed.byteLength - 1]! ^= 0xff;
		expect(() => decodeBundle(changed)).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses bytes after the last section, with IntegrityMismatch', () => {
		const bytes = fromBase64(FIXTURES.empty);
		const padded = new Uint8Array(bytes.byteLength + 1);
		padded.set(bytes);
		expect(() => decodeBundle(padded)).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses a version this build does not read, with UnsupportedFeature', () => {
		expect(() => decodeBundle(frame(manifestOf({ version: 2 })))).toThrow(
			expect.objectContaining({ code: 'UnsupportedFeature' })
		);
	});

	it('refuses a commit that is not forty lowercase hex digits, with IntegrityMismatch', () => {
		expect(() => decodeBundle(frame(manifestOf({ commit: 'ABC' })))).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses a manifest that is not JSON, with IntegrityMismatch', () => {
		expect(() => decodeBundle(frame('{nope'))).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses two sections with one name, with IntegrityMismatch', () => {
		const section = { name: 'a', bytes: 0, sha256: sha256Of(new Uint8Array(0)) };
		expect(() => decodeBundle(frame(manifestOf({}, [section, section])))).toThrow(
			expect.objectContaining({ code: 'IntegrityMismatch' })
		);
	});

	it('refuses a file over the cap with BudgetExhausted', () => {
		expect(() => decodeBundle(new Uint8Array(MAX_BUNDLE_BYTES + 1))).toThrow(
			expect.objectContaining({ code: 'BudgetExhausted' })
		);
	});
});

describe('bundleStream', () => {
	const bodyOf = (...parts: Uint8Array[]) =>
		(async function* () {
			for (const part of parts) yield part;
		})();

	it('streams the same bytes encodeBundle writes', async () => {
		const sections = FULL_SECTIONS.map((section) => ({
			name: section.name,
			bytes: section.bytes.byteLength,
			sha256: sha256Of(section.bytes),
			body: bodyOf(section.bytes.subarray(0, 10), section.bytes.subarray(10))
		}));
		expect(await collect(bundleStream(FULL_HEADER, sections))).toEqual(
			encodeBundle(FULL_HEADER, FULL_SECTIONS)
		);
	});

	it('errors the stream when a body is longer than its declared size', async () => {
		const bytes = enc('abc');
		const sections = [{ name: 'a', bytes: 2, sha256: sha256Of(bytes), body: bodyOf(bytes) }];
		await expect(collect(bundleStream(EMPTY_HEADER, sections))).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});

	it('errors the stream when a body does not match its digest', async () => {
		const sections = [
			{ name: 'a', bytes: 3, sha256: sha256Of(enc('xyz')), body: bodyOf(enc('abc')) }
		];
		await expect(collect(bundleStream(EMPTY_HEADER, sections))).rejects.toMatchObject({
			code: 'IntegrityMismatch'
		});
	});
});
