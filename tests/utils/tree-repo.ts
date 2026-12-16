/// <reference types="node" />
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const env = {
	...process.env,
	GIT_AUTHOR_NAME: 'test',
	GIT_AUTHOR_EMAIL: 'test@example.test',
	GIT_COMMITTER_NAME: 'test',
	GIT_COMMITTER_EMAIL: 'test@example.test',
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_NOSYSTEM: '1'
};

/** Runs git in `cwd` and returns its trimmed stdout; throws with stderr on failure. */
export function git(cwd: string, ...args: string[]): string {
	const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
	if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
	return result.stdout.trim();
}

/** A repository with nested directories, an executable, a symlink, binary data and a gitlink. */
export interface TreeRepo {
	dir: string;
	commit: string;
	/** The tracked files and what they hold, for comparison with a fetch. */
	files: Record<string, string>;
	cleanup(): void;
}

/** Creates a {@link TreeRepo} in the OS temp directory with a `main` branch and tag `v1`. */
export function makeTreeRepo(options: { links?: Record<string, string> } = {}): TreeRepo {
	const dir = mkdtempSync(join(tmpdir(), 'buildsmith-tree-'));
	git(dir, 'init', '-q', '-b', 'main');
	const files: Record<string, string> = {
		'README.md': '# readme\n',
		'src/a.php': '<?php echo "a";\n',
		'src/lib/b.php': '<?php echo "b";\n'.repeat(200),
		'bin/run.sh': '#!/bin/sh\necho run\n',
		'docs/img.bin': String.fromCharCode(0, 1, 2, 255, 254, 0, 7),
		'vendor/x/big.txt': 'line of text for the delta\n'.repeat(500)
	};
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text, 'latin1');
	}
	chmodSync(join(dir, 'bin/run.sh'), 0o755);
	symlinkSync('README.md', join(dir, 'link'));
	for (const [name, target] of Object.entries(options.links ?? {})) {
		symlinkSync(target, join(dir, name));
	}
	git(dir, 'add', '-A');
	git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},sub`);
	git(dir, 'commit', '-q', '-m', 'one');
	// a second commit that edits a big file, so the pack carries a delta
	writeFileSync(join(dir, 'vendor/x/big.txt'), `${files['vendor/x/big.txt']}one more\n`);
	files['vendor/x/big.txt'] += 'one more\n';
	git(dir, 'add', '-u');
	git(dir, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},sub`);
	git(dir, 'commit', '-q', '-m', 'two');
	git(dir, 'tag', 'v1');
	return {
		dir,
		commit: git(dir, 'rev-parse', 'HEAD'),
		files,
		cleanup: () => rmSync(dir, { recursive: true, force: true })
	};
}
