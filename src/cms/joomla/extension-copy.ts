import type { PackageFile } from './extension';

const EMPTY_SCRIPTFILE = /<scriptfile>\s*<\/scriptfile>|<scriptfile\s*\/>/;
const SCRIPTFILE = /<scriptfile>\s*([^<\s][^<]*?)\s*<\/scriptfile>/;
const CORE_WRITE = /['"]\/?libraries\/|JPATH_LIBRARIES|JPATH_ROOT\s*\.\s*['"]\/?libraries\b/;
const JUI_PATH = /(^|[>'"\s])\/?jui\//;

/** A manifest's install script, as a path relative to the package root. */
export interface ScriptRef {
	manifest: string;
	script: string;
}

/** The directory part of a package path; empty at the root. */
function dirOf(path: string): string {
	const slash = path.lastIndexOf('/');
	return slash === -1 ? '' : path.slice(0, slash);
}

function joinPath(dir: string, name: string): string {
	return dir === '' ? name : `${dir}/${name}`;
}

/**
 * Fills an empty `<scriptfile>` with `script.php` when that file sits beside the manifest. Joomla runs
 * an install script only when the manifest names it, so an empty element skips the script without
 * a message. The returned files are the copy that installs; the package the caller holds is not
 * changed.
 */
export function fillScriptfiles(files: readonly PackageFile[]): {
	files: PackageFile[];
	filled: string[];
} {
	const paths = new Set(files.map((file) => file.path));
	const filled: string[] = [];
	const out = files.map((file) => {
		if (!file.path.endsWith('.xml')) return file;
		const text = new TextDecoder().decode(file.bytes);
		if (!EMPTY_SCRIPTFILE.test(text)) return file;
		const script = joinPath(dirOf(file.path), 'script.php');
		if (!paths.has(script)) return file;
		filled.push(file.path);
		const filledText = text.replace(EMPTY_SCRIPTFILE, '<scriptfile>script.php</scriptfile>');
		return { ...file, bytes: new TextEncoder().encode(filledText) };
	});
	return { files: out, filled };
}

/**
 * The install scripts the manifests of a package name, each as a path relative to the package root.
 * A manifest whose `<scriptfile>` names a file that is not in the package is left out.
 */
export function scriptRefs(files: readonly PackageFile[]): ScriptRef[] {
	const paths = new Set(files.map((file) => file.path));
	const refs: ScriptRef[] = [];
	for (const file of files) {
		if (!file.path.endsWith('.xml')) continue;
		const match = SCRIPTFILE.exec(new TextDecoder().decode(file.bytes));
		if (match === null) continue;
		const script = joinPath(dirOf(file.path), match[1]!);
		if (paths.has(script)) refs.push({ manifest: file.path, script });
	}
	return refs;
}

/**
 * Notes for the parts of a package that the install cannot satisfy on Joomla 6: an install script
 * that writes into `libraries/`, a manifest or script that loads `jui/` assets. Static reads only;
 * they show what the script names, not what it does at run time.
 */
export function coreNotes(files: readonly PackageFile[], refs: readonly ScriptRef[]): string[] {
	const notes: string[] = [];
	const decoder = new TextDecoder();
	for (const ref of refs) {
		const file = files.find((f) => f.path === ref.script);
		if (file && CORE_WRITE.test(decoder.decode(file.bytes))) {
			notes.push(`${ref.script} names a path under libraries/; a copy there is not checked`);
		}
	}
	for (const file of files) {
		if (!/\.(php|xml)$/.test(file.path)) continue;
		if (JUI_PATH.test(decoder.decode(file.bytes))) {
			notes.push(`${file.path} loads jui/ assets, which Joomla 6 does not ship`);
		}
	}
	return notes;
}
