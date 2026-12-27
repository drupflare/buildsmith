import { BuildsmithError } from '../core/errors';
import type { CredentialLease, CredentialProvider } from '../core/types';

type Json = Record<string, unknown>;

const TOKEN_SECTIONS = new Set(['bearer', 'github-oauth', 'gitlab-token', 'gitlab-oauth']);
const SECTIONS = new Set(['http-basic', ...TOKEN_SECTIONS]);

/**
 * Reads a composer auth.json, or the parsed COMPOSER_AUTH content, as a credential provider. A
 * host it names gets its own credential and no other host does. Any other host asks `fallback`.
 * Unknown sections and malformed entries throw now, so a missing credential does not surface
 * later as a 401.
 */
export function composerCredentials(
	auth: unknown,
	fallback?: CredentialProvider
): CredentialProvider {
	const leases = leasesOf(auth);
	return {
		async lease(scope) {
			const own = scope.purpose === 'read' ? leases.get(scope.host.toLowerCase()) : undefined;
			if (own) return own;
			return fallback ? fallback.lease(scope) : null;
		}
	};
}

function leasesOf(auth: unknown): Map<string, CredentialLease> {
	if (!isObject(auth)) throw refuse('auth.json must be a JSON object');
	const leases = new Map<string, CredentialLease>();
	for (const [section, entries] of Object.entries(auth)) {
		if (!SECTIONS.has(section)) throw refuse(`auth.json section ${section} is not supported`);
		if (!isObject(entries)) throw refuse(`auth.json ${section} must map hosts to credentials`);
		for (const [host, value] of Object.entries(entries)) {
			const key = host.toLowerCase();
			if (leases.has(key)) throw refuse(`auth.json has two credentials for ${host}`);
			leases.set(key, leaseOf(section, host, value));
		}
	}
	return leases;
}

function leaseOf(section: string, host: string, value: unknown): CredentialLease {
	if (section === 'http-basic') {
		if (
			!isObject(value) ||
			typeof value.username !== 'string' ||
			typeof value.password !== 'string'
		) {
			throw refuse(`auth.json http-basic for ${host} needs a username and a password`);
		}
		return { scheme: 'basic', value: `${value.username}:${value.password}` };
	}
	if (section === 'gitlab-token' && isObject(value)) {
		if (typeof value.username !== 'string' || typeof value.token !== 'string') {
			throw refuse(`auth.json gitlab-token for ${host} needs a username and a token`);
		}
		return { scheme: 'basic', value: `${value.username}:${value.token}` };
	}
	if (!TOKEN_SECTIONS.has(section) || typeof value !== 'string' || value === '') {
		throw refuse(`auth.json ${section} for ${host} needs a token`);
	}
	if (section === 'github-oauth') return { scheme: 'basic', value: `x-oauth-basic:${value}` };
	return { scheme: 'bearer', value };
}

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refuse(message: string): BuildsmithError {
	return new BuildsmithError('PolicyDenied', message, {
		stage: 'resolve',
		remedy: 'fix the credential in auth.json or COMPOSER_AUTH; values are never echoed'
	});
}
