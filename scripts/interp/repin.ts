import { writeFileSync } from 'node:fs';
import { INTERPRETER_LOCK_PATH, repinInterpreter } from '../../src/hosts/node/interp/restore';

const [release, work = '.interp-work'] = process.argv.slice(2);
if (!release) {
	console.error('usage: bun scripts/interp/repin.ts <phasm release tag> [work directory]');
	process.exit(2);
}

const lock = await repinInterpreter(release, work);
writeFileSync(INTERPRETER_LOCK_PATH, JSON.stringify(lock, null, '\t') + '\n');
console.log(
	`pinned ${lock.repo} ${lock.release}; unified module ${lock.unified.module.bytes} bytes`
);
