# Compression

The storage module applies a compression policy to the blobs it writes and packs many small files
into a few large blobs. `createCompressedBlobStore` wraps a `BlobStore` and encodes each blob under
a `CompressionPolicy`. `writePack`, `openPack` and `readPackMember` store a tree of files as cells
and read one member back without reading its neighbors.

## Policy

A `CompressionPolicy` has a `mode`:

- `auto` stores a blob compressed when compression shrinks it, and raw otherwise. Blobs under 4 KiB
  stay raw. So do blobs whose first bytes show an existing compressed format (gzip, zip, PNG, JPEG,
  GIF, WebP, WOFF2, zstd, xz, bzip2, 7z), and blobs whose first 64 KiB do not shrink to 95 percent
  of their size. The decision reads content, never the file name.
- `none` stores every blob raw.
- `required` always compresses. It tries each codec in `codecs` in order and keeps the first one
  whose output fits `maxStoredBytes`. When no codec fits, it fails with `BudgetExhausted`. When no
  codec in the list is available, it fails with `UnsupportedFeature`. It never drops content.

`codecs` names the preferred codecs, most preferred first. `gzip` and `deflate` come from the
platform streams and need no host support. `zstd` and `br` need the host to supply them. In `auto`
mode a codec the host lacks is skipped and the store falls back to gzip. `maxExpandedBytes` caps the
size of any blob the store reads or writes.

## Records

A `put` returns a `StoredRecord`. The record carries the logical digest of the content, the SHA-256
digest of the encoded bytes, the codec, the codec version, and both sizes. The record is the key:
an encoded blob has its own digest, so the store cannot key it by the content digest alone. Keep
the record wherever the caller keeps its references, such as a manifest.

`read(record)` checks the stored bytes against `stored` and the decoded content against `digest`.
It inflates no further than `size`, so a record that claims a small size stops a decompression bomb
early. It returns `null` when the store does not hold the blob.

Pass `algorithm: 'sha1'` to `put` when the content identity is a Git object ID. Pass `expected` to
reject content that does not match a digest you already hold.

```ts
import { createCompressedBlobStore, createMemoryBlobStore } from '@drupflare/buildsmith/storage';

const store = createCompressedBlobStore(createMemoryBlobStore(), {
	policy: { mode: 'auto', codecs: ['gzip'] }
});

export async function roundTrip(bytes: Uint8Array): Promise<Uint8Array | null> {
	const record = await store.put(new Blob([bytes]).stream());
	return store.read(record);
}
```

## Host codecs

Zstd and brotli come from the host. Pass a `CodecRegistry` and the version each codec writes into
records:

```ts
import type { CodecRegistry } from '@drupflare/buildsmith/core';
import type { HostCodecs } from '@drupflare/buildsmith/storage';

// your zstd and brotli bindings
declare const registry: CodecRegistry;

const host: HostCodecs = { registry, versions: { zstd: '1.5', br: '1.1' } };
```

The version in a record must match the version the reader has. A reader that has a different
version fails with `UnsupportedFeature` and does not guess at the format. Pass the same `host` to
`createCompressedBlobStore` as `host`, or to `writePack` and `readPackMember` as `host`.

## Packs

A pack is a set of members in cells. Each member is encoded on its own, so reading one member does
not inflate the others. Members fill a cell in the order they were passed until the next member would pass
`cellBytes`, which defaults to 4 MiB. A member larger than a cell takes a cell alone. Each cell is
one raw blob, and a member is a range of that blob.

The index is a small JSON blob. It lists the cells and, for each member, its path, record and
position. `writePack` returns the index digest, which names the pack. `openPack` checks the index
against that digest and builds a map from path to member. `readPackMember` makes one range read for
the member's stored bytes, then checks and decodes them.

```ts
import {
	createMemoryBlobStore,
	openPack,
	readPackMember,
	writePack
} from '@drupflare/buildsmith/storage';

const blobs = createMemoryBlobStore();
const encoder = new TextEncoder();

export async function packAndRead(): Promise<Uint8Array | null> {
	const { digest } = await writePack(
		blobs,
		[{ path: 'web/index.php', bytes: encoder.encode('<?php\n') }],
		{ policy: { mode: 'auto' }, cellBytes: 64 * 1024 }
	);
	const pack = await openPack(blobs, digest);
	return readPackMember(blobs, pack, 'web/index.php');
}
```

A pack refuses two files at one path. It fails with `Conflict` and does not keep one of them.

## Errors

| Code                 | Raised when                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `IntegrityMismatch`  | Stored or content bytes hash to another digest, the index hashes to another digest, or a cell the index names is missing. |
| `BudgetExhausted`    | Content passes the input limit, a decode passes the record size, or no codec fits `maxStoredBytes`.                       |
| `UnsupportedFeature` | No codec in a `required` policy is available, a host codec is missing, or the codec version differs from the record.      |
| `Conflict`           | A pack gets two files at one path.                                                                                        |

`put`, `read`, `writePack` and `readPackMember` accept an `AbortSignal`. An aborted signal stops the
operation and cancels any stream it is reading. `writePack` stops before it writes the cell that was
in progress, so a cancelled write leaves complete cells behind and no index.
