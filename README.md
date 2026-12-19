# @peakoshi/zip-splice

[![CI](https://github.com/peakoshi/zip-splice/actions/workflows/ci.yml/badge.svg)](https://github.com/peakoshi/zip-splice/actions/workflows/ci.yml)

Add or replace entries in a ZIP archive while preserving every untouched entry's complete local record byte for byte (local header, extra fields, compressed payload, and data descriptor). Output is a `Blob` assembled from slices of the original archive plus the new stored records and relocated central directory, with zero runtime dependencies.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/splice-identity-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/splice-identity-light.png">
  <img alt="Byte-range identity diagram showing untouched ZIP local records matching SHA-256 after splicing note.txt" src="docs/splice-identity-light.png" width="100%">
</picture>

## Install

Add the [GitHub release](https://github.com/peakoshi/zip-splice/releases/tag/v0.1.0) to your project. It includes the compiled library and TypeScript declarations.

```sh
npm install https://github.com/peakoshi/zip-splice/releases/download/v0.1.0/peakoshi-zip-splice-0.1.0.tgz
```

## Runnable identity demo

Clone the repository and run the built-in example to build a 4 MiB test ZIP, replace `note.txt`, verify matching SHA-256 digests on the untouched stored media and descriptor-backed DEFLATE records, and confirm a stale digest is rejected:

```sh
npm ci && npm run example
```

```text
media.bin SHA-256 match 94068b0bee0aa7e142cb1229f793341b178154f35820a813191f85475be6b27d
streamed.txt SHA-256 match 4e2e3e4597d63511705de686fd6c3457a93568b4d3aa35fed04027e7804374ac
Stale digest rejected
Index bytes read 65654; edit source bytes read 13
```

`indexBytesRead` covers reading the archive tail and central directory metadata. Untouched payloads are sliced without being decoded or recompressed; central directory offsets relocate and newly written or replaced entries are stored uncompressed.

## Quickstart

```js
import { openZip, readEntry, spliceZip, verifyEntry } from '@peakoshi/zip-splice'

// source is a Blob or Uint8Array containing a ZIP archive with notes.txt.
const index = await openZip(source, { limits: { maxReadBytes: 4 * 1024 * 1024 } })
const reviewedBytes = await readEntry(index, 'notes.txt')
const hash = await crypto.subtle.digest('SHA-256', reviewedBytes)
const expectedDigest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
const previous = await verifyEntry(index, 'notes.txt', expectedDigest)

const { blob, receipt } = await spliceZip(index, [{
  path: previous.path,
  expectedDigest,
  data: new Blob(['Updated notes\n']),
}], {
  maxGrowth: 4096,
  async validate({ data }) {
    return (await data.text()).endsWith('\n')
  },
})

const updated = await readEntry(await openZip(blob), 'notes.txt') // Uint8Array
```

Use `openZip(source)` to inspect entries and byte ranges. `readEntry` checks the declared decoded length and CRC32. `verifyEntry` also compares SHA-256 over the decoded bytes and returns a receipt. A patch with an `expectedDigest` replaces an existing file. Omit the digest to add a file at a new path. Replacement digests are verified against the original again before any validation callbacks run.

The validator receives the patch Blob, path, optional previous receipt, and abort signal. Returning `false` rejects the patch. A thrown error also stops the splice. The same `AbortSignal` option is available for opening, reading, and verification.

## Verify byte identity

The receipt identifies half-open input and output ranges for complete untouched local records. Hash both ranges in Node.js (with a `Blob` source):

```js
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

async function sha256(blob, { start, end }) {
  const hash = createHash('sha256')
  for await (const chunk of blob.slice(start, end).stream()) hash.update(chunk)
  return hash.digest('hex')
}

for (const { path, input, output } of receipt.untouched) {
  assert.equal(await sha256(source, input), await sha256(blob, output), path)
}
```

## Writing the result to disk

Write the output to a **new file**. A result built from `fs.openAsBlob` still reads unchanged ranges from the source ZIP as you stream it. Opening that same path for writing can truncate the original before those reads finish. Verify the new ZIP before replacing the original.

On Windows, archives made with Windows PowerShell 5.1 `Compress-Archive` can contain backslashes in nested paths. The reader rejects those paths. Create the ZIP with forward slashes, for example with PowerShell 7.

## Budgets

`openZip` accepts overrides for the exported `defaultLimits`. The index carries those limits into later operations.

- **Indexing** caps archive size (16 GiB), metadata reads (128 MiB), central directory size (64 MiB), entry count (100,000), and filename size (4 KiB).
- **Declarations** cap total decoded size (32 GiB) and individual compression ratios (1,000 to 1).
- **Reading** caps each decoded entry at 32 MiB. Per operation, the combined compressed and decoded read budgets are 64 MiB each. During splicing, the combined budgets cover all replaced originals.
- **Writing** caps the replacement bytes at 32 MiB per entry and 64 MiB total. The required `maxGrowth` sets the maximum allowed net increase in serialized archive size in bytes, including metadata. Use zero to allow only same-size or smaller results. Preflight runs before entry verification or application validation.

`index.indexBytesRead` counts bytes fetched during metadata reads, including the archive tail. `receipt.sourceBytesRead` counts the compressed bytes of the replaced originals. These counts exclude caller reads such as validator or receipt checks. Use Blob input for large archives. Uint8Array input is snapshotted in memory.

## ZIP and platform support

ZIP64 size and offset fields, ZIP64 directory trailers, and signed or unsigned data descriptors with 32-bit or 64-bit sizes are supported. Reads support stored and raw DEFLATE entries. Other compression methods can pass through untouched when their headers meet the supported layout. New and replaced data is stored uncompressed. Replacements retain the original path, DOS timestamp, central comment, and attributes. The writer rebuilds their extras and descriptor metadata. Archive comments are preserved.

Paths are case-sensitive. Names use flagged UTF-8 or CP437. Unicode path extras must agree with the primary name. The package rejects unsafe paths, duplicates, file/directory conflicts, encrypted and split archives, Unix special files, prefixed archives, and layouts with unclaimed bytes between records or a ZIP64 extensible data sector.

Requires Node.js 22+ or a runtime with `Blob`, Web Streams, Web Crypto, and raw `DecompressionStream` support for DEFLATE reads. Use `blob.stream()` to consume the output without allocating one archive-sized buffer. Node.js imposes a 4 GiB minus one byte cap on input and output because its native Blob slicing uses 32-bit offsets. If using `fs.openAsBlob`, check the file size before opening. [Node.js Blob size issue](https://github.com/nodejs/node/issues/52585)

Format reference: [PKWARE ZIP APPNOTE](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT). Licensed under [Apache-2.0](LICENSE).
