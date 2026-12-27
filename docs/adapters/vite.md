# Vite

`buildVite` runs the build that `vite build` would run for a theme, without Node. The caller passes the project tree, a `BuildConfig` read from the Vite config, and the bundler, Tailwind and Lightning CSS. It returns the built files as tree entries and the manifest.

```ts
import { buildVite, type BuildViteOptions } from '@drupflare/buildsmith/vite';

declare const project: BuildViteOptions['project'];
declare const config: BuildViteOptions['config'];
declare const host: BuildViteOptions['host'];
declare const bundler: BuildViteOptions['bundler'];
declare const tailwind: BuildViteOptions['tailwind'];
declare const css: BuildViteOptions['css'];

const result = await buildVite({ project, config, host, bundler, tailwind, css });
```

## Inputs

- `project`: the tree entries, a `read` function, and `dir`, the directory of the vite config inside the tree.
- `config`: a `BuildConfig`. `readViteConfig` reads it from the config file; it fills `root`, `outDir`, `assetsDir`, `manifest`, `input`, `publicDir`, `target`, `alias`, `define`, `minify`, `base` and the known plugins. The Vite root is `config.root` inside `project.dir`.
- `onEvent`: optional. Receives stage lines for each entry, plugin and output step, a counted bar while writing outputs, and one error line with the reason on failure.
- `host.blobs`: where the output bytes are stored.
- `bundler`: rolldown's `rolldown` function. Use `rolldown` on Node or Bun and `@rolldown/workerd` in a Worker.
- `tailwind`: Tailwind's `compile`. Needed when a stylesheet imports Tailwind or uses one of its at-rules.
- `css`: Lightning CSS `transform`, native or wasm.
- `isolate`: optional. `{ loader, compatibilityDate, env? }`, where `loader` is a Worker Loader binding. It runs the project plugins the build cannot read, as described under Project plugins.

## Project plugins

A project plugin in `plugins` is settled by the first of these steps that applies:

1. Literal values. The reader reads what the config states.
2. Committed files. A plugin whose hooks only write files already in the tree is skipped, and the build uses those files as committed.
3. Own build. The known plugins (`laravel`, `tailwind`, `wordpress`, `wordpress-theme-json`) are built by Buildsmith.
4. Isolate. With `isolate`, the plugin's `config`, `configResolved` and `buildStart` hooks run in an isolate, and the files they write are laid over the tree. A plugin with any other hook is not run.

A plugin that no step settles follows its hooks:

- When `buildStart` is its only build hook, the build skips it. This happens with no `isolate`, or when the isolate run fails. The build adds a line to `warnings` and emits a `warn` event that names the plugin and the reason, and it uses the plugin's files as committed. When the reason says a file is not in the tree, the build runs without that file.
- Any other hook (`config`, `transform`, `generateBundle`, and so on) refuses the build, because it can change the output.

## Refusals

`buildVite` throws `ViteBuildRefused` before it writes anything when:

- the config has a residual with `needed: true` that is not a skipped `buildStart`-only plugin, such as a function-valued `assetFileNames`, or a plugin with a `config` or `transform` hook that the build cannot read;
- the config uses a plugin the build does not run yet. `vue` and `react` are refused by name.

The error carries the residual list, each with its file and line.

`buildVite` also throws a `BuildsmithError` (`PolicyDenied`) before it writes anything when an output path (`root`, `outDir`, `assetsDir`, `manifest`, `publicDir`, or a laravel directory) is absolute, has a `..` or `.` segment, or has a `.git` segment in any case. Every output path is checked again before it is returned.

`target` sets the JavaScript transform target. Lightning CSS takes its targets from the `chrome`, `edge`, `firefox` and `safari` entries of `target`, lowest version each; without them CSS keeps its default targets.

`publicDir` files are copied to the output root unhashed and left out of the manifest. A build output with the same path wins.

Imports resolve through each package's `browser` object (file and bare-name entries), as Vite does for a browser build.

## Plugins

- `laravel`: when the config leaves `base` out, sets it to `ASSET_URL` plus the build directory, as laravel-vite-plugin does. `ASSET_URL` comes from `env`; the reader does not read `.env` files, so a project that sets it there must pass it in `env`. It writes the manifest with Laravel's keys and copies the `assets` globs into the output. Dotfiles are skipped.
- `tailwind`: scans the project's text files for candidates, honoring the `@source` lines Tailwind reports, and compiles the stylesheet. Stylesheets are not scanned.
- `wordpress`: a `@wordpress/*` import reads the global `wp` object, and each entry with such imports gets a `<name>.deps.json` file of script handles.
- `wordpress-theme-json`: writes `assets/theme.json` from the project's `theme.json`, with the palette, font families, font sizes and radii taken from the compiled Tailwind theme.

## Output

Files are hashed under `outDir` and `assetsDir`. CSS and JS entries, laravel assets and the deps files go into the manifest. Keys are sorted, and each entry has the fields Vite writes: `file`, `src`, `isEntry`, `name`, `names` for stylesheets, and `imports` when the entry has any.

## Not built

- JS that imports CSS. Put the CSS in its own entry.
- Shared chunks and assets imported from JS. They are written but left out of the manifest, and the result lists a warning for each.
- Source maps.
- `url()` references inside an `@import`ed stylesheet resolve against the entry file, not the imported file.
- Dev server settings. They do not affect `vite build`.
