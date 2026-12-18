import type { BudgetMeter } from '../../core/budget';
import type { Host } from '../../core/types';
import type { CommitRequest, CommitResult } from '../changes';

/**
 * What a provider may use while it works: the host's fetch and credentials, the spend meter, the
 * cancellation signal and the host policy for remote URLs.
 */
export interface ProviderContext {
	host: Pick<Host, 'fetch' | 'credentials' | 'clock'>;
	meter: BudgetMeter;
	signal?: AbortSignal;
	/** Called with each URL before a request. Returning false refuses the request. */
	allowRemote(url: URL): boolean;
}

/** Per-request ceilings a provider checks before it sends anything. */
export interface ProviderLimits {
	/** Most file changes or actions one commit request may carry. */
	maxChanges?: number;
	/** Most content bytes one commit request may carry. */
	maxBytes?: number;
	/** Most Git objects one push may carry. */
	maxObjects?: number;
	/** Largest single file in bytes. */
	maxFileBytes?: number;
	/** `response` when read from the provider, `documented` when taken from its docs, `unverified` when a placeholder. */
	source: 'response' | 'documented' | 'unverified';
}

/** A forge that creates a commit on one branch of one repository. */
export interface CommitProvider {
	readonly kind: 'github' | 'gitlab' | 'artifacts' | 'generic';
	/**
	 * Creates the commit or commits for a request. Throws `Conflict` when the branch no longer
	 * points at `expectedHead`, and `NetworkFailure` with `detail.outcome` set to `'unknown'` when
	 * the provider may have applied the write; call `head()` before retrying in that case.
	 */
	commit(request: CommitRequest, ctx: ProviderContext): Promise<CommitResult>;
	/** Returns the commit a branch points at. */
	head(branch: string, ctx: ProviderContext): Promise<string>;
	limits?: ProviderLimits;
}
