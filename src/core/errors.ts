/** Stable error codes. Consumers branch on these, never on message text. */
export const ERROR_CODES = [
	'UnsupportedFeature',
	'Unsatisfiable',
	'LockMismatch',
	'BudgetExhausted',
	'ExecutionRequired',
	'IntegrityMismatch',
	'AuthRequired',
	'Conflict',
	'PolicyDenied',
	'NetworkFailure'
] as const;

/** One of the ten stable error codes. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The stage of work an error came from. */
export type Stage =
	| 'inspect'
	| 'plan'
	| 'resolve'
	| 'fetch'
	| 'verify'
	| 'extract'
	| 'layout'
	| 'transform'
	| 'execute'
	| 'publish';

/** Fields every error carries besides its message. */
export interface BuildsmithErrorInit {
	stage?: Stage;
	/** What the caller can do about it. */
	remedy?: string;
	/** Whether repeating the same operation, or resuming it, is safe. */
	retrySafe?: boolean;
	cause?: unknown;
	detail?: Record<string, unknown>;
}

const RETRY_DEFAULT: Record<ErrorCode, boolean> = {
	UnsupportedFeature: false,
	Unsatisfiable: false,
	LockMismatch: false,
	BudgetExhausted: true,
	ExecutionRequired: true,
	IntegrityMismatch: false,
	AuthRequired: true,
	Conflict: false,
	PolicyDenied: false,
	NetworkFailure: true
};

/**
 * The error every Buildsmith operation throws or returns. `code` is stable, `remedy` tells the
 * caller what to change, and `retrySafe` says whether repeating the call can help.
 */
export class BuildsmithError extends Error {
	override readonly name = 'BuildsmithError';
	readonly code: ErrorCode;
	readonly stage: Stage | undefined;
	readonly remedy: string | undefined;
	readonly retrySafe: boolean;
	readonly detail: Record<string, unknown> | undefined;

	constructor(code: ErrorCode, message: string, init: BuildsmithErrorInit = {}) {
		super(message, init.cause === undefined ? undefined : { cause: init.cause });
		this.code = code;
		this.stage = init.stage;
		this.remedy = init.remedy;
		this.retrySafe = init.retrySafe ?? RETRY_DEFAULT[code];
		this.detail = init.detail;
	}

	/** The plain-data form stored in a receipt. */
	toJSON(): SerializedError {
		return {
			code: this.code,
			message: this.message,
			...(this.stage ? { stage: this.stage } : {}),
			...(this.remedy ? { remedy: this.remedy } : {}),
			retrySafe: this.retrySafe,
			...(this.detail ? { detail: this.detail } : {})
		};
	}
}

/** A {@link BuildsmithError} as plain data. */
export interface SerializedError {
	code: ErrorCode;
	message: string;
	stage?: Stage;
	remedy?: string;
	retrySafe: boolean;
	detail?: Record<string, unknown>;
}

/** Whether a value is a {@link BuildsmithError}, optionally with one code. */
export function isBuildsmithError(value: unknown, code?: ErrorCode): value is BuildsmithError {
	return value instanceof BuildsmithError && (code === undefined || value.code === code);
}

/** Wraps any thrown value as a {@link BuildsmithError}, keeping an existing one as it is. */
export function toBuildsmithError(
	value: unknown,
	fallback: ErrorCode = 'NetworkFailure'
): BuildsmithError {
	if (value instanceof BuildsmithError) return value;
	const message = value instanceof Error ? value.message : String(value);
	return new BuildsmithError(fallback, message, { cause: value });
}
