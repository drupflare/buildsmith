import { BuildsmithError } from '../core/errors';
import type { BootPlan, PhpSession } from '../php/runner';
import { type PhpWasmHost, type PhpWasmOptions, phpWasmInterpreter } from '../php/wasm';
import type { BootCapture, HandleRecord, StreamRecord } from './image';

/** The emscripten FS surface capture and replay touch. */
export interface StreamFS {
	streams: Array<{
		fd: number;
		path: string;
		flags: number;
		position: number;
		seekable?: boolean;
		node?: { id?: number; mode: number } | null;
	} | null>;
	open(
		path: string,
		flags: number | string
	): { fd: number; path: string; flags: number; position: number };
	isDir(mode: number): boolean;
}

/** The `Module.targets` surface capture and replay touch. `id` is written on replay. */
export interface HandleIndex {
	byObject: { set(key: object, id: number): unknown };
	byInteger: {
		set(id: number, value: object): unknown;
		[Symbol.iterator](): Iterator<[number, object]>;
	};
	id: number;
}

/** The name of the global object, which is not a key of the module. */
export const GLOBAL_HANDLE_NAME = '@globalThis';

/** Every open descriptor above stdio, which the emscripten runtime sets up for every instance. */
export function captureStreams(FS: StreamFS): StreamRecord[] {
	const out: StreamRecord[] = [];
	for (let fd = 3; fd < FS.streams.length; fd++) {
		const s = FS.streams[fd];
		if (!s) continue;
		out.push({
			fd,
			path: s.path,
			flags: s.flags,
			position: s.position,
			seekable: s.seekable,
			nodeId: s.node?.id ?? null,
			isDir: s.node ? FS.isDir(s.node.mode) : false
		});
	}
	return out;
}

/**
 * Reopens each descriptor at its captured number. `open` returns the lowest free number, so the
 * stream is moved to its own slot. Failures are returned, so the caller can refuse before any
 * memory is written.
 */
export function replayStreams(
	FS: StreamFS,
	streams: StreamRecord[]
): {
	replayed: Array<{ fd: number; path: string; position: number }>;
	failed: Array<{ fd: number; path: string; error: string }>;
} {
	const out = {
		replayed: [] as Array<{ fd: number; path: string; position: number }>,
		failed: [] as Array<{ fd: number; path: string; error: string }>
	};
	for (const s of streams) {
		try {
			const stream = FS.open(s.path, s.flags);
			if (stream.fd !== s.fd) {
				FS.streams[s.fd] = stream;
				FS.streams[stream.fd] = null;
				stream.fd = s.fd;
			}
			stream.position = s.position;
			out.replayed.push({ fd: s.fd, path: s.path, position: s.position });
		} catch (e) {
			out.failed.push({ fd: s.fd, path: s.path, error: messageOf(e) });
		}
	}
	return out;
}

/** What a handle capture found: the handles a fresh instance can name, and those it cannot. */
export type HandleCapture = {
	handles: HandleRecord[];
	unnameable: Array<{ id: number; kind: string }>;
};

/**
 * Records the handle table as names. A name survives into a fresh instance where an object does
 * not: a handle resolves by its key on the module, or as the global object.
 */
export function captureHandles(
	index: HandleIndex | undefined,
	module: Record<string, unknown>,
	root: unknown = module['__cfwRoot'] ?? globalThis
): HandleCapture {
	const out: HandleCapture = { handles: [], unnameable: [] };
	if (!index) return out;

	const seal = sealOf(module);
	const names = new Map<unknown, string>();
	names.set(root, GLOBAL_HANDLE_NAME);
	for (const key of Object.keys(module)) {
		let value: unknown;
		try {
			value = module[key];
		} catch {
			continue;
		}
		const holdable =
			typeof value === 'function' || (typeof value === 'object' && value !== null);
		if (holdable && !names.has(value)) names.set(value, key);
		// a sealed glue hands PHP a wrapper, so the wrapper is the object the heap names
		if (seal && typeof value === 'function' && CFW_NAME.test(key)) {
			const wrapper = seal(value);
			if (!names.has(wrapper)) names.set(wrapper, key);
		}
	}

	for (const [id, obj] of index.byInteger) {
		const name = names.get(obj);
		if (name === undefined) out.unnameable.push({ id: Number(id), kind: describeValue(obj) });
		else out.handles.push({ id: Number(id), name });
	}
	out.handles.sort((a, b) => a.id - b.id);
	out.unnameable.sort((a, b) => a.id - b.id);
	return out;
}

/**
 * Re-registers each captured handle at its captured id and raises `index.id` to the highest one,
 * so a later `add()` cannot reuse an id the heap owns. Failures are returned, as replayStreams does.
 */
export function replayHandles(
	index: HandleIndex | undefined,
	module: Record<string, unknown>,
	handles: HandleRecord[],
	root: unknown = module['__cfwRoot'] ?? globalThis
): {
	replayed: HandleRecord[];
	failed: Array<{ id: number; name: string; error: string }>;
	nextId: number;
} {
	const out = {
		replayed: [] as HandleRecord[],
		failed: [] as Array<{ id: number; name: string; error: string }>,
		nextId: index?.id ?? 0
	};
	if (!index) {
		for (const h of handles)
			out.failed.push({ id: h.id, name: h.name, error: 'no handle table on this module' });
		return out;
	}

	const seal = sealOf(module);
	for (const h of [...handles].sort((a, b) => a.id - b.id)) {
		let value: unknown;
		try {
			value = h.name === GLOBAL_HANDLE_NAME ? root : module[h.name];
		} catch (e) {
			out.failed.push({ id: h.id, name: h.name, error: messageOf(e) });
			continue;
		}
		if (seal && h.name !== GLOBAL_HANDLE_NAME) {
			// a sealed glue holds no handle to anything but a cfw host function
			if (!CFW_NAME.test(h.name)) {
				out.failed.push({
					id: h.id,
					name: h.name,
					error: 'is not a cfw host function, which the sealed bridge is limited to'
				});
				continue;
			}
			if (typeof value === 'function') value = seal(value);
		}
		if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) {
			out.failed.push({
				id: h.id,
				name: h.name,
				error: `resolves to ${describeValue(value)}, which cannot hold a handle`
			});
			continue;
		}
		try {
			index.byInteger.set(h.id, value as object);
			index.byObject.set(value as object, h.id);
			if (index.id < h.id) index.id = h.id;
			out.replayed.push(h);
		} catch (e) {
			out.failed.push({ id: h.id, name: h.name, error: messageOf(e) });
		}
	}
	out.nextId = index.id;
	return out;
}

/** The inputs of one capture: the interpreter, the boot, and the scripts whose state the image keeps. */
export interface BootCaptureInput {
	/** The build, as {@link phpWasmInterpreter} takes it. Its `mounted` hook runs after the baseline. */
	interpreter: PhpWasmOptions;
	plan: BootPlan;
	prelude: string;
	/** What a site must equal for the image to be its boot; see `bootImageContext`. */
	context: string;
	/** Runs the scripts whose heap the image keeps, such as the renders. */
	render?: (session: PhpSession) => Promise<void>;
}

/**
 * Boots one interpreter, takes the baseline at the restore point, runs `render`, and reads back the
 * heap and the descriptors and handles it names. The heap is a view of live memory, so build the
 * image before running more PHP. An image taken this way is plain: no extent rewrite.
 */
export async function captureBoot(input: BootCaptureInput): Promise<BootCapture> {
	const taken: { host?: PhpWasmHost; baseline?: Uint8Array } = {};
	const interpreter = phpWasmInterpreter({
		...input.interpreter,
		mounted: async (host) => {
			const heap = host.heap();
			if (!heap)
				throw new BuildsmithError('ExecutionRequired', 'the PHP module exposes no memory', {
					stage: 'execute',
					remedy: 'boot a build whose linear memory is exported or on HEAPU8'
				});
			taken.host = host;
			taken.baseline = heap.slice();
			await input.interpreter.mounted?.(host);
		}
	});
	const session = await interpreter.boot(input.plan, input.prelude);
	await input.render?.(session);

	const host = taken.host!;
	const heap = host.heap();
	if (!heap) throw new BuildsmithError('ExecutionRequired', 'the PHP module lost its memory');
	const module = host.module as unknown as Record<string, unknown>;
	const handles = captureHandles(host.targets as HandleIndex | undefined, module);
	if (handles.unnameable.length > 0)
		throw new BuildsmithError(
			'UnsupportedFeature',
			`${handles.unnameable.length} vrzno handles name no object a fresh instance holds`,
			{
				stage: 'execute',
				remedy: 'keep the handle objects on the module, under the keys a restore resolves',
				detail: { unnameable: handles.unnameable }
			}
		);
	const capture = {
		baseline: taken.baseline!,
		heap,
		context: input.context,
		streams: captureStreams(host.module.FS as unknown as StreamFS),
		handles: handles.handles
	};
	await session.close();
	return capture;
}

const CFW_NAME = /^cfw[A-Za-z0-9]*$/;

/** The glue's sealing wrapper for host functions, when the glue has one. */
function sealOf(module: Record<string, unknown>): ((f: unknown) => unknown) | undefined {
	const seal = module['__cfwSeal'];
	return typeof seal === 'function' ? (seal as (f: unknown) => unknown) : undefined;
}

function describeValue(value: unknown): string {
	if (typeof value === 'function') return `function ${value.name || '(anonymous)'}`;
	if (value === null) return 'null';
	if (typeof value !== 'object') return typeof value;
	const ctor = (value as { constructor?: { name?: string } }).constructor;
	return `object ${ctor?.name ?? '(no constructor)'}`;
}

function messageOf(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
