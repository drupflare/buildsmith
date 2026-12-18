import { describe, expect, it } from 'vitest';
import { readJsonLoose } from '../../src/composer/json';
import { isBuildsmithError } from '../../src/core/errors';

describe('readJsonLoose', () => {
	it('returns valid JSON untouched with no repairs', () => {
		const text = '{"a": [1, "x"], "b": {"c": null}}';
		expect(readJsonLoose(text, 'doc')).toEqual({
			value: { a: [1, 'x'], b: { c: null } },
			repairs: []
		});
	});

	it('strips a UTF-8 byte order mark', () => {
		expect(readJsonLoose('\uFEFF{"a": 1}', 'doc')).toEqual({
			value: { a: 1 },
			repairs: ['line 1: removed the UTF-8 byte order mark']
		});
	});

	it('strips // comments, # comments and block comments, and keeps the line numbers', () => {
		const text = '{\n  // note\n  "a": 1, # tag\n  /* one\n  two */ "b": 2\n}';
		const got = readJsonLoose(text, 'doc');
		expect(got.value).toEqual({ a: 1, b: 2 });
		expect(got.repairs).toEqual([
			'line 2: removed a comment',
			'line 3: removed a comment',
			'line 4: removed a comment'
		]);
	});

	it('removes trailing commas before } and ]', () => {
		const text = '{\n  "a": [1, 2,],\n  "b": 3,\n}';
		expect(readJsonLoose(text, 'doc')).toEqual({
			value: { a: [1, 2], b: 3 },
			repairs: [
				'line 2: removed a trailing comma before ]',
				'line 3: removed a trailing comma before }'
			]
		});
	});

	it('converts single-quoted strings to double-quoted ones, with their escapes', () => {
		const text = `{'a': 'it\\'s "quoted"'}`;
		expect(readJsonLoose(text, 'doc')).toEqual({
			value: { a: `it's "quoted"` },
			repairs: [
				'line 1: converted a single-quoted string to double quotes',
				'line 1: converted a single-quoted string to double quotes'
			]
		});
	});

	it('quotes bare object keys', () => {
		expect(readJsonLoose('{a: 1, b_c: "x"}', 'doc')).toEqual({
			value: { a: 1, b_c: 'x' },
			repairs: ['line 1: quoted the bare key a', 'line 1: quoted the bare key b_c']
		});
	});

	it('leaves strings that hold //, ,} and # alone', () => {
		const text = '{"a": "x // y", "b": "p,}", "c": "#tag", "d": 1,}';
		expect(readJsonLoose(text, 'doc')).toEqual({
			value: { a: 'x // y', b: 'p,}', c: '#tag', d: 1 },
			repairs: ['line 1: removed a trailing comma before }']
		});
	});

	it('throws UnsupportedFeature naming the label and the position when a repair does not help', () => {
		let error: unknown;
		try {
			readJsonLoose('{\n  "a": }', 'composer.json at abc');
		} catch (caught) {
			error = caught;
		}
		expect(isBuildsmithError(error, 'UnsupportedFeature')).toBe(true);
		const message = (error as Error).message;
		expect(message).toContain('composer.json at abc');
		expect(message).toMatch(/line 2 column/);
	});

	it('never evaluates code', () => {
		expect(() => readJsonLoose('{"a": require("fs")}', 'doc')).toThrow('doc');
	});
});
