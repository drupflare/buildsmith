import { afterEach, describe, expect, it, vi } from 'vitest';
import { glueFor, stepFor, tunedGlueFor, tunedGlueSource } from '../../src/interp/glue';

const SOCKETS = [
	['__asyncjs__php_stream_fetch_real_open', 'Asyncify.handleAsync(x)'],
	['__asyncjs__vrzno_await_internal', 'Asyncify.handleAsync(x)'],
	['___syscall_socket', 'SOCKFS.createSocket(a)'],
	['___syscall_connect', 'getSocketFromFD(a)'],
	['___syscall_bind', 'getSocketFromFD(a)'],
	['___syscall_listen', 'getSocketFromFD(a)'],
	['___syscall_accept4', 'getSocketFromFD(a)'],
	['___syscall_sendto', 'getSocketFromFD(a)'],
	['___syscall_recvfrom', 'getSocketFromFD(a)'],
	['___syscall_getsockname', 'getSocketFromFD(a)'],
	['___syscall_getpeername', 'getSocketFromFD(a)'],
	['___syscall_getsockopt', 'getSocketFromFD(a)'],
	['_getaddrinfo', 'allocaddrinfo(a)']
];

const VRZNO = [
	'const str=String(eval(UTF8ToString($0)));',
	'const func=globalThis[funcName];const args=JSON.parse(argJson||"[]")||[];const str=String(func(...args));',
	'Module.jsToZval(import(/* webpackIgnore: true */ name),rv)',
	'Module.jsToZval(Module.shared[name],rv)',
	'const name=UTF8ToString($0);const rv=$1;Module.jsToZval(Module[name],rv)',
	'Module.targets.add(globalThis);Module.PdoParams',
	'return Module.targets.add(globalThis)}'
];

const VIEWS = Array.from(
	{ length: 8 },
	(_, i) => `Module["HEAP${i}"]=HEAP${i}=new Int8Array(b);`
).join('');

/** A glue with one of each anchor the tuned transforms need, and nothing else. */
function fixture(): string {
	return [
		'var _emscripten_get_now=()=>performance.now();',
		'var _emscripten_date_now=()=>Date.now();',
		'var x=oldSize*(1+0.2/cutDown);',
		'function updateMemoryViews(){var b=wasmMemory.buffer;' + VIEWS + '}',
		'var toC={string:str=>{var ret=0;if(str!==null&&str!==undefined&&str!==0){ret=stringToUTF8OnStack(str)}return ret}};',
		'function onDone(ret){if(stack!==0)stackRestore(stack);return ret}',
		'const zf=Module.ccall("vrzno_expose_callable","v",["x"],[zv]);',
		'growMemory=size=>{var b=wasmMemory.buffer;var pages=(size-b.byteLength+65535)/65536;try{wasmMemory.grow(pages);updateMemoryViews();return 1}catch(e){}}',
		'function UTF8ArrayToString(){return UTF8Decoder.decode(heapOrArray.subarray(idx,endPtr))}',
		'function _reallocarray(){abort("missing function: reallocarray")}_reallocarray.stub=true;',
		'var _foo=Module["_foo"]=(a)=>(_foo=Module["_foo"]=wasmExports["foo"])(a);',
		'var _malloc=Module["_malloc"]=a0=>(_malloc=Module["_malloc"]=wasmExports["malloc"])(a0);',
		'wasmExports=applySignatureConversions(wasmExports);',
		...VRZNO,
		...SOCKETS.map(([name, marker]) => `function ${name}(a){${marker}}`)
	].join('\n');
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe('glueFor and tunedGlueFor', () => {
	it('names the shipping and the tuned glue for wasm32 and for an ABI arm', () => {
		expect(glueFor(null)).toBe('.interp/php8.5-worker.mjs');
		expect(tunedGlueFor(null)).toBe('.interp/php8.5-worker.tuned.mjs');
		expect(glueFor('wasm64')).toBe('.interp/php8.5-wasm64-worker.mjs');
		expect(tunedGlueFor('wasm64')).toBe('.interp/php8.5-wasm64-worker.tuned.mjs');
	});
});

describe('stepFor', () => {
	it('answers the shipping step unless DRUPFLARE_ABI_STEP forces one', () => {
		expect(stepFor()).toBe(0.01);
		vi.stubEnv('DRUPFLARE_ABI_STEP', '0');
		expect(stepFor()).toBe(0);
	});
});

describe('tunedGlueSource', () => {
	it('rewrites the growth step and the clocks it reads', () => {
		const out = tunedGlueSource(fixture(), null);
		expect(out).toContain('oldSize*(1+0.01/cutDown)');
		expect(out).toContain('var _tickK=0;var _emscripten_get_now=');
		expect(out).toContain('var _emscripten_date_now=(()=>{');
	});

	it('ends the run when malloc answers NULL on the stock arm', () => {
		const out = tunedGlueSource(fixture(), null);
		expect(out).toContain('if(!p&&a0)throw Object.assign(new ExitStatus(1),{noMemory:true});');
	});

	it('closes the socket and vrzno surfaces and keeps the heap hooks', () => {
		const out = tunedGlueSource(fixture(), null);
		expect(out).toContain('function ___syscall_socket(a){return -13}');
		expect(out).toContain('function _getaddrinfo(a){return -4}');
		expect(out).toContain('"vrzno: eval is closed"');
		expect(out).toContain('Module.__cfwSeal');
		expect(out).toContain('cfwSafeSubarray');
		expect(out).toContain('__cfwGrow');
		expect(out).toContain('__cfwSub');
		expect(out).toContain('Module["updateMemoryViews"]=()=>updateMemoryViews();');
	});

	it('replaces the reallocarray abort and removes the export trampolines nothing reads', () => {
		const out = tunedGlueSource(fixture(), null);
		expect(out).toContain('function _reallocarray(ptr,n,size){');
		expect(out).not.toContain('missing function: reallocarray');
		expect(out).not.toContain('var _foo=Module["_foo"]');
		expect(out).toContain('for(var __cfwK in wasmExports)');
	});

	it('throws when the growth site is missing, rather than shipping an untuned glue', () => {
		expect(() => tunedGlueSource('var x=1;', null)).toThrow(/growth site not found/);
	});

	it('throws when a socket function has changed its body', () => {
		const changed = fixture().replace('SOCKFS.createSocket(a)', 'SOCKFS.other(a)');
		expect(() => tunedGlueSource(changed, null)).toThrow(/no longer carries/);
	});
});
