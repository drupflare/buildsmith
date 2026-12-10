/**
 * Computes the SHA-256 digest of bytes or UTF-8 text.
 *
 * @param input - Bytes or text to hash.
 * @returns The digest as lowercase hexadecimal.
 * @since 1.0.0
 */
export async function sha256(input: string | Uint8Array): Promise<string> {
	const bytes =
		typeof input === 'string' ? new TextEncoder().encode(input) : Uint8Array.from(input);
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
