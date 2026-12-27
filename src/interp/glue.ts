import { stripExportWrappers } from './glue-exports.ts';

/**
 * The emscripten glue variants the tuned build reads. `null` is wasm32, the shipping arm.
 */
export type GlueAbi = null | 'wasm64';

/** The shipping growth step: heap grows in roughly 1 MiB rungs near the demand. */
export const SHIPPING_STEP = 0.01;

/** Largest string argument `ccall` copies onto the C stack; longer ones go to the heap. */
export const HEAP_STRING_MIN = 65_536;

/** The byte offset from which the platform refuses `subarray` on a wasm memory (2^27). */
export const SUBARRAY_LIMIT = 134_217_728;

/** The pristine glue for an ABI, as the CDN archives it. */
export function glueFor(abi: GlueAbi): string {
	return abi === null ? '.interp/php8.5-worker.mjs' : `.interp/php8.5-${abi}-worker.mjs`;
}

/** Where the tuned copy for an ABI is written. */
export function tunedGlueFor(abi: GlueAbi): string {
	return abi === null
		? '.interp/php8.5-worker.tuned.mjs'
		: `.interp/php8.5-${abi}-worker.tuned.mjs`;
}

/**
 * The growth step in force. `DRUPFLARE_ABI_STEP` overrides it, which is how a raw demand reading is
 * taken at step 0.
 */
export function stepFor(): number {
	const forced = Number(process.env.DRUPFLARE_ABI_STEP);
	if (Number.isFinite(forced) && forced >= 0) return forced;
	return SHIPPING_STEP;
}

const STEP_SITE = /oldSize\*\(1\+[0-9.]+\/cutDown\)/;
const NOW_STOCK = 'var _emscripten_get_now=()=>performance.now()';
const DATE_STOCK = 'var _emscripten_date_now=()=>Date.now()';

// a read that moves on every call; r is the last real reading, l the last value handed out
const tickRead = (read: string) =>
	'(()=>{var r=-1,l=-1;return()=>{var n=' +
	read +
	';if(n!==r){r=n;_tickK=0}else _tickK++;' +
	'var v=n+_tickK*.001;return l=v>l?v:l+.001}})()';
const NOW_TICK = 'var _tickK=0;var _emscripten_get_now=' + tickRead('performance.now()');
const DATE_TICK = 'var _emscripten_date_now=' + tickRead('Date.now()');

const VIEW_REBIND_SITE = 'function updateMemoryViews(){';
const VIEW_REBIND = 'Module["updateMemoryViews"]=()=>updateMemoryViews();' + VIEW_REBIND_SITE;

/** Lets native waits return on a frozen clock. */
function tickClock(glue: string): string {
	let out = glue;
	for (const [stock, tick, name] of [
		[NOW_STOCK, NOW_TICK, 'performance.now'],
		[DATE_STOCK, DATE_TICK, 'Date.now']
	] as const) {
		if (out.includes(tick)) continue;
		if (!out.includes(stock)) {
			throw new Error(
				`${name} clock read not found in the glue; emscripten changed its emitted form`
			);
		}
		out = out.replace(stock, tick);
	}
	return out;
}

/** Exposes `updateMemoryViews` on the module so a host can rebind detached views. */
function exposeViewRebind(glue: string): string {
	if (glue.includes(VIEW_REBIND)) return glue;
	if (!glue.includes(VIEW_REBIND_SITE)) {
		throw new Error(
			'updateMemoryViews not found in the glue; emscripten changed its emitted form'
		);
	}
	return glue.replace(VIEW_REBIND_SITE, VIEW_REBIND);
}

const CCALL_STRING_SITE =
	/var toC=\{string:str=>\{var ret=0;if\(str!==null&&str!==undefined&&str!==0\)\{ret=stringToUTF8OnStack\(str\)\}return ret\}/;
const CCALL_DONE_SITE = /function onDone\(ret\)\{if\(stack!==0\)stackRestore\(stack\);/;

const MALLOC_SITE =
	'var _malloc=Module["_malloc"]=a0=>(_malloc=Module["_malloc"]=wasmExports["malloc"])(a0);';
const CHECKED_MALLOC =
	'var _malloc=Module["_malloc"]=a0=>{var p=wasmExports["malloc"](a0);' +
	'if(!p&&a0)throw Object.assign(new ExitStatus(1),{noMemory:true});return p};';

/** Ends the run when `malloc` answers NULL to the glue, which PHP reads as out of memory. */
function checkMalloc(glue: string): string {
	if (!glue.includes(MALLOC_SITE)) {
		throw new Error(
			'_malloc binding not found in the glue; emscripten changed its emitted form'
		);
	}
	return glue.replace(MALLOC_SITE, () => CHECKED_MALLOC);
}

/** Copies a long string argument of `ccall` to the heap instead of the C stack. */
function heapStringArgs(glue: string): string {
	if (!CCALL_STRING_SITE.test(glue) || !CCALL_DONE_SITE.test(glue)) {
		throw new Error(
			'ccall string site not found in the glue; emscripten changed its emitted form'
		);
	}
	return glue
		.replace(
			CCALL_STRING_SITE,
			'var heapArgs=[];var toC={string:str=>{var ret=0;if(str!==null&&str!==undefined&&str!==0)' +
				`{var n=lengthBytesUTF8(str)+1;if(n>${HEAP_STRING_MIN}){ret=_malloc(n);` +
				'stringToUTF8(str,ret,n);heapArgs.push(ret)}else{ret=stringToUTF8OnStack(str)}}return ret}'
		)
		.replace(
			CCALL_DONE_SITE,
			'function onDone(ret){if(stack!==0)stackRestore(stack);for(var p of heapArgs)_free(p);'
		);
}

const CALLABLE_SITE =
	/const zf=Module\.ccall\("vrzno_expose_callable",("\w+"),\[("\w+")\],\[zv\]\);/;

/** Asks vrzno whether a value is callable only when it could be one vrzno wraps. */
function plugCallableLeak(glue: string): string {
	if (!CALLABLE_SITE.test(glue)) {
		throw new Error(
			'vrzno callable site not found in the glue; vrzno changed its emitted form'
		);
	}
	return glue.replace(
		CALLABLE_SITE,
		'const zf=type===IS_OBJECT||(type===IS_ARRAY&&Module.ccall("vrzno_expose_array_length",' +
			'"number",[$2],[Module.ccall("vrzno_expose_array",$2,[$2],[zv])])===2)' +
			'?Module.ccall("vrzno_expose_callable",$1,[$2],[zv]):0;'
	);
}

/** Socket and resolver imports answered with their refusal, without touching SOCKFS. */
const SOCKET_CLOSURE: readonly {
	name: string;
	marker: string;
	returns?: number;
	body?: string;
}[] = [
	{
		name: '__asyncjs__php_stream_fetch_real_open',
		marker: 'Asyncify.handleAsync(',
		body:
			'{const parsed={status:-1,buffer:(new TextEncoder).encode("refused"),context:{}};' +
			'Module.tacked.add(parsed);return Module.targets.add(parsed)}'
	},
	{
		name: '__asyncjs__vrzno_await_internal',
		marker: 'Asyncify.handleAsync(',
		body: '{Module.jsToZval(undefined,rv)}'
	},
	{ name: '___syscall_socket', marker: 'SOCKFS.createSocket(', returns: -13 },
	{ name: '___syscall_connect', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_bind', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_listen', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_accept4', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_sendto', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_recvfrom', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_getsockname', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_getpeername', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '___syscall_getsockopt', marker: 'getSocketFromFD(', returns: -88 },
	{ name: '_getaddrinfo', marker: 'allocaddrinfo(', returns: -4 }
];

/** The index one past the `}` that closes the block opening at `open`, or -1. */
function blockEnd(source: string, open: number): number {
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		const c = source[i];
		if (c === '{') depth++;
		else if (c === '}' && --depth === 0) return i + 1;
	}
	return -1;
}

/** Makes every function in the socket closure return its refusal. Idempotent. */
function closeSockets(glue: string): string {
	let out = glue;
	for (const { name, marker, returns, body: replacement } of SOCKET_CLOSURE) {
		const head = new RegExp(`function ${name}\\(([^)]*)\\)\\{`).exec(out);
		if (!head) {
			throw new Error(`${name} not found in the glue; emscripten changed its emitted form`);
		}
		const open = head.index + head[0].length - 1;
		const end = blockEnd(out, open);
		if (end < 0) throw new Error(`${name} has no closing brace in the glue`);
		const stub = replacement ?? `{return ${returns}}`;
		const body = out.slice(open, end);
		if (body === stub) continue;
		if (!body.includes(marker)) {
			throw new Error(`${name} no longer carries ${marker}; emscripten changed its body`);
		}
		out = out.slice(0, open) + stub + out.slice(end);
	}
	return out;
}

// the root a PHP `new Vrzno()` reaches: no properties and no prototype
const EMPTY_ROOT = 'Module.__cfwRoot||(Module.__cfwRoot=Object.freeze(Object.create(null)))';

// seals a host function for PHP: no prototype to climb, and object results come back as null
const SEAL_FUNCTION =
	'Module.__cfwSealed=new WeakMap;Module.__cfwSeal=f=>{let w=Module.__cfwSealed.get(f);' +
	'if(!w){w=(...a)=>{const r=f(...a);' +
	'return r!==null&&(typeof r==="object"||typeof r==="function")?null:r};' +
	'Object.setPrototypeOf(w,null);Module.__cfwSealed.set(f,w)}return w};';

/** The vrzno bridge rewrites: each exact glue text and its closed replacement. */
const VRZNO_CLOSURE: readonly { name: string; from: string; to: string }[] = [
	{
		name: 'vrzno_eval',
		from: 'const str=String(eval(UTF8ToString($0)));',
		to: 'const str="vrzno: eval is closed";'
	},
	{
		name: 'vrzno_run',
		from: 'const func=globalThis[funcName];const args=JSON.parse(argJson||"[]")||[];const str=String(func(...args));',
		to: 'const str="vrzno: run is closed";'
	},
	{
		name: 'vrzno_import',
		from: 'Module.jsToZval(import(/* webpackIgnore: true */ name),rv)',
		to: 'Module.jsToZval("vrzno: import is closed",rv)'
	},
	{
		name: 'vrzno_shared',
		from: 'Module.jsToZval(Module.shared[name],rv)',
		to: 'Module.jsToZval(null,rv)'
	},
	{
		name: 'vrzno_env',
		from: 'const name=UTF8ToString($0);const rv=$1;Module.jsToZval(Module[name],rv)',
		to:
			'const name=UTF8ToString($0);const rv=$1;Module.jsToZval(/^cfw[A-Za-z0-9]*$/.test(name)?' +
			'(typeof Module[name]==="function"?Module.__cfwSeal(Module[name]):Module[name]):null,rv)'
	},
	{
		name: 'the vrzno init root',
		from: 'Module.targets.add(globalThis);Module.PdoParams',
		to: `Module.targets.add(${EMPTY_ROOT});${SEAL_FUNCTION}Module.PdoParams`
	},
	{
		name: 'the default Vrzno target',
		from: 'return Module.targets.add(globalThis)}',
		to: `return Module.targets.add(${EMPTY_ROOT})}`
	}
];

/** Closes the vrzno PHP-to-JavaScript bridge to everything but the `cfw*` host functions. */
function closeVrznoBridge(glue: string): string {
	let out = glue;
	for (const { name, from, to } of VRZNO_CLOSURE) {
		const at = out.indexOf(from);
		if (at < 0) {
			if (out.includes(to)) continue;
			throw new Error(`${name} not found in the glue; php-wasm changed its emitted form`);
		}
		if (out.indexOf(from, at + 1) >= 0) {
			throw new Error(`${name} appears twice in the glue; php-wasm changed its emitted form`);
		}
		out = out.slice(0, at) + to + out.slice(at + from.length);
	}
	return out;
}

const GROW_SITE =
	/growMemory=size=>\{var b=wasmMemory\.buffer;var pages=\(size-b\.byteLength\+65535\)\/65536;try\{wasmMemory\.grow\(pages\);updateMemoryViews\(\);return 1\}catch\(e\)\{\}\}/;

/** Records each heap growth on `globalThis.__cfwGrow`, the last 16 events. */
function recordGrowth(glue: string): string {
	if (!GROW_SITE.test(glue)) {
		throw new Error('growMemory not found in the glue; emscripten changed its emitted form');
	}
	return glue.replace(
		GROW_SITE,
		'growMemory=size=>{var b=wasmMemory.buffer;var pages=(size-b.byteLength+65535)/65536;' +
			'var r={at:Date.now(),size:size,old:b.byteLength,pages:pages,ok:1};' +
			'var l=globalThis.__cfwGrow||(globalThis.__cfwGrow=[]);l.push(r);if(l.length>16)l.shift();' +
			'try{wasmMemory.grow(pages);updateMemoryViews();return 1}' +
			'catch(e){r.ok=0;r.error=e&&e.name+": "+e.message;r.stack=e&&String(e.stack).slice(0,600)}}'
	);
}

const DECODE_SITE = /return UTF8Decoder\.decode\(heapOrArray\.subarray\(idx,endPtr\)\)/;

/** Records what `UTF8ArrayToString` was looking at when its decode threw. */
function recordDecodeFailure(glue: string): string {
	if (!DECODE_SITE.test(glue)) {
		throw new Error(
			'UTF8ArrayToString decode not found in the glue; emscripten changed its form'
		);
	}
	return glue.replace(
		DECODE_SITE,
		'try{return UTF8Decoder.decode(heapOrArray.subarray(idx,endPtr))}catch(e){' +
			'var l=globalThis.__cfwSub||(globalThis.__cfwSub=[]);' +
			'l.push({at:Date.now(),idx:idx,endPtr:endPtr,len:heapOrArray.length,bytes:heapOrArray.byteLength,' +
			'buf:heapOrArray.buffer.byteLength,mem:wasmMemory.buffer.byteLength,' +
			'same:heapOrArray.buffer===wasmMemory.buffer,error:e&&e.name+": "+e.message});' +
			'if(l.length>8)l.shift();throw e}'
	);
}

const VIEWS_SITE =
	/function updateMemoryViews\(\)\{var b=wasmMemory\.buffer;(?:Module\["HEAP\w+"\]=HEAP\w+=new \w+Array\(b\);?){8}\}/;

/** The `subarray` that replaces the heap views' own, as glue source. */
const SAFE_SUBARRAY =
	'var cfwSafeSubarray=function(v){var n=v.subarray,bpe=v.BYTES_PER_ELEMENT;' +
	'v.subarray=function(a,b){var len=this.length;' +
	'a=a===undefined?0:Math.trunc(a)||0;a=a<0?Math.max(len+a,0):Math.min(a,len);' +
	'b=b===undefined?len:Math.trunc(b)||0;b=b<0?Math.max(len+b,0):Math.min(b,len);' +
	`var off=this.byteOffset+a*bpe;if(off<${SUBARRAY_LIMIT})return n.call(this,a,b);` +
	'return new this.constructor(this.buffer,off,Math.max(b-a,0))};return v};';

/** Routes every heap view's `subarray` through {@link SAFE_SUBARRAY} whenever views are rebuilt. */
function safeHeapSubarray(glue: string): string {
	const match = VIEWS_SITE.exec(glue);
	if (!match) {
		throw new Error(
			'updateMemoryViews not found in the glue; emscripten changed its emitted form'
		);
	}
	const wrapped = match[0].replace(/=new (\w+Array)\(b\)/g, '=cfwSafeSubarray(new $1(b))');
	return glue.replace(match[0], () => SAFE_SUBARRAY + wrapped);
}

// the interpreter imports reallocarray from libc, which emscripten's JS library stubs with an abort
const REALLOCARRAY =
	'function _reallocarray(ptr,n,size){var total=n*size;' +
	'if(n&&Math.floor(total/n)!==size||total>4294967295)return 0;' +
	'if(!ptr)return _malloc(total);if(!total){_free(ptr);return 0}' +
	'var np=_malloc(total);if(!np)return 0;' +
	'HEAPU8.copyWithin(np,ptr,Math.min(ptr+total,HEAPU8.length));_free(ptr);return np}';

const REALLOCARRAY_STUB =
	'function _reallocarray(){abort("missing function: reallocarray")}_reallocarray.stub=true';

/** Swaps the aborting stub for a real `reallocarray`; a glue that has one is left alone. */
function provideReallocarray(glue: string): string {
	return glue.replace(REALLOCARRAY_STUB, () => REALLOCARRAY);
}

/**
 * Re-emits a shipping glue with the tuned transforms applied, as the source the tuned build reads.
 *
 * @throws {Error} when an anchor the transforms need is missing, which means the glue changed.
 */
export function tunedGlueSource(glue: string, abi: GlueAbi): string {
	if (!STEP_SITE.test(glue)) {
		throw new Error(
			`growth site not found in ${glueFor(abi)}; emscripten changed its emitted form`
		);
	}
	const stepped = exposeViewRebind(
		tickClock(glue.replace(STEP_SITE, `oldSize*(1+${stepFor()}/cutDown)`))
	);
	// the wasm64 arm passes BigInt pointers through ccall and keeps the stock stack
	const strings =
		abi === 'wasm64' ? (g: string) => g : (g: string) => checkMalloc(heapStringArgs(g));
	return stripExportWrappers(
		provideReallocarray(
			safeHeapSubarray(
				recordDecodeFailure(
					recordGrowth(strings(plugCallableLeak(closeVrznoBridge(closeSockets(stepped)))))
				)
			)
		)
	);
}
