# Migrate

Migrate reads a live source host, such as a server that runs a Drupal site, and plans what to copy
from it. This page covers two parts: the archive planner that names what a copy takes, and the
read-only allow-list that every remote command passes before it reaches the host. The rest of
`@drupflare/buildsmith/migrate`, which covers the survey, the plan and the site database, is not
described here.

Migrate never opens a connection itself. The caller supplies a `Transport`, which runs one command
on the source host and returns its output:

```text
interface Transport {
	readonly label: string;
	exec(command: string): Promise<CommandResult & { unknown?: UnknownOutcome }>;
	download(command: string, out: string): Promise<Capture>;
}
```

A host implements it over its own SSH. A transcript replay or a fixture can implement it as well, so
a plan can be tested without a server.

## Archive Planning

`planArchive(transport, request)` plans one tar of the paths a request names. It does not create the
archive. It returns the command the caller runs.

```ts
import { planArchive, readOnlyTransport, type Transport } from '@drupflare/buildsmith/migrate';

declare const transport: Transport;

const plan = await planArchive(readOnlyTransport(transport), {
	base: '/var/www/site',
	paths: ['web/sites/default/files'],
	projectRoot: '/var/www/site'
});

console.log(plan.command, plan.skipped.length);
```

A request has these fields:

| Field         | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| `base`        | The directory the archive's paths are relative to                          |
| `paths`       | The paths to archive, relative to `base`                                   |
| `projectRoot` | A link that leads outside this directory is not followed                   |
| `allow`       | Further directories a link may lead into, such as a shared files directory |
| `gzip`        | Compress the output with gzip                                              |

The planner walks each path and lists its links, then resolves every link with `readlink -f`. A
link is followed only when its target sits under `projectRoot` or an `allow` directory. Following
links one by one keeps `tar -h` from reading any file the source user can read, whether or not the
project owns it.

The plan holds four lists:

- `command` is one `tar` that writes the archive to stdout, or `null` when no requested path is
  present.
- `paths` names the requested paths the archive holds.
- `followed` lists each link the archive follows, with its target.
- `skipped` lists each path the archive leaves out, with the reason.

| Reason       | Why a path is left out                                         |
| ------------ | -------------------------------------------------------------- |
| `outside`    | A link leads outside `projectRoot` and the `allow` directories |
| `secret`     | The name, or the target's name, says it holds a credential     |
| `missing`    | A link is dead                                                 |
| `loop`       | A link leads back into a directory it was reached from         |
| `unreadable` | A listing or a path could not be read                          |
| `vendored`   | The path is under `node_modules` or `.git`                     |

A file is a secret when its name matches one of these: `.env` files, `.key`, `.p12` and `.pfx`
files, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `auth.json`, `.npmrc` and `.htpasswd`.

Two groups also depend on where the file sits:

- `settings*.php`, `wp-config*.php` and `configuration.php`, with their backup suffixes, unless they
  are inside a package directory such as `vendor/`, `modules/` or `plugins/`, where the name is code.
- `.pem` files, except those under `vendor/` and public certificate bundles such as `cacert.pem`.

`isSecretPath(path)` applies the same test to a path relative to the site.

The `command` carries an `--exclude=` for each skipped path, and for `node_modules` and `.git`, so the
archive does not hold a file the plan refused. A path that was refused is not named in `paths`, because an exclude that matched it
would also match the deeper paths below it.

### Site Code

`planCodeArchive(transport, site, options?)` plans the code of one Drupal site, laid out as an upload
of the project. It archives `modules`, `themes`, `profiles` and `libraries` under the docroot, the same
directories under `sites/<name>/` for each name in `siteDirs` and the two Composer files. It leaves
`vendor/` and core out, because the target installs them from `composer.lock`.

```ts
import { planCodeArchive, readOnlyTransport, type Transport } from '@drupflare/buildsmith/migrate';

declare const transport: Transport;

const code = await planCodeArchive(readOnlyTransport(transport), {
	docroot: '/var/www/site/web',
	composerRoot: '/var/www/site',
	siteDirs: ['default']
});

console.log(code.command, code.skipped);
```

`composerRoot` is the directory that holds `composer.json`. It is the docroot or its parent. When it is
`null`, the docroot is used. The archive paths are prefixed with the docroot's place under that root,
so the archive looks like the project.

## Read-Only Allow-List

Every remote command the planner builds is checked against a list before it runs.
`readOnlyTransport(inner)` wraps a `Transport`. It calls `refuseRemote` on each command, and throws
before the command reaches the host when the check refuses it. The refusal raises `UnsupportedFeature`
and names the reason and the command.

`refuseRemote(command)` returns the reason a command is refused, or `null` when it only reads. The
rule is a list, not a filter: a command passes only when every segment is a program and a form the
list names. A form the list does not name is refused, even when it looks harmless.

These are the programs the list allows, with the forms it allows:

| Program     | Allowed forms                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `cd`        | One absolute path, only as the first segment                                                           |
| `ls`        | One directory: web server config, a `sites` directory or a `vendor/bin` directory                      |
| `cat`       | The settings files, `composer.lock`, `.htaccess` copies and web server config files                    |
| `find`      | Fixed forms with an absolute path, such as `-type f`, `-maxdepth 0 -type d`, and `-print0` forms       |
| `tar`       | A create to stdout, with `-` as the archive, and the excludes and paths the planner names              |
| `readlink`  | `-f` with one absolute path                                                                            |
| `du`        | `-sk` with one absolute path                                                                           |
| `wc`        | `-l` only, and only after `find`                                                                       |
| `php`       | `-v` or `-m`                                                                                           |
| `id`        | `-u`                                                                                                   |
| `redis-cli` | `--scan`, or the one fixed script that reads the app keys                                              |
| `runuser`   | `-u <user> -- <project drush>` with a read-only drush subcommand                                       |
| `drush`     | `--version`, `status`, `pm:list`, `sql:query` with a single `SELECT`, `sql:dump` without a result file |

Segments join with `&&`. A pipe is allowed in one place only: `find ... | wc -l`.

`shellWords(command)` splits a command into words and returns `null` for anything a shell reads with
a second meaning. Redirection, separators, command substitution, a background `&`, a single quote,
a backslash outside double quotes and a glob character all return `null`, and the check refuses them.

The list is the only path to the host. Code that builds a command must go through a function this
page names, or pass its command through `readOnlyTransport`. A command the list does not know is
refused, and the caller sees the reason.

## Limits

- The planner runs `find` and `readlink` on the source host for each path and each link. A large
  tree takes one command for each of them.
- A skipped path whose name holds `*`, `?`, `[` or `]` cannot be excluded, because tar reads the name
  as a pattern. The planner raises `UnsupportedFeature` for it.
- A name with a double quote, a backslash, a dollar sign, a backtick or a newline cannot be named on
  the host. The planner raises `UnsupportedFeature` and asks the caller to rename the file.
