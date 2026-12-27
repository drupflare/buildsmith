// Times a Drupal module install by step and by module. `instrument` writes a stderr marker before each
// step of ModuleInstaller and install.core.inc in a rig copy of the core tree; `summarize` turns the
// captured stderr into per-step and per-module wall time. Never run `instrument` on the repo tree.
//
//   bun scripts/survey-install.ts instrument <cms root holding core/>
//   bun scripts/survey-install.ts summarize <captured stderr file>

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MARK = '@pipe ';

interface Anchor {
	file: string;
	/** The trimmed text of the one line the marker goes next to. */
	line: string;
	when: 'before' | 'after';
	/** A PHP expression that evaluates to the step label. */
	label: string;
}

const MI = 'lib/Drupal/Core/Extension/ModuleInstaller.php';
const INSTALL_INC = 'includes/install.core.inc';

const ANCHORS: Anchor[] = [
	{
		file: MI,
		line: "$module_data = \\Drupal::service('extension.list.module')->reset()->getList();",
		when: 'before',
		label: "'install.scan'"
	},
	{ file: MI, line: 'if ($enable_dependencies) {', when: 'before', label: "'install.deps'" },
	{
		file: MI,
		line: '// Required for module installation checks.',
		when: 'before',
		label: "'install.nameChecks'"
	},
	{
		file: MI,
		line: '// Check the validity of the default configuration. This will throw',
		when: 'before',
		label: "'install.checkConfig'"
	},
	{
		file: MI,
		line: '// Some modules require a container rebuild before and after install.',
		when: 'before',
		label: "'install.groupBuild'"
	},
	{
		file: MI,
		line: '$this->doInstall($modules, $installed_modules, $sync_status);',
		when: 'before',
		label: "'install.groupCall'"
	},
	{
		file: MI,
		line: "$this->moduleHandler->invokeAll('modules_installed', [$module_list, $sync_status]);",
		when: 'before',
		label: "'install.modulesInstalled'"
	},
	{
		file: MI,
		line: '// Save this data without checking schema. This is a performance',
		when: 'before',
		label: "'doInstall.saveConfig'"
	},
	{
		file: MI,
		line: '// Prepare the new module list, sorted by weight, including filenames.',
		when: 'before',
		label: "'doInstall.filenames'"
	},
	{
		file: MI,
		line: '// Update the module handler in order to have the correct module list',
		when: 'before',
		label: "'doInstall.setModuleList'"
	},
	{
		file: MI,
		line: '// Update the kernel to include it.',
		when: 'before',
		label: "'doInstall.kernelRebuild'"
	},
	{
		file: MI,
		line: '$this->moduleHandler->load($module);',
		when: 'before',
		label: "'doInstall.load|' . $module"
	},
	{
		file: MI,
		line: "$this->moduleHandler->invokeAll('module_preinstall', [$module, $sync_status]);",
		when: 'before',
		label: "'doInstall.preinstall|' . $module"
	},
	{
		file: MI,
		line: '$this->installSchema($module);',
		when: 'before',
		label: "'doInstall.schema|' . $module"
	},
	{
		file: MI,
		line: '// @todo should this be in the loop?',
		when: 'before',
		label: "'doInstall.pluginCache'"
	},
	{
		file: MI,
		line: '$entity_type_providers_to_install = $module_list;',
		when: 'before',
		label: "'doInstall.entityTypes'"
	},
	{
		file: MI,
		line: 'array_shift($entity_type_providers_to_install);',
		when: 'before',
		label: "'doInstall.entities|' . $module"
	},
	{
		file: MI,
		line: '// Install default configuration of the module.',
		when: 'before',
		label: "'doInstall.configSimple|' . $module"
	},
	{
		file: MI,
		line: '// Set the schema version to the number of the last update provided by',
		when: 'before',
		label: "'doInstall.schemaVersion|' . $module"
	},
	{
		file: MI,
		line: "// Drupal's stream wrappers needs to be re-registered in case a",
		when: 'before',
		label: "'doInstall.streamWrappers'"
	},
	{
		file: MI,
		line: '// Update the theme registry to include it.',
		when: 'before',
		label: "'doInstall.themeRegistry'"
	},
	{
		file: MI,
		line: '// Modules may provide single directory components which are added to',
		when: 'before',
		label: "'doInstall.libraryDiscovery'"
	},
	{
		file: MI,
		line: '// Create config entities a module has in the /install directory.',
		when: 'before',
		label: "'doInstall.configEntities|' . $module"
	},
	{
		file: MI,
		line: '// Install optional configuration from modules once all the modules have',
		when: 'before',
		label: "'doInstall.optionalConfig'"
	},
	{
		file: MI,
		line: '// Install optional configuration from other modules once all the modules',
		when: 'before',
		label: "'doInstall.siteOptionalConfig'"
	},
	{
		file: MI,
		line: 'if (count($module_list) > 1) {',
		when: 'before',
		label: "'doInstall.kernelRebuild2'"
	},
	{
		file: MI,
		line: "$function = $module . '_' . $hook;",
		when: 'before',
		label: "'hook ' . $hook . '|' . $module"
	},
	{
		file: MI,
		line: '$schema->createTable($name, $table);',
		when: 'before',
		label: "'doInstall.createTables|' . $module"
	},
	{
		file: INSTALL_INC,
		line: "$function = $task['function'];",
		when: 'after',
		label: "'task|' . $function"
	}
];

/** Inserts one stderr marker per anchor. Refuses an anchor that does not match exactly one line. */
function instrument(root: string): void {
	const byFile = new Map<string, Anchor[]>();
	for (const anchor of ANCHORS)
		byFile.set(anchor.file, [...(byFile.get(anchor.file) ?? []), anchor]);
	for (const [file, anchors] of byFile) {
		const path = join(root, 'core', file);
		const lines = readFileSync(path, 'utf8').split('\n');
		const bad = anchors
			.map((anchor) => [
				lines.filter((line) => line.trim() === anchor.line).length,
				anchor.line
			])
			.filter(([matches]) => matches !== 1);
		if (bad.length > 0) {
			throw new Error(bad.map(([n, text]) => `${file}: ${n} matches: ${text}`).join('\n'));
		}
		const out: string[] = [];
		for (const line of lines) {
			const anchor = anchors.find((a) => a.line === line.trim());
			if (anchor?.when === 'before') out.push(marker(line, anchor.label));
			out.push(line);
			if (anchor?.when === 'after') out.push(marker(line, anchor.label));
		}
		writeFileSync(path, out.join('\n'));
		console.log(`${file}: ${anchors.length} markers`);
	}
}

function marker(line: string, label: string): string {
	const indent = line.slice(0, line.length - line.trimStart().length);
	return `${indent}if (defined('STDERR')) { fwrite(STDERR, '${MARK}' . hrtime(true) . ' ' . ${label} . PHP_EOL); }`;
}

/** Prints per-step and per-module wall time from the marker lines in a captured stderr file. */
function summarize(path: string, only?: string): void {
	const marks = readFileSync(path, 'utf8')
		.split('\n')
		.filter((line) => line.startsWith(MARK))
		.map((line) => {
			const [ns, ...label] = line.slice(MARK.length).split(' ');
			return { ns: Number(ns), label: label.join(' ') };
		});
	if (marks.length < 2) throw new Error(`${path}: ${marks.length} markers`);
	const steps = new Map<string, number>();
	const modules = new Map<string, number>();
	const counts = new Map<string, number>();
	for (let i = 0; i + 1 < marks.length; i++) {
		const ms = (marks[i + 1].ns - marks[i].ns) / 1e6;
		const [step, module] = marks[i].label.split('|');
		steps.set(step, (steps.get(step) ?? 0) + ms);
		counts.set(step, (counts.get(step) ?? 0) + 1);
		if (module !== undefined) modules.set(module, (modules.get(module) ?? 0) + ms);
	}
	const total = (marks.at(-1)!.ns - marks[0].ns) / 1e6;
	console.log(`span_ms\t${total.toFixed(1)}\tmarkers\t${marks.length}`);
	console.log('step\tcount\tms');
	for (const [step, ms] of [...steps].sort((a, b) => b[1] - a[1]))
		console.log(`${step}\t${counts.get(step)}\t${ms.toFixed(1)}`);
	console.log('module\tms');
	for (const [module, ms] of [...modules].sort((a, b) => b[1] - a[1]))
		console.log(`${module}\t${ms.toFixed(1)}`);
	if (only === undefined) return;
	const own = new Map<string, number>();
	for (let i = 0; i + 1 < marks.length; i++) {
		const [step, module] = marks[i].label.split('|');
		if (module !== only) continue;
		own.set(step, (own.get(step) ?? 0) + (marks[i + 1].ns - marks[i].ns) / 1e6);
	}
	console.log(`steps for ${only}`);
	for (const [step, ms] of [...own].sort((a, b) => b[1] - a[1]))
		console.log(`${step}\t${ms.toFixed(1)}`);
}

/**
 * Prints the PHP-side counters from the last `@cpu` line of a captured stderr, and the host-side
 * counters from the JSON the rig copy of the bridge writes at process exit (`CPU_OUT`).
 */
function summarizeCpu(stderrPath: string, hostPath: string): void {
	const cpuLine = readFileSync(stderrPath, 'utf8')
		.split('\n')
		.filter((line) => line.startsWith('@cpu '))
		.at(-1);
	if (cpuLine === undefined) throw new Error(`${stderrPath}: no @cpu line`);
	const php = JSON.parse(cpuLine.slice('@cpu '.length)) as Record<string, unknown>;
	const host = JSON.parse(readFileSync(hostPath, 'utf8')) as {
		sql: Record<string, Counter>;
		bridge: Record<string, Counter>;
		tables: Record<string, Counter>;
		heapStart: number;
		heapGrowth: { bytes: number }[];
	};
	console.log('php_key\tn\tms\tbytes_in\tbytes_out');
	for (const [key, value] of Object.entries(php)) {
		if (key === 'included' || key === 'env') continue;
		const row = value as Counter;
		console.log(`${key}\t${row.n}\t${(row.ns / 1e6).toFixed(1)}\t${row.in}\t${row.out}`);
	}
	console.log(`included\t${JSON.stringify(php.included)}`);
	console.log(`env\t${JSON.stringify(php.env)}`);
	console.log('host_sql\tn\tms\tbind_str_chars\trows_out');
	for (const [kind, row] of Object.entries(host.sql))
		console.log(`${kind}\t${row.n}\t${row.ms.toFixed(1)}\t${row.bindStrChars}\t${row.rowsOut}`);
	console.log('bridge\tn\tms\tbytes_in\tbytes_out');
	for (const [kind, row] of Object.entries(host.bridge))
		console.log(`${kind}\t${row.n}\t${row.ms.toFixed(1)}\t${row.in}\t${row.out}`);
	console.log('bridge_table\tn\tms\tbytes_in\tbytes_out');
	for (const [key, row] of Object.entries(host.tables ?? {}).sort((a, b) => b[1].ms - a[1].ms))
		console.log(`${key}\t${row.n}\t${row.ms.toFixed(1)}\t${row.in}\t${row.out}`);
	const heapMax = Math.max(host.heapStart, ...host.heapGrowth.map((g) => g.bytes));
	console.log(
		`heap\tstart=${host.heapStart}\tmax=${heapMax}\tgrowth_events=${host.heapGrowth.length}`
	);
}

interface Counter {
	n: number;
	ns: number;
	ms: number;
	in: number;
	out: number;
	bindStrChars: number;
	rowsOut: number;
}

const [command, arg] = process.argv.slice(2);
if (command === 'instrument' && arg) instrument(arg);
else if (command === 'summarize' && arg) summarize(arg, process.argv[4]);
else if (command === 'cpu' && arg && process.argv[4]) summarizeCpu(arg, process.argv[4]);
else {
	console.error(
		'usage: survey-install.ts instrument <root> | summarize <stderr file> [module] | cpu <stderr file> <host json>'
	);
	process.exit(2);
}
