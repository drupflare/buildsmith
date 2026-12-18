import type { LockedPackage } from './lock';

/** A package version a repository offers. Link maps beyond `require` come from the registry record. */
export interface Candidate extends LockedPackage {
	/** `conflict`, `replace` and `provide` from the registry record; empty when absent. */
	conflict: Record<string, string>;
	replace: Record<string, string>;
	provide: Record<string, string>;
	/** Release time as the registry reports it, if any. */
	time?: string;
	/** True, or the replacement package name, when the registry marks the package abandoned. */
	abandoned?: boolean | string;
}

/** A source of package versions. The solver asks for one name at a time and only for names it reaches. */
export interface Repository {
	readonly name: string;
	/** Every version of a package, newest first. Resolves to null when the repository has no such package. */
	versions(name: string, signal?: AbortSignal): Promise<Candidate[] | null>;
}
