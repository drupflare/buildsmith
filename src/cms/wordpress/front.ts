import { BuildsmithError } from '../../core/errors';
import type { TreeHandle } from '../../core/types';
import { readReport, runPhp, type PhpRun } from '../../php/job';
import { readBytes } from '../../storage/cas';
import { ACTIVATE_OPERATION, requestVariables, STEP_HELPER } from './install';

const FRONT_REPORT = 'tmp/buildsmith-front.json';
const FRONT_HTML = 'tmp/buildsmith-front.html';

// the request a visitor makes: server variables set, then core's front controller runs
const FRONT_PAGE_SCRIPT = String.raw`<?php
${STEP_HELPER}$input = json_decode((string) file_get_contents(BUILDSMITH_INPUT), true);
foreach ($input['env'] as $name) {
	$value = $input['secrets'][$name];
	putenv("$name=$value");
	$_ENV[$name] = $value;
	$_SERVER[$name] = $value;
}
foreach ($input['server'] as $name => $value) {
	$_SERVER[$name] = $value;
}
// written in the job, not at shutdown: a file a shutdown hook writes is not kept as an output
ob_start();
$core = $input['core'];
// index.php sets this before wp-blog-header.php, and without it no theme loads
define('WP_USE_THEMES', true);
buildsmith_step('load core');
require getcwd() . '/' . ($core === '' ? '' : $core . '/') . 'wp-blog-header.php';
$html = '';
while (ob_get_level() > 0) {
	$html = ob_get_clean() . $html;
}
$location = null;
foreach (headers_list() as $header) {
	if (stripos($header, 'Location:') === 0) $location = trim(substr($header, 9));
}
@mkdir('tmp', 0775, true);
file_put_contents('tmp/buildsmith-front.html', $html);
file_put_contents('tmp/buildsmith-front.json', json_encode([
	'status' => http_response_code() ?: 200,
	'location' => $location,
]));
`;

export interface FrontPage {
	/** The status the front controller set, or 200 when it set none. */
	status: number;
	/** The Location header of a redirect. */
	location: string | null;
	/** Bytes of the response body. */
	bytes: number;
	/** The text of the title element, or null when the body has none. */
	title: string | null;
}

export interface FrontPageOptions extends PhpRun {
	tree: TreeHandle;
	/** The address a visitor requests, such as `https://example.test`. */
	origin: string;
	/** Where core sits in the tree. The empty string is the root, the default. */
	core?: string;
	/** Environment the project's config reads. A secret: it never appears in the result. */
	env?: Readonly<Record<string, string>>;
}

/**
 * Requests the front page of an installed site, as a visitor's browser would, and reports what
 * came back. Throws `ExecutionRequired` when the request exits with an error.
 */
export async function renderFrontPage(options: FrontPageOptions): Promise<FrontPage> {
	const { host } = options;
	const env = options.env ?? {};
	const envNames = Object.keys(env);
	const label = 'the front page';
	const page = await runPhp(options, {
		operation: ACTIVATE_OPERATION,
		script: FRONT_PAGE_SCRIPT,
		tree: options.tree,
		input: {
			core: options.core ?? '',
			env: envNames,
			secrets: env,
			server: requestVariables(options.origin)
		},
		secrets: envNames,
		outputs: [FRONT_REPORT, FRONT_HTML],
		mount: 'all',
		label,
		remedy: 'read the stderr tail and the front controller'
	});
	const { status, location } = await readReport<{ status: number; location: string | null }>(
		host,
		page,
		FRONT_REPORT,
		label
	);
	const digest = page.result.outputs[FRONT_HTML];
	const body = digest ? await readBytes(host.blobs, digest) : null;
	if (body === null) {
		throw new BuildsmithError('IntegrityMismatch', `${label} wrote no page`, {
			stage: 'execute'
		});
	}
	const html = new TextDecoder().decode(body);
	return {
		status,
		location,
		bytes: body.byteLength,
		title: /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || null
	};
}
