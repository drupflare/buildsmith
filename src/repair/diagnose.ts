import { drupalChecks } from '../cms/drupal/diagnose';
import type { TreeEntry, TreeManifest } from '../core/types';
import type { Framework } from '../frameworks/index';
import { isSecretPath } from '../migrate/collect';
import { detect, unrecognizedOf } from '../project/detect';
import { readBytes } from '../storage/cas';
import type {
	Check,
	CheckContext,
	DiagnoseInput,
	DiagnoseResult,
	Draft,
	Finding,
	Repair,
	Unchecked
} from './types';

/** The largest request a site takes; the delivery default. */
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const ENVELOPE_BYTES = 1024;
const DELIVERED = /(^|\/)(modules|themes|profiles|libraries)\//;
const SITE_UPLOADS = /(^|\/)sites\/[^/]+\/files\//;
const BLOCKING_PROBLEMS = new Set(['no-cms', 'several-roots']);

export const DROP_SECRETS: Repair = {
	id: 'upload.drop-secrets',
	klass: 'safe',
	blastRadius: 'files named as credentials, in the derived tree only',
	rollback: 'the upload is kept as uploaded; derive the tree again',
	auto: true,
	needsSnapshot: false
};

export const DROP_OVERSIZE: Repair = {
	id: 'delivery.drop-oversize',
	klass: 'stateful',
	blastRadius: 'files too large to send, which the site then lacks',
	rollback: 'add the file back from the upload and deliver it another way',
	auto: false,
	needsSnapshot: true
};

/** Whether the file's name says it holds a credential. Directories never do. */
export function isSecretEntry(entry: TreeEntry): boolean {
	return entry.mode !== '160000' && isSecretPath(entry.path);
}

/** Whether a file is in a delivered package and its base64 request would not fit. */
export function isOversizeEntry(entry: TreeEntry): boolean {
	if (entry.mode !== '100644' && entry.mode !== '100755') return false;
	if (!DELIVERED.test(entry.path) || SITE_UPLOADS.test(entry.path)) return false;
	return Math.ceil((entry.size * 4) / 3) + ENVELOPE_BYTES > MAX_REQUEST_BYTES;
}

const secretFiles: Check = {
	id: 'secret-file',
	stages: ['upload'],
	async run({ tree }) {
		const findings: Draft[] = [];
		for (const entry of tree.entries) {
			if (!isSecretEntry(entry)) continue;
			findings.push({
				code: 'secret-file',
				stage: 'upload',
				severity: 'warn',
				file: entry.path,
				detail: `${entry.path} is named as a credential, so the derived tree leaves it out`,
				evidence: 'file name against the credential names',
				repair: DROP_SECRETS
			});
		}
		return { findings, unchecked: [] };
	}
};

const detectProblems: Check = {
	id: 'detect-problem',
	stages: ['upload'],
	async run({ detection }) {
		const findings: Draft[] = detection.problems.map((problem) => ({
			code: problem.code,
			stage: 'upload' as const,
			severity: BLOCKING_PROBLEMS.has(problem.code) ? ('block' as const) : ('warn' as const),
			detail: problem.message,
			evidence: 'project detection',
			repair: null
		}));
		return { findings, unchecked: [] };
	}
};

const oversizeFiles: Check = {
	id: 'oversize-file',
	stages: ['preinstall'],
	async run({ tree }) {
		const findings: Draft[] = [];
		for (const entry of tree.entries) {
			if (!isOversizeEntry(entry)) continue;
			findings.push({
				code: 'oversize-file',
				stage: 'preinstall',
				severity: 'block',
				file: entry.path,
				detail: `${entry.path} is ${entry.size} bytes, too large for one delivery request (2 MiB)`,
				evidence: 'file size, with the base64 bound on its request',
				repair: DROP_OVERSIZE
			});
		}
		return { findings, unchecked: [] };
	}
};

const lockWithoutInstalled: Check = {
	id: 'lock-without-installed',
	stages: ['build'],
	async run({ detection, tree }) {
		const root = detection.root;
		const at = (rel: string) => (root === '' ? rel : `${root}/${rel}`);
		const lock = at('composer.lock');
		const installed = at('vendor/composer/installed.json');
		const paths = new Set(tree.entries.map((entry) => entry.path));
		if (!paths.has(lock) || paths.has(installed)) return { findings: [], unchecked: [] };
		return {
			findings: [
				{
					code: 'lock-without-installed',
					stage: 'build',
					severity: 'warn',
					file: lock,
					detail: `${lock} is in the tree and ${installed} is not, so the installed versions are only known once the build runs composer`,
					evidence: 'composer.lock against vendor/composer/installed.json',
					repair: null
				}
			],
			unchecked: []
		};
	}
};

const SHARED: Check[] = [detectProblems, secretFiles, oversizeFiles, lockWithoutInstalled];

const CMS_CHECKS: Partial<Record<Framework, Check[]>> = { drupal: drupalChecks };

/** Memoises text reads, so a marker file read by two checks is read once. */
function readersOf(tree: TreeManifest, input: Pick<DiagnoseInput, 'host' | 'meter'>) {
	const byPath = new Map(tree.entries.map((entry) => [entry.path, entry]));
	const texts = new Map<string, Promise<string | undefined>>();
	const bytes = async (path: string): Promise<Uint8Array | undefined> => {
		const digest = byPath.get(path)?.digest;
		if (digest === undefined) return undefined;
		input.meter.spend('files');
		const data = await readBytes(input.host.blobs, digest);
		if (data === null) return undefined;
		input.meter.spend('expanded', data.byteLength);
		return data;
	};
	const text = (path: string): Promise<string | undefined> => {
		let pending = texts.get(path);
		if (pending === undefined) {
			pending = bytes(path).then((data) => data && new TextDecoder().decode(data));
			texts.set(path, pending);
		}
		return pending;
	};
	return { bytes, text };
}

/**
 * Says what a tree needs before it can be built, installed or delivered. A check that could not run
 * (for want of a runtime lock, say) is listed in `unchecked` instead of passing.
 */
export async function diagnose(input: DiagnoseInput): Promise<DiagnoseResult> {
	input.meter.checkDeadline();
	// an unrecognized tree still runs the shared checks; its no-cms problem blocks
	const detection = await detect(input.tree, input.host).catch((error: unknown) => {
		const known = unrecognizedOf(error);
		if (known === undefined) throw error;
		return known.detection;
	});
	const { bytes, text } = readersOf(input.tree, input);
	const ctx: CheckContext = { ...input, detection, bytes, text };

	const cms = 'cms' in detection ? detection.cms : undefined;
	const checks = [...SHARED, ...(cms === undefined ? [] : (CMS_CHECKS[cms] ?? []))];
	const unchecked: Unchecked[] = [];
	if (cms === 'wordpress' || cms === 'joomla') {
		unchecked.push({ id: 'cms-checks', needs: [`a check set for ${cms}`] });
	}

	const findings: Finding[] = [];
	for (const check of checks) {
		if (!check.stages.includes(input.stage)) continue;
		const out = await check.run(ctx);
		for (const draft of out.findings) {
			const id = [draft.code, draft.file ?? '', draft.package ?? ''].join('|');
			findings.push({ id, ...draft });
		}
		unchecked.push(...out.unchecked);
	}
	return { findings, unchecked };
}
