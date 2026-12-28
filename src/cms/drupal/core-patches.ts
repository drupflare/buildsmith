import type { BakeInput, BakedFile } from '../../bake/types';
import { BuildsmithError } from '../../core/errors';
import type { Digest } from '../../core/hash';
import { readBytes } from '../../storage/cas';

const FIBER_SITES: ReadonlySet<string> = new Set([
	'core/lib/Drupal/Core/Render/Renderer.php',
	'core/lib/Drupal/Core/Session/AccessPolicyProcessor.php',
	'core/lib/Drupal/Core/Field/Plugin/Field/FieldType/EntityReferenceItemBase.php',
	'core/modules/language/src/ConfigurableLanguageManager.php',
	'core/modules/big_pipe/src/Render/BigPipe.php'
]);

const BATCH = 'core/includes/batch.inc';
const GUZZLE = 'vendor/guzzlehttp/guzzle/src/Utils.php';
const INPUT_REQUIRED = 'core/modules/views/src/Plugin/views/exposed_form/InputRequired.php';
const PAGE_CONTEXT = 'core/modules/navigation/src/Plugin/TopBarItem/PageContext.php';

/**
 * The core files {@link patchDrupalCore} edits at a known place, so a consumer that overlays core
 * never replaces one whole. It also qualifies `call_user_func` in any namespaced file under
 * `core/lib` and `core/modules`, which this list does not name.
 */
export const PATCHED_CORE_FILES: readonly string[] = [
	...FIBER_SITES,
	BATCH,
	INPUT_REQUIRED,
	PAGE_CONTEXT
];

const CUF_DIRS = /^core\/(lib|modules)\/.*\.php$/;
const CUF_CALL = /(^|[^\\\w>$:])(call_user_func(?:_array)?)\(/g;
const CUF_COMMENT = /^\s*(\*|\/\/|#|\/\*)/;
const PAGE_ANCHOR =
	'    if (!$entity = $this->entityRouteHelper->getContentEntityFromRoute()) {\n      return $build;\n    }\n';
const PAGE_TAGS = "    $build['#cache']['tags'] = $entity->getCacheTags();\n";

export interface CorePatches {
	/** only the files a patch changed, at their paths in the tree */
	files: BakedFile[];
	applied: string[];
}

/** `source` with one anchor rewritten; a release that moved the anchor fails the build. */
function rewrite(
	path: string,
	source: string,
	anchor: string | RegExp,
	next: (match: string) => string
): string {
	const found = typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source);
	if (!found) {
		throw new BuildsmithError(
			'IntegrityMismatch',
			`the code a wasm core patch edits moved in ${path}`,
			{ stage: 'execute', remedy: 'update the patch for this Drupal release' }
		);
	}
	// a replacer function, so the php variables in the new text are not read as group references
	return source.replace(anchor, next);
}

function patchOne(path: string, source: string): string {
	let out = source;
	if (FIBER_SITES.has(path)) {
		// emscripten has no ucontext, so a real Fiber aborts the interpreter
		out = out
			.replaceAll('new \\Fiber(', 'new \\PhpWasmSyncFiber(')
			.replaceAll('\\Fiber::getCurrent()', '\\PhpWasmSyncFiber::getCurrent()')
			.replaceAll('\\Fiber::suspend(', '\\PhpWasmSyncFiber::suspend(');
	}
	if (path === BATCH && !out.includes('cfw_batch_yield')) {
		out = rewrite(
			path,
			out,
			"Timer::start('batch_processing');",
			(line) => `${line}\n    $cfw_batch_ops = 0;`
		);
		out = rewrite(
			path,
			out,
			"if ($batch['progressive'] && Timer::read('batch_processing') > 1000) {",
			() =>
				"if ($batch['progressive'] && (Timer::read('batch_processing') > 1000 || (function_exists('cfw_batch_yield') && cfw_batch_yield(++$cfw_batch_ops)))) {"
		);
	}
	if (path === GUZZLE && !out.includes('cfw_guzzle_handler')) {
		out = rewrite(
			path,
			out,
			/public static function chooseHandler\([^)]*\): callable\s*\{/,
			(open) =>
				`${open}\n        if (\\function_exists('cfw_guzzle_handler') && ($cfw = \\cfw_guzzle_handler()) !== null) {\n            return $cfw;\n        }`
		);
	}
	// the function static outlives the request and is shared by every view in it
	const staticCache = 'static $cache = NULL;';
	if (path === INPUT_REQUIRED && (out.includes(staticCache) || !out.includes('$cache = NULL;'))) {
		out = rewrite(path, out, staticCache, () => '$cache = NULL;');
	}
	if (path === PAGE_CONTEXT && !out.includes(PAGE_TAGS)) {
		out = rewrite(path, out, PAGE_ANCHOR, (anchor) => anchor + PAGE_TAGS);
	}
	// an unqualified call in a namespace leaves a C frame, and the interrupt park refuses under one
	if (CUF_DIRS.test(path) && /^namespace\s/m.test(out) && out.includes('call_user_func')) {
		out = out
			.split('\n')
			.map((line) => (CUF_COMMENT.test(line) ? line : line.replace(CUF_CALL, '$1\\$2(')))
			.join('\n');
	}
	return out;
}

/**
 * Points a contributed or library file's Fibers at the synchronous stand-in, as the worker does
 * when it delivers a package, since a real Fiber aborts the interpreter. Canvas fills a page by
 * suspending one, so its loop becomes a handler that answers each suspension inline.
 */
export function portFibers(path: string, source: string): string {
	if (!source.includes('Fiber')) return source;
	const ported = source
		.replace(/\\Fiber\b/g, '\\PhpWasmSyncFiber')
		.replace(/^(\s*)use\s+Fiber\s*;/gm, '$1use PhpWasmSyncFiber as Fiber;');
	if (!path.endsWith('canvas/src/Plugin/DisplayVariant/CanvasPageVariant.php')) return ported;
	return ported.replace(
		/\$fiber = new \\PhpWasmSyncFiber\(fn\(\) => \$component_tree->toRenderable\(\$entity, \$is_preview\)\);[\s\S]*?return \$fiber->getReturn\(\);/,
		() => CANVAS_INLINE
	);
}

const CANVAS_INLINE = String.raw`$previous = \PhpWasmSyncFiber::$handler;
    \PhpWasmSyncFiber::$handler = function ($instance) use ($title, &$messages_block_displayed, $main_content) {
      if ($instance instanceof TitleBlockPluginInterface) {
        $instance->setTitle($title);
        return NULL;
      }
      if ($instance instanceof MessagesBlockPluginInterface) {
        $messages_block_displayed = TRUE;
        return NULL;
      }
      return $instance instanceof Marker ? $main_content : NULL;
    };
    try {
      return $component_tree->toRenderable($entity, $is_preview);
    }
    finally {
      \PhpWasmSyncFiber::$handler = $previous;
    }`;

const PHP_SOURCE = /\.(php|module|inc|install|theme|profile)$/;
const TEST_DIR = /(^|\/)tests?\//i;
const FIBER_BYTES = new TextEncoder().encode('Fiber');
const READ_GROUP = 16;

interface Candidate {
	entry: BakeInput['tree']['entries'][number];
	path: string;
	wanted: boolean;
	outside: boolean;
	digest: Digest;
}

// an ascii needle matches the same bytes in utf-8 text, so no decode is needed
function containsBytes(bytes: Uint8Array, needle: Uint8Array): boolean {
	search: for (let at = 0; at + needle.byteLength <= bytes.byteLength; at++) {
		for (let i = 0; i < needle.byteLength; i++) {
			if (bytes[at + i] !== needle[i]) continue search;
		}
		return true;
	}
	return false;
}

/**
 * The edits a Drupal tree needs before it runs under the wasm interpreter: Fibers become the
 * synchronous stand-in, a progressive batch yields, Guzzle takes the drupflare transport and
 * bare `call_user_func` calls are qualified. Idempotent. Apply it to the tree the site is baked
 * from and packed from, never to a customer's upload.
 *
 * `fibersOnly` leaves out every edit that needs an anchor, so no release can fail it.
 */
export async function patchDrupalCore(
	input: BakeInput,
	options: { fibersOnly?: boolean } = {}
): Promise<CorePatches> {
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const encoder = new TextEncoder();
	const result: CorePatches = { files: [], applied: [] };
	// a composer project keeps core under web/ or docroot/, while vendor stays at the project root
	const marker = 'core/lib/Drupal.php';
	const webroot =
		input.tree.entries
			.find((e) => e.path === marker || e.path.endsWith(`/${marker}`))
			?.path.slice(0, -marker.length) ?? '';
	const candidates: Candidate[] = [];
	for (const entry of input.tree.entries) {
		const path =
			webroot && entry.path.startsWith(webroot)
				? entry.path.slice(webroot.length)
				: entry.path;
		const wanted =
			!options.fibersOnly &&
			(FIBER_SITES.has(path) ||
				CUF_DIRS.test(path) ||
				path === BATCH ||
				path === GUZZLE ||
				path === INPUT_REQUIRED);
		// core's own fiber sites only need the port when the anchored edits are off
		const outside = options.fibersOnly
			? FIBER_SITES.has(path) || (!path.startsWith('core/') && PHP_SOURCE.test(path))
			: !path.startsWith('core/') && PHP_SOURCE.test(path) && !TEST_DIR.test(path);
		if ((!wanted && !outside) || entry.digest === undefined) continue;
		candidates.push({ entry, path, wanted, outside, digest: entry.digest });
	}
	for (let at = 0; at < candidates.length; at += READ_GROUP) {
		const group = candidates.slice(at, at + READ_GROUP);
		const reads = await Promise.all(
			group.map(({ digest }) =>
				readBytes(input.blobs, digest).then(
					(bytes) => ({ bytes }),
					(error: unknown) => ({ error })
				)
			)
		);
		for (const [i, { entry, path, wanted, outside }] of group.entries()) {
			const read = reads[i]!;
			if ('error' in read) throw read.error;
			const bytes = read.bytes;
			if (bytes === null) {
				throw new BuildsmithError('IntegrityMismatch', `${path} is not in the store`, {
					stage: 'execute'
				});
			}
			// portFibers leaves a file with no Fiber word unchanged, so its decode is skipped
			if (!wanted && !containsBytes(bytes, FIBER_BYTES)) continue;
			let source: string;
			try {
				source = decoder.decode(bytes);
			} catch {
				// a file that is not utf-8 is left exactly as it was
				continue;
			}
			const patched = wanted ? patchOne(path, source) : source;
			const next = outside ? portFibers(path, patched) : patched;
			if (next === source) continue;
			result.files.push({ path: entry.path, bytes: encoder.encode(next) });
			result.applied.push(entry.path);
		}
	}
	return result;
}
