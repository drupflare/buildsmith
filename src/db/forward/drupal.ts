import { sameRow, type ForwardRow, type ForwardRules, type ForwardValue } from './capture';

// php serialize() over a binary string, one char a byte, so lengths are string lengths
type Php = null | boolean | number | string | Map<number | string, Php>;

function parse(text: string): Php {
	let at = 0;
	const until = (mark: string) => {
		const end = text.indexOf(mark, at);
		if (end < 0) throw new Error('cut short');
		const part = text.slice(at, end);
		at = end + mark.length;
		return part;
	};
	const value = (): Php => {
		const type = text[at];
		at += 2;
		if (type === 'i') return Number(until(';'));
		if (type === 'b') return until(';') === '1';
		if (type === 's') {
			const length = Number(until(':"'));
			const part = text.slice(at, at + length);
			at += length + 2;
			return part;
		}
		if (type === 'a') {
			const size = Number(until(':{'));
			const out = new Map<number | string, Php>();
			for (let i = 0; i < size; i++) out.set(value() as number | string, value());
			at++;
			return out;
		}
		if (type === 'N') return null;
		throw new Error(`type ${type}`);
	};
	const out = value();
	// only what writes back byte for byte may be rewritten
	if (dump(out) !== text) throw new Error('not a value this can write back');
	return out;
}

function dump(value: Php): string {
	if (value === null) return 'N;';
	if (typeof value === 'boolean') return `b:${value ? 1 : 0};`;
	if (typeof value === 'number') return `i:${value};`;
	if (typeof value === 'string') return `s:${value.length}:"${value}";`;
	let body = '';
	for (const [key, item] of value) body += dump(key) + dump(item);
	return `a:${value.size}:{${body}}`;
}

type PhpArray = Map<number | string, Php>;

const same = (a: Php | undefined, b: Php | undefined) =>
	a === undefined || b === undefined ? a === b : dump(a) === dump(b);

const keeps = (base: PhpArray, of: PhpArray) =>
	[...base].every(([key, value]) => same(value, of.get(key)));

/** `current` plus the keys `lane` added to `base`; null when either side did more than add */
function addedKeys(base: PhpArray, current: PhpArray, lane: PhpArray): PhpArray | null {
	if (!keeps(base, current) || !keeps(base, lane)) return null;
	const out = new Map(current);
	for (const [key, value] of lane) {
		if (base.has(key)) continue;
		if (current.has(key)) return null;
		out.set(key, value);
	}
	return out;
}

// module_config_sort(): by sign, then absolute weight, then name
const sortKey = (name: number | string, weight: number) =>
	`${weight >= 0 ? 1 : 0}${String(Math.abs(weight)).padStart(19, '0')}${name}`;

const byWeight = (modules: PhpArray): PhpArray =>
	new Map(
		[...modules].sort(([a, x], [b, y]) =>
			sortKey(a, x as number) < sortKey(b, y as number) ? -1 : 1
		)
	);

/** `core.extension` after two batches of installs, as installing them in turn would write it */
function mergeExtension(base: Php, current: Php, lane: Php): Php | null {
	if (!(base instanceof Map && current instanceof Map && lane instanceof Map)) return null;
	const out = new Map(current);
	for (const key of new Set([...base.keys(), ...lane.keys()])) {
		if (key === 'module' || key === 'theme') {
			const [was, is, ours] = [base.get(key), current.get(key), lane.get(key)];
			if (!(was instanceof Map && is instanceof Map && ours instanceof Map)) return null;
			const merged = addedKeys(was, is, ours);
			if (merged === null) return null;
			out.set(key, key === 'module' ? byWeight(merged) : merged);
		} else if (!same(base.get(key), lane.get(key))) return null;
	}
	return out;
}

/** a list both sides only appended to, such as the post updates already run */
function mergeList(base: Php, current: Php, lane: Php): Php | null {
	if (!(base instanceof Map && current instanceof Map && lane instanceof Map)) return null;
	const [was, is, ours] = [base, current, lane].map((list) => [...list.values()] as string[]);
	const starts = (list: string[]) => was!.every((item, i) => list[i] === item);
	const added = ours!.slice(was!.length);
	if (!starts(is!) || !starts(ours!) || added.some((item) => is!.includes(item))) return null;
	return new Map([...is!, ...added].map((item, i) => [i, item]));
}

function mergeData(
	rows: [ForwardRow, ForwardRow, ForwardRow],
	column: string,
	merge: (base: Php, current: Php, lane: Php) => Php | null
): ForwardRow | null {
	const read = (value: ForwardValue | undefined) => {
		const bytes =
			value instanceof ArrayBuffer
				? new Uint8Array(value)
				: new TextEncoder().encode(value as string);
		let text = '';
		for (const byte of bytes) text += String.fromCharCode(byte);
		return parse(text);
	};
	const [base, current, lane] = rows;
	try {
		const merged = merge(read(base[column]), read(current[column]), read(lane[column]));
		if (merged === null) return null;
		const bytes = Uint8Array.from(dump(merged), (char) => char.charCodeAt(0));
		// written back in the type the column held
		const data =
			current[column] instanceof ArrayBuffer ? bytes.buffer : new TextDecoder().decode(bytes);
		return { ...current, [column]: data };
	} catch {
		return null;
	}
}

const ROUTER_STATE = new Set([
	// the drupflare module writes this one on every router rebuild
	'drupflare.router_fingerprint',
	'router.path_roots',
	'routing.menu_masks.router',
	'views.view_route_names'
]);

/**
 * Drupal's tables, for {@link startCapture}, {@link collectWrites} and {@link applyWrites}.
 * `core.extension`, the list of post updates already run, the config entity key stores and the
 * cache tag counters are merged, and a row both sides left the same is kept. Caches, expirable values, the router and the rows
 * Drupal regenerates with them are not sent, so the primary has to rebuild the router after an
 * apply. Any other row both sides changed is a conflict.
 */
export const DRUPAL_FORWARD_RULES: ForwardRules = {
	skip: (table) => table === 'semaphore' || table === 'router' || table === 'key_value_expire',
	derived: (table) => table.startsWith('cache_'),
	// the cfw_ tables are the host's and the driver's own, outside packed storage
	native: (table) => table.startsWith('cfw_'),
	// the container compile rewrites the hook lists, the router rebuild the three state rows
	rebuilt: (table, row) =>
		table === 'key_value' &&
		(row.collection === 'hook_data' ||
			(row.collection === 'state' && ROUTER_STATE.has(row.name as string))),
	rebuild: ['router'],
	counters: { sequences: 'value' },
	merge(table, base, current, lane) {
		if (table === 'cachetags') {
			// each side's invalidations add up
			const count = (row: ForwardRow | null) => Number(row?.invalidations ?? 0);
			return { ...current, invalidations: count(current) + count(lane) - count(base) };
		}
		if (table === 'config' && current.collection === '' && current.name === 'core.extension') {
			return base && mergeData([base, current, lane], 'data', mergeExtension);
		}
		// post updates already run, and the lists of config entity names drupal keeps by lookup key
		if (
			base &&
			table === 'key_value' &&
			((current.collection === 'post_update' && current.name === 'existing_updates') ||
				String(current.collection).startsWith('config.entity.key_store.'))
		) {
			return mergeData([base, current, lane], 'value', mergeList);
		}
		return sameRow(current, lane) ? current : null;
	}
};
