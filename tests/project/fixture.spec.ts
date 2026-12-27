import { describe, expect, it } from 'vitest';
import { type CorpusFixture, fixtureRequest, parseForms } from '../../src/project/fixture';

const target = { phpVersion: '8.5.7', extensions: { pdo_sqlite: '8.5.7' } };
const base: CorpusFixture = {
	id: 'thunder',
	repo: 'https://github.com/example/thunder',
	sha: 'a'.repeat(40),
	core: '~11.4.0',
	shape: 'profile',
	install: 'profile'
};

describe('fixtureRequest', () => {
	it('builds a distribution from its profile and template', () => {
		const out = fixtureRequest(base, target);
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.kind).toBe('profile');
		expect(out.request.profile).toBe('thunder');
		expect(out.request.source).toEqual({ kind: 'git', remote: base.repo, ref: base.sha });
		expect(out.request.input).toMatchObject({
			project: {
				kind: 'profile',
				template: 'thunder/thunder-project',
				require: {
					'drupal/core': '~11.4.0',
					'drupal/gin_toolbar': '^3.0',
					'drupflare/rom': '0.*'
				}
			}
		});
	});

	it('builds a project from its own tree and drops the omitted packages', () => {
		const out = fixtureRequest(
			{ ...base, id: 'herbie', install: 'project', omit: ['dxg/icon-library'] },
			target
		);
		expect(out.ok && out.kind).toBe('repository');
		if (!out.ok) return;
		expect(out.request.input).toMatchObject({
			project: { kind: 'repository', omit: ['dxg/icon-library'] }
		});
		expect(out.request.profile).toBeUndefined();
	});

	it('passes install form values through', () => {
		const out = fixtureRequest(
			{ ...base, id: 'yusaopeny', install_args: ['openy_select_content.content=0'] },
			target
		);
		expect(out.ok).toBe(true);
		if (out.ok)
			expect(out.request.input).toMatchObject({
				forms: { openy_select_content: { content: '0' } }
			});
	});

	it('refuses what it cannot build, with the reason', () => {
		const root = fixtureRequest(
			{ ...base, install: 'project', root: 'services/drupal' },
			target
		);
		expect(root).toMatchObject({ ok: false });
		const flag = fixtureRequest({ ...base, install_args: ['--existing-config'] }, target);
		expect(flag).toMatchObject({ ok: false });
		const unknown = fixtureRequest({ ...base, id: 'atelier' }, target);
		expect(unknown).toMatchObject({ ok: false });
		const modify = fixtureRequest({ ...base, install: 'modify' }, target);
		expect(modify).toMatchObject({ ok: false });
	});
});

describe('parseForms', () => {
	it('keeps the form and field of each value and skips other arguments', () => {
		expect(parseForms(['a_form.field=x=y', '--flag', 'b.c=1'])).toEqual({
			a_form: { field: 'x=y' },
			b: { c: '1' }
		});
	});
});
