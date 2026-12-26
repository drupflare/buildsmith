import { describe, expect, it } from 'vitest';
import { candidateOf, orderCandidates } from '../../src/composer/candidate';
import { normalizeBranch, normalizeVersion } from '../../src/composer/version';

/** A candidate whose normalized version is what the registry would record for `version`. */
function cand(version: string, normalized = normalizeVersion(version)) {
	return candidateOf('acme/widget', { version, version_normalized: normalized });
}

const order = (list: ReturnType<typeof cand>[]) => orderCandidates(list).map((c) => c.version);

describe('orderCandidates', () => {
	it('puts a numeric dev branch above the releases below it and every branch below the numbers', () => {
		const found = order([
			cand('dev-main', 'dev-main'),
			cand('1.0.0', '1.0.0.0'),
			cand('1.x-dev', normalizeBranch('1.x')),
			cand('1.1.5', '1.1.5.0')
		]);
		expect(found).toEqual(['1.x-dev', '1.1.5', '1.0.0', 'dev-main']);
	});

	it('puts a stable release above a dev build of the same version', () => {
		expect(order([cand('1.0.0-dev'), cand('1.0.0')])).toEqual(['1.0.0', '1.0.0-dev']);
	});

	it('keeps the input order of two different dev branches, which have no order', () => {
		expect(order([cand('dev-b', 'dev-b'), cand('dev-a', 'dev-a')])).toEqual(['dev-b', 'dev-a']);
	});

	it('sorts a version that does not parse last and drops a repeated version', () => {
		const weird = candidateOf('acme/widget', { version: 'weird' });
		const found = order([weird, cand('1.0.0'), cand('1.0.0')]);
		expect(found).toEqual(['1.0.0', 'weird']);
	});
});

describe('candidateOf with an override', () => {
	it('records the overridden version and dist in raw, which is what a lock writes', () => {
		const dist = { type: 'path', url: 'web' };
		const found = candidateOf(
			'acme/site',
			{ name: 'acme/site' },
			{ version: 'dev-main', dist }
		);
		expect(found.raw).toMatchObject({ name: 'acme/site', version: 'dev-main', dist });
	});
});
