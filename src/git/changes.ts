/** One path change in a commit. */
export type FileChange =
	| { kind: 'write'; path: string; content: Uint8Array; mode?: '100644' | '100755' }
	| { kind: 'delete'; path: string }
	| { kind: 'rename'; from: string; to: string }
	| { kind: 'chmod'; path: string; mode: '100644' | '100755' };

/** What a provider needs to create one commit on a branch. */
export interface CommitRequest {
	/** Branch name without `refs/heads/`. */
	branch: string;
	/** The commit the branch must point at. The write fails with `Conflict` when it moved. */
	expectedHead: string;
	message: string;
	author?: { name: string; email: string; date?: Date };
	changes: readonly FileChange[];
}

/** The result of a commit that reached the remote. */
export interface CommitResult {
	commit: string;
	/** The root tree id, when the provider reports it. GitLab does not. */
	tree?: string;
	/** Commits the provider created, oldest first, when it splits a request. */
	commits: string[];
}
