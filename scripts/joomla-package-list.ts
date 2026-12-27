/**
 * One fixture for prove-joomla-extensions: a pinned release (url + sha256) or a checkout
 * (path, with root as the package directory inside it).
 */
export interface PackageEntry {
	name: string;
	path?: string;
	root?: string;
	url?: string;
	sha256?: string;
	version?: string;
	/** Names of other entries to install first on the same site, such as a theme's framework. */
	after?: string[];
}

export type PackageListItem =
	{ ok: true; entry: PackageEntry } | { ok: false; name: string; error: string };

const TEXT_FIELDS = ['path', 'root', 'url', 'sha256', 'version'] as const;

/**
 * Parses a --list file. A bad entry comes back as an error item, so its row can say why
 * and the other entries still run. A file that is not a JSON array throws.
 */
export function parsePackageList(text: string): PackageListItem[] {
	const list: unknown = JSON.parse(text);
	if (!Array.isArray(list)) throw new Error('the package list must be a JSON array');
	const names = new Set<string>();
	const items = list.map((raw, index): PackageListItem => {
		const bad = (name: string, error: string): PackageListItem => ({ ok: false, name, error });
		if (typeof raw !== 'object' || raw === null)
			return bad(`#${index}`, 'entry is not an object');
		const fields = raw as Record<string, unknown>;
		const name = typeof fields.name === 'string' ? fields.name : '';
		if (!name) return bad(`#${index}`, 'entry has no name');
		if (names.has(name)) return bad(name, 'name is listed twice');
		names.add(name);
		for (const key of TEXT_FIELDS) {
			if (fields[key] !== undefined && typeof fields[key] !== 'string')
				return bad(name, `${key} must be a string`);
		}
		const { path, root, url, sha256, version } = fields as Partial<PackageEntry>;
		if (url && path) return bad(name, 'give a url or a path, not both');
		if (!url && !path) return bad(name, 'give a url with a sha256, or a path');
		if (url && !sha256) return bad(name, 'a url needs a sha256');
		if (!url && sha256) return bad(name, 'a sha256 goes with a url');
		if (!path && root) return bad(name, 'a root goes with a path');
		const after = fields.after;
		if (
			after !== undefined &&
			!(Array.isArray(after) && after.every((n) => typeof n === 'string'))
		)
			return bad(name, 'after must be a list of names');
		const entry = { name, path, root, url, sha256, version };
		return { ok: true, entry: after ? { ...entry, after: after as string[] } : entry };
	});
	const good = new Set(items.flatMap((item) => (item.ok ? [item.entry.name] : [])));
	return items.map((item): PackageListItem => {
		if (!item.ok) return item;
		const { name, after = [] } = item.entry;
		const missing = after.find((other) => other === name || !good.has(other));
		return missing === undefined
			? item
			: { ok: false, name, error: `after names ${missing}, which is not another entry` };
	});
}
