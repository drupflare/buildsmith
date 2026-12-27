// The export trampolines emscripten emits, replaced by one lazy binder inside receiveInstance.
// Only wrappers no other glue code reads are removed; `_main` and the `dynCall_*` family stay.

const WRAPPER =
	/var ([A-Za-z0-9_$]+)=Module\["([^"]+)"\]=\(([a-z0-9,]*)\)=>\(\1=Module\["\2"\]=wasmExports\["([^"]+)"\]\)\(\3\);/g;

// anchored on the assignment because createWasm() returns an empty object on the async path
const INSTALL_SITE = 'wasmExports=applySignatureConversions(wasmExports);';

// self-rebinding, so a hot export pays the indirection once
const BINDER =
	'for(var __cfwK in wasmExports){(function(k){var n="_"+k;if(n in Module)return;' +
	'Module[n]=function(){var f=wasmExports[k];Module[n]=f;return f.apply(null,arguments)}})(__cfwK)}';

/** every wrapper in the glue, as (local, moduleKey, exportName) */
function wrappers(glue: string): { local: string; key: string; exportName: string }[] {
	return [...glue.matchAll(WRAPPER)].map((m) => ({
		local: m[1] as string,
		key: m[2] as string,
		exportName: m[4] as string
	}));
}

/**
 * Removes the export trampolines the glue never reads back and installs the lazy binder.
 *
 * A wrapper is kept when its module key is not `_` plus its export name (the `dynCall_*` family),
 * or when its local identifier is read anywhere else in the glue.
 *
 * @throws {Error} when the signature-conversion site or the trampolines are missing.
 */
export function stripExportWrappers(glue: string): string {
	if (!glue.includes(INSTALL_SITE)) {
		throw new Error('signature-conversion site not found; emscripten changed its emitted form');
	}
	const all = wrappers(glue);
	if (all.length === 0) throw new Error('no export trampolines found in the glue');

	const prefixed = all.filter((w) => w.key === `_${w.exportName}`);
	// count references without the declarations, or every local counts itself
	const bare = glue.replace(WRAPPER, (m, local) =>
		prefixed.some((w) => w.local === local) ? '' : m
	);
	const kept = new Set(
		prefixed
			.filter((w) => new RegExp(`(?<![A-Za-z0-9_$])${w.local}(?![A-Za-z0-9_$])`).test(bare))
			.map((w) => w.local)
	);

	const out = glue.replace(WRAPPER, (m, local, key, _args, exportName) => {
		if (key !== `_${exportName}` || kept.has(local)) return m;
		return '';
	});
	return out.replace(INSTALL_SITE, INSTALL_SITE + BINDER);
}
