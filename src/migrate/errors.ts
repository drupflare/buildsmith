import { BuildsmithError, type ErrorCode } from '../core/errors';

/** What a refusal was about. A CLI maps this to its exit code without reading the message. */
export type MigrateErrorKind = 'usage' | 'finding' | 'transport' | 'settings';

const CODE: Record<MigrateErrorKind, ErrorCode> = {
	usage: 'UnsupportedFeature',
	finding: 'IntegrityMismatch',
	transport: 'NetworkFailure',
	settings: 'UnsupportedFeature'
};

/**
 * Builds the error every function under `migrate` throws. `detail.reason` names one case, so a host
 * can give its own next step without reading the message.
 */
export function migrateError(
	kind: MigrateErrorKind,
	message: string,
	remedy: string | null = null,
	detail: Record<string, unknown> | string = {}
): BuildsmithError {
	const extra = typeof detail === 'string' ? { reason: detail } : detail;
	return new BuildsmithError(CODE[kind], message, {
		stage: 'inspect',
		remedy: remedy ?? undefined,
		detail: { kind, reason: kind, ...extra }
	});
}

export const usage = (
	message: string,
	remedy: string | null = null,
	detail: Record<string, unknown> = {}
) => migrateError('usage', message, remedy, detail);
