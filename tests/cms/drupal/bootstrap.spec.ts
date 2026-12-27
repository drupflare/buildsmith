import { describe, expect, it } from 'vitest';
import { anachronBootstrap, hasLegacyInfo } from '../../../src/cms/drupal/bootstrap';
import type { TreeEntry } from '../../../src/core/types';
import { createMemoryHost } from '../../../src/hosts/memory';
import { putBytes } from '../../../src/storage/cas';

async function treeOf(files: Record<string, string>) {
	const host = createMemoryHost();
	const entries: TreeEntry[] = [];
	for (const [path, text] of Object.entries(files)) {
		const bytes = new TextEncoder().encode(text);
		const digest = await putBytes(host.blobs, bytes);
		entries.push({ path, mode: '100644', size: bytes.byteLength, digest });
	}
	return { host, entries };
}

describe('hasLegacyInfo', () => {
	it('finds a converted extension whose info file names no core requirement', async () => {
		const { host, entries } = await treeOf({
			'profile/legacy.info.yml': 'type: profile\nname: Legacy\n',
			'web/modules/custom/ok/ok.info.yml': 'name: Ok\ncore_version_requirement: ^11\n'
		});
		expect(await hasLegacyInfo(entries, host)).toBe(true);
	});

	it('ignores info files that core ships or a vendor package holds', async () => {
		const { host, entries } = await treeOf({
			'web/core/modules/node/node.info.yml': 'name: Node\ntype: module\n',
			'vendor/acme/thing/thing.info.yml': 'name: Thing\n',
			'web/modules/custom/ok/ok.info.yml': 'name: Ok\ncore_version_requirement: ^11\n'
		});
		expect(await hasLegacyInfo(entries, host)).toBe(false);
	});
});

describe('anachronBootstrap', () => {
	it('sets the core-requirement switch for a converted tree with no relaxation', () => {
		expect(anachronBootstrap([], { legacyInfo: true })).toEqual({
			path: 'buildsmith-bootstrap.php',
			contents: "<?php\n\n$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;\n"
		});
	});

	it('sets the legacy layer switch when a core gate or core conflict was relaxed', () => {
		for (const ruleId of ['relax:core-gate', 'relax:core-conflict']) {
			expect(anachronBootstrap([{ ruleId }])).toEqual({
				path: 'buildsmith-bootstrap.php',
				contents: "<?php\n\n$GLOBALS['conf']['anachron_ignore_core_requirement'] = true;\n"
			});
		}
	});

	it('returns null when nothing about core was relaxed', () => {
		expect(anachronBootstrap([])).toBeNull();
		expect(
			anachronBootstrap([{ ruleId: 'relax:stability' }, { ruleId: 'relax:php-gate' }])
		).toBeNull();
	});

	it('sets the rename switch when a core collision was relaxed', () => {
		expect(anachronBootstrap([{ ruleId: 'relax:core-collisions' }])).toEqual({
			path: 'buildsmith-bootstrap.php',
			contents: "<?php\n\n$GLOBALS['conf']['anachron_rename_core_collisions'] = true;\n"
		});
	});

	it('sets both switches when both rules applied', () => {
		const file = anachronBootstrap([
			{ ruleId: 'relax:core-gate' },
			{ ruleId: 'relax:core-collisions' }
		]);
		expect(file?.contents).toContain('anachron_ignore_core_requirement');
		expect(file?.contents).toContain('anachron_rename_core_collisions');
	});
});
