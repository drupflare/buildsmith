import { appPack } from '../../apps/pack';
import type { BakeInput, BakedFile } from '../../bake/types';

/**
 * The application tree as packed, `vendor/` included. The config, route and view caches are left to
 * run time: `artisan optimize` needs the PHP interpreter, and none runs at bake time.
 */
export function laravelPack(input: BakeInput): Promise<BakedFile[]> {
	return appPack(input, 'laravel/pf/core');
}
