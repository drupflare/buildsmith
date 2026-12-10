import { pushGitObjects } from '@drupflare/buildsmith/git';
import { describe, expect, it, vi } from 'vitest';

const old = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const ref = 'refs/heads/main';
const encoder = new TextEncoder();
const pkt = (line: string) =>
	(encoder.encode(line).length + 4).toString(16).padStart(4, '0') + line;
const commit = encoder.encode(
	`tree ${tree}\nparent ${old}\nauthor A <a@example.com> 1 +0000\ncommitter A <a@example.com> 1 +0000\n\nmessage\n`
);
const options = {
	remote: 'https://example.com/project.git',
	ref,
	expectedHead: old,
	objects: [{ type: 'commit' as const, data: commit }],
	maxBytes: 1024 * 1024,
	token: 'repo-token',
	allowRemote: () => true
};

describe('Git receive-pack', () => {
	it('pushes a packed direct descendant and verifies server status', async () => {
		const advertisement =
			pkt('# service=git-receive-pack\n') +
			'0000' +
			pkt(`${old} ${ref}\0report-status delete-refs\n`) +
			'0000';
		const report = pkt('unpack ok\n') + pkt(`ok ${ref}\n`) + '0000';
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(new Response(advertisement))
			.mockResolvedValueOnce(new Response(report));
		const id = await pushGitObjects({ ...options, fetch: fetcher });
		expect(id).toBe('5d2647b577edcac1b896696f5a30e72d32c52cda');
		expect(fetcher.mock.calls[0]![0]).toBe(
			'https://example.com/project.git/info/refs?service=git-receive-pack'
		);
		expect(fetcher.mock.calls[1]![1]).toMatchObject({
			method: 'POST',
			redirect: 'error',
			headers: { authorization: 'Bearer repo-token' }
		});
		const payload = fetcher.mock.calls[1]![1]!.body as Uint8Array;
		const commandLength = parseInt(new TextDecoder().decode(payload.subarray(0, 4)), 16);
		expect(new TextDecoder().decode(payload.subarray(4, commandLength))).toBe(
			`${old} ${id} ${ref}\0report-status\n`
		);
		expect(new TextDecoder().decode(payload.subarray(commandLength, commandLength + 8))).toBe(
			'0000PACK'
		);
		const pack = payload.subarray(commandLength + 4);
		expect(new DataView(pack.buffer, pack.byteOffset).getUint32(8)).toBe(1);
		let position = 12;
		while (pack[position++]! & 0x80) {}
		const inflated = await new Response(
			new Blob([Uint8Array.from(pack.subarray(position, -20))])
				.stream()
				.pipeThrough(new DecompressionStream('deflate'))
		).arrayBuffer();
		expect([...new Uint8Array(inflated)]).toEqual([...commit]);
		expect([
			...new Uint8Array(
				await crypto.subtle.digest('SHA-1', Uint8Array.from(pack.subarray(0, -20)))
			)
		]).toEqual([...pack.subarray(-20)]);
	});

	it('does not push a stale head or a non-descendant', async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				new Response(pkt(`${'c'.repeat(40)} ${ref}\0report-status\n`) + '0000')
			);
		await expect(pushGitObjects({ ...options, fetch: fetcher })).rejects.toThrow(
			'head has changed'
		);
		expect(fetcher).toHaveBeenCalledTimes(1);
		await expect(
			pushGitObjects({
				...options,
				objects: [
					{
						type: 'commit',
						data: encoder.encode(`tree ${tree}\nparent ${'c'.repeat(40)}\n\nmessage`)
					}
				],
				fetch: fetcher
			})
		).rejects.toThrow('direct child');
		await expect(
			pushGitObjects({ ...options, allowRemote: () => false, fetch: fetcher })
		).rejects.toThrow('host policy');
	});

	it('surfaces rejected and incomplete receive-pack reports', async () => {
		const advertisement = pkt(`${old} ${ref}\0report-status\n`) + '0000';
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(new Response(advertisement))
			.mockResolvedValueOnce(
				new Response(pkt('unpack ok\n') + pkt(`ng ${ref} protected\n`) + '0000')
			);
		await expect(pushGitObjects({ ...options, fetch: fetcher })).rejects.toThrow('rejected');
	});
});
