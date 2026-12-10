/**
 * Finds the highest stable `vMAJOR.MINOR.PATCH` tag in Git's `ls-remote --tags --refs` output.
 * Prereleases and tags with other names are excluded. Returns `null` when no stable tag is found.
 *
 * @param listing - Text returned by `git ls-remote --tags --refs`.
 * @returns The highest stable tag, or `null`.
 * @since 1.0.0
 */
export function latestRelease(listing: string): string | null {
	let latest: { tag: string; parts: bigint[] } | undefined;
	for (const match of listing.matchAll(/(?:^|\s)refs\/tags\/(v(\d+)\.(\d+)\.(\d+))\s*$/gm)) {
		const parts = [BigInt(match[2]!), BigInt(match[3]!), BigInt(match[4]!)];
		if (!latest) {
			latest = { tag: match[1]!, parts };
			continue;
		}
		for (let i = 0; i < 3; i++) {
			if (parts[i]! > latest.parts[i]!) {
				latest = { tag: match[1]!, parts };
				break;
			}
			if (parts[i]! < latest.parts[i]!) break;
		}
	}
	return latest?.tag ?? null;
}
