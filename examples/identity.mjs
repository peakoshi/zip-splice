import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { openZip, spliceZip, ZipError } from '@peakoshi/zip-splice'
import { digest, zip } from '../test/zip-fixture.mjs'

const { bytes } = zip([
  { path: 'note.txt', data: 'original note' },
  { path: 'media.bin', data: Buffer.alloc(4 * 1024 ** 2, 0xa5) },
  { path: 'streamed.txt', data: 'descriptor-backed data', method: 8, descriptor: 16 },
])
const source = new Blob([bytes])
const index = await openZip(source)
const edit = { path: 'note.txt', data: new Blob(['revised note']), expectedDigest: digest('original note') }
const { blob, receipt } = await spliceZip(index, [edit], { maxGrowth: 0 })

async function recordDigest(archive, { start, end }) {
  const hash = createHash('sha256')
  for await (const chunk of archive.slice(start, end).stream()) hash.update(chunk)
  return hash.digest('hex')
}

for (const { path, input, output } of receipt.untouched) {
  const before = await recordDigest(source, input)
  assert.equal(await recordDigest(blob, output), before)
  console.log(`${path} SHA-256 match ${before}`)
}

await assert.rejects(
  spliceZip(index, [{ ...edit, expectedDigest: digest('stale note') }], { maxGrowth: 0 }),
  error => error instanceof ZipError && error.code === 'digest',
)
console.log('Stale digest rejected')
console.log(`Index bytes read ${index.indexBytesRead}; edit source bytes read ${receipt.sourceBytesRead}`)
