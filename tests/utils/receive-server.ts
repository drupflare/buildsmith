/// <reference types="node" />
import { spawn, spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { encodePacket, flush, joinPackets } from '../../src/git/pktline';

/** Options for {@link startReceiveServer}. */
export interface ReceiveServerOptions {
	/** Runs before receive-pack handles a POST, to move the branch under the client. */
	beforePost?: () => void;
	/** Destroys the socket after receive-pack finishes, so the client never reads the report. */
	dropAfterProcessing?: boolean;
}

/** A running local smart HTTP server. */
export interface ReceiveServer {
	/** Base URL, for example `http://127.0.0.1:41234`. */
	readonly url: string;
	/** Receive-pack POST requests received so far. */
	readonly posts: number;
	close(): Promise<void>;
}

type Service = 'git-receive-pack' | 'git-upload-pack';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/**
 * Serves smart HTTP for a bare repository by running `git receive-pack` and `git upload-pack` for
 * each request. The `Git-Protocol` request header is passed on as `GIT_PROTOCOL`, so protocol v2
 * fetches work. Paths are matched by suffix, so a test can point a remote at it under any name.
 */
export function startReceiveServer(
	bare: string,
	options: ReceiveServerOptions = {}
): Promise<ReceiveServer> {
	let posts = 0;

	const advertise = (service: Service, req: IncomingMessage, res: ServerResponse) => {
		const protocol = protocolOf(req);
		const refs = spawnSync(
			'git',
			[service.slice(4), '--stateless-rpc', '--advertise-refs', bare],
			{ env: { ...env, GIT_PROTOCOL: protocol } }
		);
		const banner = protocol.includes('version=2')
			? Buffer.alloc(0)
			: Buffer.from(joinPackets([encodePacket(`# service=${service}\n`), flush]));
		res.writeHead(200, { 'content-type': `application/x-${service}-advertisement` });
		res.end(Buffer.concat([banner, refs.stdout]));
	};

	const run = async (
		service: Service,
		req: IncomingMessage,
		res: ServerResponse
	): Promise<void> => {
		const input = await readBody(req);
		if (service === 'git-receive-pack') {
			posts++;
			options.beforePost?.();
		}
		const protocol = protocolOf(req);
		const child = spawn('git', [service.slice(4), '--stateless-rpc', bare], {
			env: { ...env, GIT_PROTOCOL: protocol }
		});
		const out: Buffer[] = [];
		child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
		child.stdin.end(input);
		await new Promise<void>((resolve) => child.on('close', () => resolve()));
		if (service === 'git-receive-pack' && options.dropAfterProcessing) {
			req.socket.destroy();
			return;
		}
		res.writeHead(200, { 'content-type': `application/x-${service}-result` });
		res.end(Buffer.concat(out));
	};

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? '/', 'http://local');
		if (req.method === 'GET' && url.pathname.endsWith('/info/refs')) {
			const service = url.searchParams.get('service');
			if (service === 'git-receive-pack' || service === 'git-upload-pack')
				return advertise(service, req, res);
		}
		if (req.method === 'POST' && url.pathname.endsWith('/git-receive-pack'))
			return void run('git-receive-pack', req, res);
		if (req.method === 'POST' && url.pathname.endsWith('/git-upload-pack'))
			return void run('git-upload-pack', req, res);
		res.writeHead(404);
		res.end();
	});

	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				url: `http://127.0.0.1:${port}`,
				get posts() {
					return posts;
				},
				close: () => new Promise<void>((done) => server.close(() => done()))
			});
		});
	});
}

/** The `Git-Protocol` header as one string; Node types a repeated header as an array. */
function protocolOf(req: IncomingMessage): string {
	return String(req.headers['git-protocol'] ?? '');
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}
