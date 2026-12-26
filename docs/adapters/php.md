# PHP Runner

Every CMS installs by running a trusted PHP script against a tree. `createWasmRunner` runs it
through an interpreter the caller supplies, in resumable slices, and `runPhp` is the one job helper
the Drupal, WordPress and Joomla installs share. The core imports no Node module; the native runner
lives at [`@drupflare/buildsmith/hosts/node`](#node-host).

## The Runner Contract

A runner runs one unit of application code, and it returns an `ExecutionResult`. Core defines the
contract in `Runner`, which holds `capabilities` and `run(job, tree, signal)`. The job names the
operation, the input, the outputs it must write, the memory and time limits, and any secrets.

`createWasmRunner({ interpreter, host, clock, sliceMs, carryRoots?, skip?, runDir?, onEvent? })`
builds a runner over a PHP interpreter. The caller supplies the interpreter, which is typically a
WebAssembly build of PHP.

```ts
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { drupalCarryRoots } from '@drupflare/buildsmith/cms/drupal';
import { createWasmRunner, type PhpInterpreter } from '@drupflare/buildsmith/php';

declare const interpreter: PhpInterpreter;

const host = createMemoryHost();
const runner = createWasmRunner({
	interpreter,
	host,
	clock: () => Date.now(),
	sliceMs: 250,
	carryRoots: drupalCarryRoots('web')
});
```

### Interpreter

`PhpInterpreter.boot(plan, prelude)` starts one session. The plan holds the tree to mount, the
`read` function for its files, the files a previous call carried, the paths it removed, the entry
script and the job input, the memory and CPU budget, and the network allow list. `prelude` is PHP
source that runs first. `buildPrelude(inputPath)` returns it. It defines `STDIN`, `STDOUT`,
`STDERR` and `BUILDSMITH_INPUT` where the interpreter lacks them.

A `PhpSession` runs the script in slices with `run(entry, inputPath, { cursor?, sliceMs?, signal })`.
Each slice returns an exit code, the captured output, `done`, an interpreter `cursor` and the files
the slice changed under a carry root. It also reads files with `readFile` and `listFiles`, and
`close` ends it.

### WebAssembly Interpreter

`phpWasmInterpreter({ factory, wasm, imports?, setup?, shims?, ini? })` is a `PhpInterpreter` over a
`php-wasm` build. `setup` receives the module before PHP starts, so a host can install the functions
its PHP calls, such as a database bridge. `ini` adds `php.ini` lines.

`shims` is PHP required before every script, for extensions the build lacks. Pass one source or a
list. Each source is a whole file with its own `<?php` tag, and a list is required in order.

```ts
import { phpWasmInterpreter } from '@drupflare/buildsmith/php';

declare const factory: unknown;
declare const wasm: WebAssembly.Module;

const interpreter = phpWasmInterpreter({
	factory,
	wasm,
	shims: ['<?php function gettext(string $text) { return $text; }'],
	ini: ['opcache.enable=0']
});
```

### Carry Roots

Files written under a carry root survive between calls. `DEFAULT_CARRY_ROOTS` holds
`sites/default/files` and `/tmp`. `drupalCarryRoots(webroot, siteDir?)` returns the files directory,
the settings file and `/tmp` for a Drupal site.

### Slices, Deadlines and Resume

One `run` call boots the interpreter once and loops over slices. It stops when the script finishes,
when the job's `deadlineMs` passes on the injected clock, or when the signal aborts. The deadline
is also a timer, so a slice that never returns is abandoned, and the call returns the last committed
state.

The CMS installs default to a `deadlineMs` of 10 minutes. An interpreter that runs the whole script
in one synchronous call cannot be interrupted, so a shorter deadline only throws away a result.

A Durable Object is reset when a storage write stays unconfirmed for 30 seconds, and a blocked
thread confirms nothing. Two options of `phpWasmInterpreter` keep a long script under that:

- `slicePolls` pauses the script after that many of the engine's interrupt polls and resumes it in
  the same instance, so no second interpreter takes memory. It needs a build with the
  `zend_wasm_slice_arm` export and the `cfw_park_run` function, such as the Worker's. A budget of
  4,000,000 keeps each slice of a stock Drupal install near 4 seconds on a laptop.
- `settle: () => ctx.storage.sync()` is awaited before the mount and before each slice.

A job's `onSlice` gets what each slice printed and is awaited before the next one. The Drupal
install uses it to report the installer task it has reached, so a progress bar moves while PHP
runs.

A mounted stock Drupal tree is 56 MB, which with PHP's own memory is more than a Worker has. With
`readSync`, the mount holds names and sizes and reads each file when PHP opens it, keeping 4 MB of
recent ones. Over a Durable Object, pass `(entry) => blobs.getSync(entry.digest!)!` from
`createDoBlobStore`.

An early stop returns `done: false` with a `cursor`. The cursor holds the interpreter's position
and the digest of each carried file that differs from the tree. The next call boots, restores those
files and continues. A cursor this runner did not write raises `IntegrityMismatch`.

### Input, Secrets and Outputs

Input JSON is written to a file under `runDir`, which defaults to `/.buildsmith`. PHP reads its
path from `BUILDSMITH_INPUT`, and nothing passes through a shell. The input file is the only place
secret values are written.

A job names its secrets in `job.secrets`. Each name needs a non-empty string at `input.secrets`,
or the run raises `PolicyDenied`. Every secret value is replaced by `[redacted:NAME]` in stdout,
stderr, events and errors.

Captured stdout and stderr each keep their last 1 MiB. A declared output that ends in `/` names a
directory, and every file under it is stored. `collectOutputs` returns the digest of each output and
the declared paths that are missing. A clean exit that leaves a declared output unwritten raises
`IntegrityMismatch`.

## Node Host

`@drupflare/buildsmith/hosts/node` imports Node modules. It is separate from the core, and the
core never imports it.

`createNativeRunner({ php, tmpRoot, host, keep?, onTree? })` writes the tree to a temporary
directory and runs the system `php` CLI on it. It uses the same prelude and input file as the wasm
runner, sets `memory_limit` from the job, and kills the process when `deadlineMs` passes. A killed
job returns exit code 124 with `done: true`, because a native process cannot resume. The child
process sees only `PATH`, `LANG` and `LC_ALL`. `keep` leaves the job directory in place for a caller
that inspects the site, and `onTree` receives the directory before PHP starts.

`nativeDbExporter({ sqlite3?, tmpRoot? })` dumps a database with the `sqlite3` CLI's `.dump`. The
default binary is `sqlite3`. It throws `ExecutionRequired` when the CLI exits non-zero, and
`BudgetExhausted` when the dump passes the bundle size cap.

```ts
import { createMemoryHost } from '@drupflare/buildsmith/hosts/memory';
import { createNativeRunner, nativeDbExporter } from '@drupflare/buildsmith/hosts/node';

const host = createMemoryHost();
const runner = createNativeRunner({ php: 'php', tmpRoot: '/tmp/buildsmith', host });
const exporter = nativeDbExporter({ sqlite3: 'sqlite3', tmpRoot: '/tmp/buildsmith' });
```
