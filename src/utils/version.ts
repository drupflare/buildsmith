/** A numeric Composer version and its supported stability suffix. */
export type ParsedVersion = { parts: number[]; stability: string };

/**
 * Parses a numeric Composer version with an optional alpha, beta, or RC suffix.
 *
 * @param raw - Version to parse.
 * @returns The parsed version, or `undefined` for unsupported syntax.
 * @since 1.0.0
 */
export function parseVersion(raw: string): ParsedVersion | undefined {
	const match = /^v?(\d+(?:\.\d+)*)(-(?:alpha|beta|rc)\d*)?$/i.exec(raw.trim());
	if (!match) return undefined;
	const parts = match[1]!.split('.').map(Number);
	if (parts.some((n) => !Number.isSafeInteger(n))) return undefined;
	return { parts, stability: (match[2] ?? '').toLowerCase() };
}

/**
 * Compares numeric components, stability, and prerelease number.
 *
 * @param a - First parsed version.
 * @param b - Second parsed version.
 * @returns A negative number, zero, or a positive number.
 * @since 1.0.0
 */
export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
	for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
		const left = a.parts[i] ?? 0;
		const right = b.parts[i] ?? 0;
		if (left !== right) return left < right ? -1 : 1;
	}
	const rank = (s: string) =>
		s.includes('alpha') ? 1 : s.includes('beta') ? 2 : s.includes('rc') ? 3 : 4;
	const left = rank(a.stability);
	const right = rank(b.stability);
	if (left !== right) return left < right ? -1 : 1;
	if (left < 4) {
		const n = BigInt(/\d+$/.exec(a.stability)?.[0] ?? 0);
		const m = BigInt(/\d+$/.exec(b.stability)?.[0] ?? 0);
		if (n !== m) return n < m ? -1 : 1;
	}
	return 0;
}
