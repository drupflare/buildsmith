import { BuildsmithError } from '../core/errors';

/** every framework Buildsmith can build */
export const FRAMEWORKS = ['drupal', 'wordpress', 'joomla', 'laravel', 'symfony', 'phpbb'] as const;

/** one of {@link FRAMEWORKS} */
export type Framework = (typeof FRAMEWORKS)[number];

/** whether a value names a framework Buildsmith can build */
export function isFramework(value: unknown): value is Framework {
	return (FRAMEWORKS as readonly unknown[]).includes(value);
}

/**
 * The value as a framework name.
 *
 * @throws {BuildsmithError} UnsupportedFeature for anything else, including an empty value.
 */
export function requireFramework(value: unknown): Framework {
	if (isFramework(value)) return value;
	throw new BuildsmithError('UnsupportedFeature', `unknown framework ${JSON.stringify(value)}`, {
		remedy: `use one of ${FRAMEWORKS.join(', ')}`
	});
}
