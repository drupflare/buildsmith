import { normalizePythonName } from '@drupflare/buildsmith/pip';
import { expect, it } from 'vitest';

it('normalizes Python distribution names and rejects invalid names', () => {
	expect(normalizePythonName('Django_REST.Framework')).toBe('django-rest-framework');
	expect(() => normalizePythonName('../foo')).toThrow(TypeError);
});
