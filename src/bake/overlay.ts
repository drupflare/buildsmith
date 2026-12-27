import { Vfs } from '../storage/vfs';
import type { BakeInput, BakedFile } from './types';

/** The tree with `files` written over it at their paths. The input tree is left as it was. */
export async function overlayFiles(
	input: BakeInput,
	files: readonly BakedFile[]
): Promise<BakeInput> {
	const vfs = new Vfs(input.tree, input.blobs);
	for (const file of files) await vfs.put(file.path, file.bytes);
	return { tree: await vfs.commit(), blobs: input.blobs };
}

/** The files moved under a directory. */
export function under(directory: string, files: readonly BakedFile[]): BakedFile[] {
	return files.map((file) => ({ path: `${directory}/${file.path}`, bytes: file.bytes }));
}
