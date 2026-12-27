import { BuildsmithError } from '../core/errors';
import type { Budget } from '../core/types';

/** The rule an archive broke. A refusal carries it as `detail.rule`. */
export type ArchiveRule =
	| 'not-a-zip'
	| 'archive-too-large'
	| 'encrypted'
	| 'unsupported-compression'
	| 'too-many-entries'
	| 'invalid-name'
	| 'path-traversal'
	| 'absolute-path'
	| 'drive-letter'
	| 'backslash'
	| 'symlink'
	| 'device-entry'
	| 'duplicate-name'
	| 'case-collision'
	| 'overlap'
	| 'entry-too-large'
	| 'expanded-too-large'
	| 'ratio'
	| 'size-mismatch'
	| 'crc-mismatch'
	| 'layout';

/** The caps an archive is read under. */
export interface ArchiveLimits {
	/** compressed bytes of the whole archive */
	archiveBytes: number;
	/** entries, directories included */
	entries: number;
	/** expanded bytes of one file */
	entryBytes: number;
	/** expanded bytes of every file together */
	expandedBytes: number;
	/** expanded over compressed, for one file over `ratioFloorBytes` and for the whole archive */
	ratio: number;
	/** files below this size are exempt from the per-file ratio */
	ratioFloorBytes: number;
}

const RATIO = 100;
// a real png of 469 KB expands 104 to 1; one small file cannot fill memory, and the archive ratio
// still bounds a pile of them
const RATIO_FLOOR_BYTES = 1024 * 1024;

/**
 * Caps derived from a job budget. `read()` holds one whole entry in memory, so an entry may not
 * exceed the working memory; `stream()` holds far less but takes the same cap for simplicity.
 */
export function defaultLimits(budget: Budget): ArchiveLimits {
	return {
		archiveBytes: budget.maxTransferBytes,
		entries: budget.maxFiles,
		entryBytes: budget.maxMemoryBytes,
		expandedBytes: budget.maxExpandedBytes,
		ratio: RATIO,
		ratioFloorBytes: RATIO_FLOOR_BYTES
	};
}

/** An archive refused by a rule. `detail.rule` names the rule; `detail.entry` names the entry, if any. */
export class ArchiveRefused extends BuildsmithError {
	constructor(rule: ArchiveRule, detail: string, entry?: string) {
		super('PolicyDenied', `${rule}: ${detail}`, {
			stage: 'extract',
			remedy: 'fix the archive or raise the named limit',
			detail: entry === undefined ? { rule } : { rule, entry }
		});
	}
}
