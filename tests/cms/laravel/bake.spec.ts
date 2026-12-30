import { describe, expect, it } from 'vitest';
import { packMember } from '../../../src/bake/pack';
import { laravelPack } from '../../../src/cms/laravel/bake';
import { createMemoryHost } from '../../../src/hosts/memory';
import { makeTree } from '../../utils/tree';

describe('laravelPack', () => {
	it('packs the stock tree with vendor/ and leaves out the env file, caches and logs', async () => {
		const host = createMemoryHost();
		const front = '<?php\n// front controller\n';
		const { manifest } = await makeTree(host, {
			artisan: '#!/usr/bin/env php\n<?php',
			'composer.json': '{}',
			'public/index.php': front,
			'vendor/autoload.php': '<?php\n',
			'bootstrap/app.php': '<?php\n',
			'bootstrap/cache/config.php': '<?php return ["key" => "secret"];',
			'storage/logs/laravel.log': 'a log line',
			'.env': 'APP_KEY=base64:secret'
		});
		const [bin, json] = await laravelPack({ tree: manifest, blobs: host.blobs });
		expect([bin?.path, json?.path]).toEqual([
			'laravel/pf/core.pf.bin',
			'laravel/pf/core.pf.json'
		]);
		const index = JSON.parse(new TextDecoder().decode(json!.bytes));
		expect(index.map((e: { p: string }) => e.p)).toEqual([
			'artisan',
			'bootstrap/app.php',
			'composer.json',
			'public/index.php',
			'vendor/autoload.php'
		]);
		const member = await packMember(index, bin!.bytes, 'public/index.php');
		expect(new TextDecoder().decode(member!)).toBe(front);
	});
});
