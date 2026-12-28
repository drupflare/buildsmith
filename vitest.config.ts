import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vitest/config';

// durabledb imports its engine as a module, which only workerd resolves on its own
const wasmModule: Plugin = {
	name: 'wasm-module',
	enforce: 'pre',
	load(id) {
		if (!id.endsWith('.wasm')) return null;
		const bytes = readFileSync(id).toString('base64');
		return `export default new WebAssembly.Module(Buffer.from('${bytes}', 'base64'));`;
	}
};

export default defineConfig({
	plugins: [wasmModule],
	test: {
		server: { deps: { inline: [/@drupflare\/(durabledb|cartridge)/] } },
		name: 'unit',
		environment: 'node',
		include: ['tests/**/*.spec.ts'],
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json', 'lcov', 'clover'],
			reportsDirectory: './coverage',
			include: ['src/**'],
			exclude: ['tests/**', '**/*.d.ts']
		}
	}
});
