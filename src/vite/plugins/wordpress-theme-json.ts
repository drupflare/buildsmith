import type { ThemeVars } from './tailwind';

type Json = Record<string, unknown>;

/** `primary-50` becomes `Primary (50)`, `black` becomes `Black`. */
function nameOf(slug: string): string {
	const words = slug.split('-');
	const last = words[words.length - 1] as string;
	const head = words.slice(0, /^\d+$/.test(last) ? -1 : undefined);
	const label = head.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
	return /^\d+$/.test(last) ? `${label} (${last})` : label;
}

/** A length in rem for ordering sizes; anything else sorts as 0, which keeps declaration order. */
function rem(value: string): number {
	const size = value.trim().toLowerCase();
	if (size.endsWith('px')) return parseFloat(size) / 16;
	return size.endsWith('em') ? parseFloat(size) : 0;
}

/** A radius by its first value; one that is not a length sorts last. */
function radius(value: string): number {
	const first = value.trim().split(/\s+/)[0] as string;
	const size = rem(first);
	return size === 0 && parseFloat(first) !== 0 ? Number.MAX_VALUE : size;
}

/** The theme's own entries first, then Tailwind's that do not repeat a slug. */
function merge(own: unknown, added: Json[]): Json[] {
	const seen = new Set<unknown>();
	return [...((own as Json[] | undefined) ?? []), ...added].filter(
		(entry) => !seen.has(entry.slug) && seen.add(entry.slug) !== undefined
	);
}

/** Which of Tailwind's groups the config keeps out of theme.json. */
export interface ThemeJsonOff {
	disableTailwindColors?: unknown;
	disableTailwindFonts?: unknown;
	disableTailwindFontSizes?: unknown;
	disableTailwindBorderRadius?: unknown;
}

/** Collapses the line breaks Tailwind keeps in a multi-line value and drops leading zeros (`.75rem`). */
function minimal(value: string): string {
	return value.replace(/\s+/g, ' ').replace(/(^|[\s(,])0\./g, '$1.');
}

/**
 * The theme.json that `@roots/vite-plugin` 2.2 writes next to the built assets: the project's
 * `theme.json` with palette, font families, font sizes and radii from Tailwind's theme added to its
 * own. A group the config disables is left as the project wrote it.
 */
export function themeJson(base: Json, vars: ThemeVars, off: ThemeJsonOff = {}): Json {
	const { __preprocessed__: _drop, ...rest } = base;
	const settings: Json = { ...((rest.settings as Json | undefined) ?? {}) };
	const color = settings.color as Json | undefined;
	const typography = (settings.typography as Json | undefined) ?? {};
	const border = settings.border as Json | undefined;

	if (!off.disableTailwindColors) {
		settings.color = {
			...color,
			palette: merge(
				color?.palette,
				vars.color.map(([slug, value]) => ({
					name: nameOf(slug),
					slug,
					color: minimal(value)
				}))
			)
		};
	}
	const families = vars.font.map(([slug, value]) => ({
		name: slug,
		slug,
		fontFamily: minimal(value).replace(/["']/g, '')
	}));
	const sizes = vars.text.map(([slug, value]) => ({ name: slug, slug, size: minimal(value) }));
	settings.typography = {
		...typography,
		defaultFontSizes: typography.defaultFontSizes ?? false,
		customFontSize: typography.customFontSize ?? false,
		...(off.disableTailwindFonts
			? {}
			: { fontFamilies: merge(typography.fontFamilies, families) }),
		...(off.disableTailwindFontSizes
			? {}
			: {
					fontSizes: merge(typography.fontSizes, sizes).sort(
						(a, b) => rem(String(a.size)) - rem(String(b.size))
					)
				})
	};
	if (!off.disableTailwindBorderRadius) {
		const radii = merge(
			border?.radiusSizes,
			vars.radius.map(([slug, value]) => ({ name: slug, slug, size: minimal(value) }))
		).sort((a, b) => radius(String(a.size)) - radius(String(b.size)));
		if (radii.length > 0) {
			settings.border = { ...border, radius: border?.radius ?? true, radiusSizes: radii };
		}
	}

	return { __processed__: 'This file was generated using Vite', ...rest, settings };
}
