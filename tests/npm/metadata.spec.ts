import { npmMetadataUrl } from '@drupflare/buildsmith/npm';
import { expect, it } from 'vitest';

it('builds npm metadata URLs for scoped and unscoped packages', () => {
	expect(npmMetadataUrl('jquery')).toBe('https://registry.npmjs.org/jquery');
	expect(npmMetadataUrl('@scope/name')).toBe('https://registry.npmjs.org/%40scope%2Fname');
	expect(() => npmMetadataUrl('../name')).toThrow(TypeError);
});
