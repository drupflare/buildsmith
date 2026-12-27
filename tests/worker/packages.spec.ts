import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packagesModule } from '../../src/worker/packages';

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DIGEST = `sha256:${'0'.repeat(64)}`;

function worker(wpPluginsYml: string): string {
	const root = mkdtempSync(join(tmpdir(), 'worker-packages-'));
	dirs.push(root);
	mkdirSync(join(root, 'config'));
	writeFileSync(join(root, 'config', 'wp-plugins.yml'), wpPluginsYml);
	return root;
}

describe('packagesModule', () => {
	it('emits each pinned version with its digest and PHP floor, keyed by slug', () => {
		const root = worker(`packages:
  akismet:
    kind: plugin
    licence: GPL-2.0-or-later
    versions:
      5.3.0:
        digest: ${DIGEST}
        php: "7.2"
`);
		expect(packagesModule(root)).toContain(`"5.3.0": { digest: "${DIGEST}", php: "7.2" }`);
	});

	it('refuses a version with no sha256 digest', () => {
		const root = worker(`packages:
  akismet:
    kind: plugin
    licence: GPL-2.0-or-later
    versions:
      5.3.0:
        digest: unknown
        php: "7.2"
`);
		expect(() => packagesModule(root)).toThrow('has no sha256 digest');
	});
});
