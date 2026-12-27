import { BuildsmithError } from '../core/errors';
import { CREDENTIAL_PATTERNS } from '../migrate/secret-patterns';
import type { BakedFile } from './types';

/** One rewrite: the file it applies to, and the match it replaces. */
export interface ScrubRule {
	path: string;
	kind: string;
	find: RegExp;
	replace: string;
}

export interface ScrubOutcome {
	files: BakedFile[];
	/** the files that held a secret and were rewritten; a clean set returns an empty list */
	scrubbed: { path: string; kind: string }[];
}

const HASH_SALT_LINE = /^\$settings\['hash_salt'\] = '[^']+';$/m;

// blank, not delete: an empty salt makes getHashSalt() throw instead of falling back
const SALT_PLACEHOLDER = [
	'// minted per site by the Durable Object and appended below; empty here so a missing',
	'// override throws instead of sharing one salt across every deployed site',
	"$settings['hash_salt'] = '';"
].join('\n');

export const SECRET_SCRUB_RULES: readonly ScrubRule[] = [
	{
		path: 'sites/default/settings.php',
		kind: 'hash_salt',
		find: HASH_SALT_LINE,
		replace: SALT_PLACEHOLDER
	},
	{
		// the installer's output, which a from-source pack carries
		path: 'sites/build/settings.php',
		kind: 'hash_salt',
		find: HASH_SALT_LINE,
		replace: SALT_PLACEHOLDER
	}
];

const salt = CREDENTIAL_PATTERNS.find((p) => p.id === 'hash-salt');
if (!salt) throw new Error('secret-patterns has no hash-salt pattern');
const DETECTOR = salt;

const DECODER = new TextDecoder('windows-1252');
const ENCODER = new TextEncoder();

/**
 * Blanks the shipped secrets in a set of files about to be packed, and refuses a set that still
 * carries one anywhere. Runs before packing, so no offset has to survive the rewrite.
 *
 * The rewrite matches a line, not a value, so a rebuilt salt is still caught. The gate scans every
 * file, not only the rule's paths: a live salt beside the default settings is a refusal, not a pass.
 * Messages name the file and the kind of secret, never the value.
 */
export function scrubSecrets(
	files: readonly BakedFile[],
	rules: readonly ScrubRule[] = SECRET_SCRUB_RULES
): ScrubOutcome {
	const scrubbed: ScrubOutcome['scrubbed'] = [];
	const out = files.map((file) => {
		const rule = rules.find((r) => r.path === file.path);
		if (!rule) return file;
		const before = DECODER.decode(file.bytes);
		if (!rule.find.test(before)) return file;
		scrubbed.push({ path: file.path, kind: rule.kind });
		const after = before.replace(rule.find, () => rule.replace);
		return { path: file.path, bytes: ENCODER.encode(after) };
	});

	for (const file of out) {
		if (DETECTOR.re.test(DECODER.decode(file.bytes))) {
			throw new BuildsmithError(
				'PolicyDenied',
				`${file.path} still carries a ${DETECTOR.kind}`,
				{
					stage: 'transform',
					remedy: 'remove the file from the pack, or blank its assignment'
				}
			);
		}
	}
	return { files: out, scrubbed };
}
