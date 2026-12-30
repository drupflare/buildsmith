import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync(
	join(import.meta.dirname, '../../.github/workflows/interpreter.yml'),
	'utf8'
);

describe('the interpreter pin workflow', () => {
	// the pin is only worth reading if the bytes under it came from phasm's own build
	it('verifies provenance after the download and before anything proposes the pin', () => {
		const at = (text: string) => workflow.indexOf(text);
		expect(at('gh attestation verify')).toBeGreaterThan(at('scripts/interp/repin.ts'));
		expect(at('peter-evans/create-pull-request')).toBeGreaterThan(at('gh attestation verify'));
	});

	// a push made with the default token starts no workflow, and the pin needs the gate to run
	it('pushes the pin branch so that CI runs on it', () => {
		const ci = readFileSync(
			join(import.meta.dirname, '../../.github/workflows/build.yml'),
			'utf8'
		);
		expect(workflow).toContain('branch: interp/phasm');
		expect(workflow).toContain('branch-token: ${{ secrets.PHASM_TOKEN || github.token }}');
		expect(ci).toMatch(/push:\n\s+branches: \[[^\]]*interp\/\*/);
	});

	it('takes the release from either trigger', () => {
		expect(workflow).toContain('github.event.client_payload.tag || inputs.release');
	});
});
