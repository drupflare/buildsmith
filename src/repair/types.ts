import type { ParsedLock } from '../composer/lock';
import type { BudgetMeter } from '../core/budget';
import type { Host, TreeManifest } from '../core/types';
import type { Detection, UnrecognizedDetection } from '../project/detect';

export type Stage = 'upload' | 'build' | 'preinstall';

export type Severity = 'block' | 'warn' | 'info';

/**
 * `safe` changes nothing a visitor sees, `rebuild` discards derived state that comes back, and
 * `stateful` changes what is served.
 */
export type RepairClass = 'safe' | 'rebuild' | 'stateful';

export interface Repair {
	id: string;
	klass: RepairClass;
	blastRadius: string;
	rollback: string;
	auto: boolean;
	needsSnapshot: boolean;
}

export interface Finding {
	/** `code`, `file` and `package` joined; the same tree gives the same id. */
	id: string;
	code: string;
	stage: Stage;
	severity: Severity;
	package?: string;
	file?: string;
	detail: string;
	evidence: string;
	repair: Repair | null;
}

/** A finding before its id is set. */
export type Draft = Omit<Finding, 'id'>;

/** A check that could not run. `needs` names what it was missing. */
export interface Unchecked {
	id: string;
	needs: string[];
}

export interface DiagnoseInput {
	stage: Stage;
	tree: TreeManifest;
	host: Pick<Host, 'blobs'>;
	meter: BudgetMeter;
	runtime?: ParsedLock;
}

export interface DiagnoseResult {
	findings: Finding[];
	unchecked: Unchecked[];
}

export type RepairContext = DiagnoseInput;

export interface RepairOptions {
	dryRun?: boolean;
}

export interface Change {
	path: string;
	kind: 'removed' | 'written';
}

export interface RepairResult {
	tree: TreeManifest;
	changes: Change[];
	done: boolean;
}

/** What a check reads. Reads are memoised per diagnose call. */
export interface CheckContext extends DiagnoseInput {
	/** Without a framework, only the fields of {@link UnrecognizedDetection}. */
	detection: Detection | UnrecognizedDetection;
	text(path: string): Promise<string | undefined>;
	bytes(path: string): Promise<Uint8Array | undefined>;
}

export interface CheckOutput {
	findings: Draft[];
	unchecked: Unchecked[];
}

export interface Check {
	id: string;
	stages: readonly Stage[];
	run(ctx: CheckContext): Promise<CheckOutput>;
}
