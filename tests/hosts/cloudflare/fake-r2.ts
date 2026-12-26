import type { R2BucketLike } from '../../../src/hosts/cloudflare/r2';

/** An R2 bucket in memory. `objects` exposes the keys so a test can check the layout. */
export function fakeR2Bucket(): R2BucketLike & { objects: Map<string, Uint8Array> } {
	const objects = new Map<string, Uint8Array>();
	return {
		objects,
		async head(key) {
			const bytes = objects.get(key);
			return bytes ? { size: bytes.byteLength } : null;
		},
		async get(key, options) {
			const bytes = objects.get(key);
			if (!bytes) return null;
			const range = options?.range;
			const part = range ? bytes.subarray(range.offset, range.offset + range.length) : bytes;
			return {
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(part);
						controller.close();
					}
				})
			};
		},
		async put(key, value) {
			objects.set(key, new Uint8Array(value));
		},
		async delete(key) {
			objects.delete(key);
		}
	};
}
