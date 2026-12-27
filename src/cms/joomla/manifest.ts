import { BuildsmithError } from '../../core/errors';

/** One element of a parsed XML document. */
export interface XmlElement {
	name: string;
	attrs: Record<string, string>;
	text: string;
	children: XmlElement[];
}

const PREDEFINED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Decodes the predefined entities and numeric references. Any other name stays as written, so a
 * declared or external entity is never resolved.
 */
function decode(text: string): string {
	return text.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, ref: string) => {
		if (ref[0] === '#') {
			const hex = ref[1] === 'x' || ref[1] === 'X';
			const code = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return PREDEFINED[ref] ?? whole;
	});
}

function malformed(why: string): never {
	throw new BuildsmithError('IntegrityMismatch', `the XML is not well-formed: ${why}`, {
		stage: 'inspect',
		remedy: 'fix the document or fetch the manifest again'
	});
}

function attributes(text: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	for (const match of text.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
		attrs[match[1]!] = decode(match[2] ?? match[3] ?? '');
	}
	return attrs;
}

/**
 * Parses an XML document into its root element. Comments and processing instructions are dropped.
 * A DOCTYPE is skipped whole and its entities are never expanded, so an external entity cannot
 * read a file or reach the network. The result says whether a DOCTYPE was present.
 */
export function parseXml(source: string): { root: XmlElement; doctype: boolean } {
	const document: XmlElement = { name: '#document', attrs: {}, text: '', children: [] };
	const stack: XmlElement[] = [document];
	let doctype = false;
	let i = 0;
	while (i < source.length) {
		const lt = source.indexOf('<', i);
		const end = lt < 0 ? source.length : lt;
		if (end > i) stack[stack.length - 1]!.text += decode(source.slice(i, end));
		if (lt < 0) break;
		if (source.startsWith('<!--', lt)) {
			const close = source.indexOf('-->', lt + 4);
			if (close < 0) malformed('unclosed comment');
			i = close + 3;
		} else if (source.startsWith('<![CDATA[', lt)) {
			const close = source.indexOf(']]>', lt + 9);
			if (close < 0) malformed('unclosed CDATA section');
			stack[stack.length - 1]!.text += source.slice(lt + 9, close);
			i = close + 3;
		} else if (source.startsWith('<?', lt)) {
			const close = source.indexOf('?>', lt + 2);
			if (close < 0) malformed('unclosed processing instruction');
			i = close + 2;
		} else if (source.startsWith('<!', lt)) {
			doctype = doctype || source.startsWith('<!DOCTYPE', lt);
			let depth = 0;
			let j = lt + 2;
			for (; j < source.length; j++) {
				const c = source[j];
				if (c === '[') depth++;
				else if (c === ']') depth--;
				else if (c === '>' && depth <= 0) break;
			}
			if (j >= source.length) malformed('unclosed declaration');
			i = j + 1;
		} else {
			const gt = source.indexOf('>', lt);
			if (gt < 0) malformed('unclosed tag');
			const body = source.slice(lt + 1, gt);
			if (body.startsWith('/')) {
				const name = body.slice(1).trim();
				const top = stack[stack.length - 1]!;
				if (stack.length < 2 || top.name !== name) malformed(`</${name}> does not close`);
				stack.pop();
			} else {
				const selfClosing = body.endsWith('/');
				const inner = selfClosing ? body.slice(0, -1) : body;
				const name = /^[^\s/]+/.exec(inner)?.[0];
				if (name === undefined) malformed('a tag has no name');
				const element: XmlElement = {
					name,
					attrs: attributes(inner.slice(name.length)),
					text: '',
					children: []
				};
				stack[stack.length - 1]!.children.push(element);
				if (!selfClosing) stack.push(element);
			}
			i = gt + 1;
		}
	}
	if (stack.length !== 1) malformed(`<${stack[stack.length - 1]!.name}> is not closed`);
	const root = document.children[0];
	if (root === undefined) malformed('there is no root element');
	return { root, doctype };
}

/** The first child with this name, or undefined. */
export function child(element: XmlElement, name: string): XmlElement | undefined {
	return element.children.find((c) => c.name === name);
}

/** The trimmed text of the first child with this name, or '' when there is none. */
export function childText(element: XmlElement, name: string): string {
	return child(element, name)?.text.trim() ?? '';
}

export const EXTENSION_TYPES = [
	'component',
	'module',
	'plugin',
	'template',
	'language',
	'package',
	'library',
	'file'
] as const;

/** An extension type Joomla's installer knows. */
export type ExtensionType = (typeof EXTENSION_TYPES)[number];

/** What a manifest says about an extension, plus the places Joomla's installer writes it. */
export interface JoomlaManifest {
	/** `extension` for Joomla 2.5 and later; `install` or `mosinstall` for older manifests. */
	root: string;
	type: string;
	name: string;
	element: string;
	version: string;
	/** The plugin group, or undefined for other types. */
	group?: string;
	client: 'site' | 'administrator';
	scriptfile?: string;
	updateServers: { name: string; type: string; url: string }[];
	/** The directories the installer writes, relative to the Joomla root. Empty for a package. */
	roots: string[];
	/** Differences from the current schema. The package still installs; these are for the report. */
	notes: string[];
}

/**
 * Reads a Joomla extension manifest. Legacy roots and versions are noted, not refused. A DOCTYPE is
 * noted too, because a manifest has no reason to carry one.
 *
 * @throws {BuildsmithError} `IntegrityMismatch` when the XML is not well-formed or has no
 *   extension root.
 */
export function parseJoomlaManifest(xml: string): JoomlaManifest {
	const { root, doctype } = parseXml(xml);
	const notes: string[] = [];
	if (!['extension', 'install', 'mosinstall'].includes(root.name)) {
		malformed(`the root is <${root.name}>, not an extension manifest`);
	}
	if (root.name !== 'extension') notes.push(`legacy root <${root.name}>`);
	const version = root.attrs.version ?? '';
	if (/^1\./.test(version)) notes.push(`legacy schema version ${version}`);
	if (doctype) notes.push('a DOCTYPE is present; its entities are not expanded');
	const type = root.attrs.type ?? '';
	if (!(EXTENSION_TYPES as readonly string[]).includes(type)) {
		notes.push(`unknown extension type "${type}"`);
	}
	const name = childText(root, 'name');
	if (name === '') notes.push('no name element');
	const element = elementOf(root, type, name);
	const servers = child(root, 'updateservers');
	const group = type === 'plugin' ? (root.attrs.group ?? '') : undefined;
	const client = root.attrs.client === 'administrator' ? 'administrator' : 'site';
	return {
		root: root.name,
		type,
		name,
		element,
		version: childText(root, 'version'),
		group,
		client,
		roots: declaredRoots(root) || installRootsOf(root, type, element, group, client),
		scriptfile: childText(root, 'scriptfile') || undefined,
		updateServers: (servers?.children ?? [])
			.filter((c) => c.name === 'server')
			.map((c) => ({
				name: c.attrs.name ?? '',
				type: c.attrs.type ?? '',
				url: c.text.trim()
			})),
		notes
	};
}

/**
 * The directories Joomla's installer writes an extension into, relative to the Joomla root. A
 * component gets a site root only when it declares site files, and an admin root only when it
 * declares an administration block. A package has none of its own: its children have theirs.
 */
/**
 * The element Joomla installs under: the element element, else the name a plugin or module file
 * declares, else the name.
 */
function elementOf(root: XmlElement, type: string, name: string): string {
	const declared = childText(root, 'element');
	if (declared) return declared;
	const attr = type === 'plugin' ? 'plugin' : type === 'module' ? 'module' : '';
	const file = attr ? child(root, 'files')?.children.find((f) => f.attrs[attr]) : undefined;
	return file?.attrs[attr] || name;
}

/**
 * The roots of a wrapper manifest, which installs the templates and plugins it declares through
 * its installer script; its own element is a temporary. Undefined for any other manifest.
 */
function declaredRoots(root: XmlElement): string[] | undefined {
	const templates = root.children
		.filter((c) => c.name === 'template' && c.attrs.name)
		.map((c) => `templates/${c.attrs.name}`);
	const plugins = (child(root, 'plugins')?.children ?? [])
		.filter((c) => c.name === 'plugin' && c.attrs.plugin)
		.map((c) => `plugins/${c.attrs.group ?? ''}/${c.attrs.plugin}`);
	const roots = [...templates, ...plugins];
	return roots.length > 0 ? roots : undefined;
}

function installRootsOf(
	root: XmlElement,
	type: string,
	element: string,
	group: string | undefined,
	client: 'site' | 'administrator'
): string[] {
	const admin = client === 'administrator' ? 'administrator/' : '';
	switch (type) {
		case 'component':
			return [
				...(child(root, 'files') ? [`components/${element}`] : []),
				...(child(root, 'administration') ? [`administrator/components/${element}`] : [])
			];
		case 'module':
			return [`${admin}modules/${element}`];
		case 'plugin':
			return [`plugins/${group ?? ''}/${element}`];
		case 'template':
			return [`${admin}templates/${element}`];
		case 'language':
			return [`${admin}language/${element}`];
		case 'library':
			return [`libraries/${element}`];
		default:
			return [];
	}
}

/** One release a Joomla update server offers. */
export interface UpdateEntry {
	version: string;
	url: string;
	/** Joomla major versions the release targets, as written: `5.*`, `*`, `4.4`. */
	targets: string[];
}

/** Reads an update server feed. Entries without a full ZIP download are skipped. */
export function parseUpdateFeed(xml: string): UpdateEntry[] {
	const { root } = parseXml(xml);
	if (root.name !== 'updates') malformed(`the feed root is <${root.name}>, not <updates>`);
	const entries: UpdateEntry[] = [];
	for (const update of root.children.filter((c) => c.name === 'update')) {
		const version = childText(update, 'version');
		const download = child(update, 'downloads')?.children.find(
			(d) => d.name === 'downloadurl' && d.attrs.type === 'full' && d.attrs.format === 'zip'
		);
		if (version === '' || download === undefined) continue;
		entries.push({
			version,
			url: download.text.trim(),
			targets: update.children
				.filter((c) => c.name === 'targetplatform' && c.attrs.name === 'joomla')
				.map((t) => t.attrs.version ?? '')
		});
	}
	return entries;
}

function compareVersions(a: string, b: string): number {
	const pa = a.split('.').map((p) => Number.parseInt(p, 10) || 0);
	const pb = b.split('.').map((p) => Number.parseInt(p, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/**
 * The newest entry that targets a Joomla major version. A target matches when its major equals the
 * version's major or is `*`.
 */
export function pickUpdate(
	entries: readonly UpdateEntry[],
	major: number
): UpdateEntry | undefined {
	const matches = entries.filter((entry) =>
		entry.targets.some((t) => t === '*' || t.split('.')[0] === String(major))
	);
	return matches.reduce<UpdateEntry | undefined>(
		(best, entry) =>
			best === undefined || compareVersions(entry.version, best.version) > 0 ? entry : best,
		undefined
	);
}
