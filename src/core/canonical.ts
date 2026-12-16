import { digestOf, type Digest } from './hash';
import { PLAN_SCHEMA, type Plan } from './types';

/**
 * Encodes a value as canonical JSON: object keys sorted by code unit, no whitespace, undefined
 * dropped. The same value always gives the same bytes, so a digest of it is stable across hosts.
 */
export function canonicalJson(value: unknown): string {
	if (value === null) return 'null';
	switch (typeof value) {
		case 'string':
			return JSON.stringify(value);
		case 'number':
			if (!Number.isFinite(value)) throw new TypeError('Cannot encode a non-finite number');
			return JSON.stringify(value);
		case 'boolean':
			return value ? 'true' : 'false';
		case 'object': {
			if (Array.isArray(value)) {
				return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
			}
			const record = value as Record<string, unknown>;
			const parts: string[] = [];
			for (const key of Object.keys(record).sort()) {
				if (record[key] === undefined) continue;
				parts.push(`${JSON.stringify(key)}:${canonicalJson(record[key])}`);
			}
			return `{${parts.join(',')}}`;
		}
		default:
			throw new TypeError(`Cannot encode a ${typeof value}`);
	}
}

/** The digest of a value's canonical JSON. */
export function canonicalDigest(value: unknown): Digest {
	return digestOf('sha256', new TextEncoder().encode(canonicalJson(value)));
}

/** Fills in a plan's digest from everything else in it. */
export function sealPlan(plan: Omit<Plan, 'digest' | 'schema'>): Plan {
	const body = { ...plan, schema: PLAN_SCHEMA } as const;
	return { ...body, digest: canonicalDigest(body) };
}

/** Whether a plan's digest matches its content. */
export function verifyPlan(plan: Plan): boolean {
	const { digest, ...body } = plan;
	return canonicalDigest(body) === digest;
}
