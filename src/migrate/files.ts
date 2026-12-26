/** One entry of a directory listing. */
export interface SourceEntry {
	name: string;
	directory: boolean;
}

/** The tree a source site is read from. A host backs it with a disk, an upload or a fixture. */
export interface SourceFiles {
	exists(path: string): boolean;
	readText(path: string): string;
	readBytes(path: string): Uint8Array;
	/** the file's bytes in order, `size` at a time, so a caller never holds all of it */
	chunks(path: string, size?: number): AsyncIterable<Uint8Array>;
	readDir(path: string): SourceEntry[];
	size(path: string): number;
}

/** A tree that recovered files can be written into. `writeBytes` creates parent directories. */
export interface WritableFiles extends SourceFiles {
	writeBytes(path: string, bytes: Uint8Array): void;
}
