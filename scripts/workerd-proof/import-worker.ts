// a worker that inspects and imports an upload held in r2, one step per request, with the state
// kept in durable object storage between steps. import-stretch.ts drives it

import { createDoBlobStore, createDoTreeStore } from '../../src/hosts/cloudflare/do';
import { importArchive, type ImportState } from '../../src/project/import';
import { inspectArchive, type ArchiveSource, type InspectState } from '../../src/project/inspect';

interface Env {
	IMPORTER: DurableObjectNamespace;
	BUCKET: R2Bucket;
	/** Set on a deployed run, so a stranger cannot use it. */
	TOKEN?: string;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const query = (name: string) => url.searchParams.get(name)!;
		if (url.pathname === '/health') return new Response('ok');
		if (env.TOKEN && query('token') !== env.TOKEN) {
			return new Response('forbidden', { status: 403 });
		}
		// an upload goes in parts, since a request body is capped
		if (url.pathname === '/mpu/create') {
			const upload = await env.BUCKET.createMultipartUpload(query('key'));
			return new Response(upload.uploadId);
		}
		if (url.pathname === '/mpu/part') {
			const upload = env.BUCKET.resumeMultipartUpload(query('key'), query('upload'));
			return Response.json(await upload.uploadPart(Number(query('part')), request.body!));
		}
		if (url.pathname === '/mpu/complete') {
			const upload = env.BUCKET.resumeMultipartUpload(query('key'), query('upload'));
			await upload.complete(await request.json());
			return new Response('stored');
		}
		if (url.pathname === '/purge') {
			const listed = await env.BUCKET.list({ limit: 1000 });
			if (listed.objects.length) {
				await env.BUCKET.delete(listed.objects.map((object) => object.key));
			}
			return Response.json({ deleted: listed.objects.length, more: listed.truncated });
		}
		try {
			return await env.IMPORTER.get(env.IMPORTER.idFromName(query('cell'))).fetch(request);
		} catch (error) {
			// an object killed for memory or cpu throws here
			return Response.json({ killed: String((error as Error).message ?? error) });
		}
	}
};

export class ImportObject {
	constructor(
		private readonly ctx: DurableObjectState,
		private readonly env: Env
	) {}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === '/drop') {
			await this.ctx.storage.deleteAll();
			return Response.json({ dropped: true });
		}
		try {
			return Response.json(await this.step(url));
		} catch (error) {
			const failure = error as Error & { code?: string };
			return Response.json({ error: `${failure.code ?? ''} ${failure.message ?? error}` });
		}
	}

	private async step(url: URL): Promise<unknown> {
		const path = url.pathname;
		const key = url.searchParams.get('key')!;
		const number = (name: string) =>
			url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined;
		const stepBytes = number('stepBytes');
		const stepFiles = number('stepFiles');
		const discard = url.searchParams.get('sink') === 'discard';
		const bucket = this.env.BUCKET;
		const { size } = (await bucket.head(key))!;
		let reads = 0;
		const source: ArchiveSource = {
			size,
			read: async (offset, length) => {
				reads++;
				return (await bucket.get(key, { range: { offset, length } }))!.body;
			}
		};
		const blobs = createDoBlobStore(this.ctx.storage.sql);
		const trees = createDoTreeStore(this.ctx.storage.sql);
		const state = await this.ctx.storage.get(path);

		if (path === '/inspect') {
			const result = await inspectArchive(
				source,
				{ blobs },
				{
					...(state ? { from: state as InspectState } : {}),
					...(stepBytes ? { stepBytes } : {})
				}
			);
			if (!result.done) await this.ctx.storage.put(path, result.state);
			return result.done
				? { done: true, entries: result.report.entries, bytes: result.report.bytes, reads }
				: { done: false, read: result.read, total: result.total, reads };
		}
		let sunk = 0;
		let sunkBytes = 0;
		const result = await importArchive(
			source,
			{ blobs, trees },
			{
				...(state ? { from: state as ImportState } : {}),
				...(stepBytes ? { stepBytes } : {}),
				...(stepFiles ? { stepFiles } : {}),
				divert: ({ path: name, size: bytes }) =>
					name.includes('/sites/default/files/')
						? async (body) => {
								sunk++;
								sunkBytes += bytes;
								if (discard) {
									await body.pipeTo(new WritableStream());
									return;
								}
								const fixed = new FixedLengthStream(bytes);
								await Promise.all([
									body.pipeTo(fixed.writable),
									bucket.put(
										`sunk/${url.searchParams.get('cell')}/${name}`,
										fixed.readable
									)
								]);
							}
						: undefined
			}
		);
		if (!result.done) {
			await this.ctx.storage.put(path, result.state);
			return { done: false, read: result.read, total: result.total, reads, sunk, sunkBytes };
		}
		return {
			done: true,
			files: result.files,
			diverted: result.diverted,
			reads,
			sunk,
			sunkBytes,
			databaseBytes: this.ctx.storage.sql.databaseSize
		};
	}
}
