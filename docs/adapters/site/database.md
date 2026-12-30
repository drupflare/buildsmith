# Database Dumps

The db module converts a SQL dump between MySQL or MariaDB and SQLite, and converts a plain
PostgreSQL `pg_dump` into SQLite. It works on text or bytes and runs in a Worker without
`nodejs_compat`. It is the converter of `@drupflare/anachron`, re-exported here.

`convertDump(text, options)` takes a dump as a string. `convertDumpBytes(bytes, options)` takes the
same dump as a `Uint8Array` and decodes it by the charset the dump declares. Both return a
`ConvertResult`.

```ts
import { convertDump, convertDumpBytes } from '@drupflare/buildsmith/db';

declare const mysqlText: string;
declare const mysqlBytes: Uint8Array;

const sqlite = convertDump(mysqlText, { from: 'mysql', to: 'sqlite' });
console.log(sqlite.sql, sqlite.lossy, sqlite.skipped);

const fromBytes = convertDumpBytes(mysqlBytes, { from: 'mysql', to: 'sqlite' });
```

## Options

- `from` and `to` name the dialects: `mysql`, `sqlite` or `pgsql`. A `pgsql` source converts to
  `sqlite` only, and `pgsql` cannot be a target.
- `skipUnsupported` records a statement this converter cannot represent in `skipped` and goes on.
  The default refuses the whole dump at the first one.
- `maxStatementChars` refuses a statement wider than this many characters. When the target is
  SQLite, the default is 100,000, the most a Durable Object accepts in one statement. Set `0` to
  turn the ceiling off.
- `splitRows` writes one INSERT per row. It is on by default when the target is SQLite.

## The result

- `sql` is the converted dump. `statements` counts the statements in it.
- `tables`, `indexes` and `rows` count what was converted.
- `skipped` lists each statement that was not converted, with the reason and the first 160
  characters of it.
- `lossy` lists conversions that succeeded but do not round-trip. Each entry names the table and
  the column, and says what changed.
- `overLimit` lists rows refused for width, by table, with the widest one measured.

Nothing is dropped without an entry in `skipped` or `lossy`.

## Refusals

A refusal throws a `ConvertError` with the code `UnsupportedFeature`. Its `detail.statement`
holds the start of the statement; `importSite` reports the same refusal as a `BuildsmithError`. The converter refuses rather than guesses. It refuses:

- a view, trigger, routine or event, including one inside a `/*!` comment;
- a column type with no SQLite storage class;
- an `ALTER TABLE` beyond the key and serial forms a PostgreSQL dump uses;
- a `CHECK` constraint, or a foreign key with a form it does not read;
- an unterminated string, or a PostgreSQL value that is not a literal;
- bytes that are not valid for the charset the dump declares;
- a latin1 dump with a serialized PHP string on a line of non-ASCII text.

The last refusal exists because a PHP serialized string records its length in bytes. Transcoding
latin1 to UTF-8 changes that count, so the value would be written with a wrong length.

## Types and values

MySQL types map to SQLite storage classes. Integers become `INTEGER`, text becomes `TEXT`, and
binary becomes `BLOB`. The converter writes text and binary back out at their wider forms, so a
MySQL `TEXT` column does not truncate at 65,535 bytes.

An unsigned `BIGINT` column is declared with no type affinity. SQLite would otherwise convert a
digit string above 2^63-1 to a `REAL` and lose the digits. Such a value is written as text, and
the converter records it in `lossy`.

A MySQL `AUTO_INCREMENT` column becomes `INTEGER PRIMARY KEY AUTOINCREMENT` only when it is the
whole primary key. On any other column the converter drops the generated values and records the
column in `lossy`.

A case-insensitive collation is dropped, because SQLite compares text case-sensitively. The
converter records it once per table in `lossy`.

`_binary '...'` values are written as their bytes. A MySQL double-quoted string is a string value,
not an identifier.
