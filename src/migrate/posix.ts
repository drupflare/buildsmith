// remote paths are posix whatever this runs on, and a worker has no node:path without nodejs_compat

export function normalize(path: string): string {
	const absolute = path.startsWith('/');
	const out: string[] = [];
	for (const part of path.split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
		else if (part !== '..' || !absolute) out.push(part);
	}
	const joined = out.join('/') || (absolute ? '' : '.');
	const trailing = path.endsWith('/') && out.length > 0 ? '/' : '';
	return `${absolute ? '/' : ''}${joined}${trailing}`;
}

export const join = (...parts: string[]): string =>
	normalize(parts.filter((part) => part !== '').join('/'));

const trimmed = (path: string): string => path.replace(/(?!^)\/+$/, '');

export function basename(path: string): string {
	const clean = trimmed(path);
	return clean === '/' ? '' : clean.slice(clean.lastIndexOf('/') + 1);
}

export function dirname(path: string): string {
	const clean = trimmed(path);
	const slash = clean.lastIndexOf('/');
	if (slash === -1) return '.';
	return slash === 0 ? '/' : trimmed(clean.slice(0, slash));
}
