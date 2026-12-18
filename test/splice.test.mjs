import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { openAsBlob } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { defaultLimits, openZip, readEntry, spliceZip, verifyEntry, ZipError } from '@peakoshi/zip-splice'
import { moveCentral, archiveEnd } from '../dist/write-records.js'
import { digest, end, extra, range, records, zip } from './zip-fixture.mjs'

const bytes = text => Buffer.from(text)
const code = expected => error => error instanceof ZipError && error.code === expected
const patch = (path, before, after) => ({ path, data: bytes(after), expectedDigest: digest(before) })

test('preserves complete local bytes and relocates metadata in both classic and ZIP64 directories', async () => {
  const custom = extra(0xf001, bytes('distinct metadata'))
  const archive = zip([
    { path: 'edit.txt', data: 'old text', method: 8, descriptor: 16, sizes64: false, comment: 'edit note' },
    { path: 'large.bin', data: Buffer.alloc(2 ** 20, 0xa5), localExtra: custom },
    { path: 'unsigned.bin', data: 'unsigned', descriptor: 12, centralExtra: custom },
    { path: 'signed.bin', data: 'signed', descriptor: 16, method: 8 },
    { path: 'wide-unsigned.bin', data: 'wide unsigned', descriptor: 20, sizes64: true },
    { path: 'wide-signed.bin', data: 'wide signed', descriptor: 24, sizes64: true, offset64: true, disk64: true },
    { path: 'forced-local64.bin', data: 'forced local64', local64: true },
    { path: 'folder/' },
  ], { zip64: true, comment: 'archive note', reverseDirectory: true })
  const source = new Blob([archive.bytes])
  const index = await openZip(source)
  assert.ok(index.indexBytesRead < source.size)
  assert.deepEqual(index.entries.map(entry => entry.path), [
    'folder/', 'forced-local64.bin', 'wide-signed.bin', 'wide-unsigned.bin',
    'signed.bin', 'unsigned.bin', 'large.bin', 'edit.txt',
  ])
  const calls = []
  const result = await spliceZip(index, [
    patch('edit.txt', 'old text', 'entirely new text'.repeat(10)),
    { path: 'folder/new.txt', data: new Blob(['new node']) },
  ], {
    maxGrowth: 1024,
    async validate({ path, data, previous }) {
      calls.push(path)
      assert.ok((await data.text()).length)
      assert.equal(previous?.digest, path === 'edit.txt' ? digest('old text') : undefined)
    },
  })
  assert.deepEqual(calls, ['edit.txt', 'folder/new.txt'])
  assert.equal(result.receipt.inputBytes, source.size)
  assert.equal(result.receipt.outputBytes, result.blob.size)
  assert.equal(result.receipt.growthBytes, result.blob.size - source.size)
  assert.equal(result.receipt.sourceBytesRead, index.entries.at(-1).compressedSize)
  const output = await openZip(result.blob)
  assert.deepEqual(output.entries.map(entry => entry.path), [...index.entries.map(entry => entry.path), 'folder/new.txt'])
  assert.equal(Buffer.from(await readEntry(output, 'edit.txt')).toString(), 'entirely new text'.repeat(10))
  assert.equal(Buffer.from(await readEntry(output, 'folder/new.txt')).toString(), 'new node')
  assert.equal(output.entries.find(entry => entry.path === 'edit.txt').descriptorBytes, 0)
  assert.equal(result.receipt.untouched.length, 7)
  for (const item of result.receipt.untouched) {
    const before = await range(source, item.input)
    const after = await range(result.blob, item.output)
    assert.deepEqual(after, before, item.path)
    assert.deepEqual(output.entries.find(entry => entry.path === item.path).localRecord, item.output)
    assert.notEqual(item.input.start, item.output.start)
  }
  const trailer = Buffer.from(await result.blob.slice(-('archive note'.length + 22 + 76)).arrayBuffer())
  assert.equal(trailer.readUInt32LE(0), 0x06064b50)
  assert.equal(trailer.subarray(-'archive note'.length).toString(), 'archive note')
})

test('reads byte views safely, verifies CRC and SHA-256, and exposes an immutable index', async () => {
  const { bytes: input } = zip([
    { path: 'café.txt', data: 'deflated payload', method: 8 },
    { path: Buffer.from([0x82, 0x2e, 0x62]), data: 'legacy', utf8: false },
  ])
  const wrapped = Buffer.concat([bytes('prefix'), input, bytes('suffix')]).subarray(6, 6 + input.length)
  const promise = openZip(wrapped)
  wrapped.fill(0)
  const index = await promise
  assert.equal(index.byteLength, input.length)
  assert.ok(Object.isFrozen(index) && Object.isFrozen(index.entries[0].localRecord))
  const saved = await verifyEntry(index, 'café.txt', digest('deflated payload').toUpperCase())
  assert.equal(saved.digest, digest('deflated payload'))
  assert.equal(saved.crc32, crc32('deflated payload'))
  assert.equal(saved.decodedBytes, 'deflated payload'.length)
  assert.equal(Buffer.from(await readEntry(index, 'é.b')).toString(), 'legacy')
  const legacy = await spliceZip(index, [patch('é.b', 'legacy', 'updated')], { maxGrowth: 10 })
  assert.equal(Buffer.from(await readEntry(await openZip(legacy.blob), 'é.b')).toString(), 'updated')
  await assert.rejects(verifyEntry(index, 'café.txt', '0'.repeat(64)), code('digest'))
  await assert.rejects(verifyEntry(index, 'café.txt', 'missing digest'), TypeError)
  await assert.rejects(readEntry(index, 'absent.txt'), code('missing'))
  await assert.rejects(readEntry({ ...index }, 'café.txt'), TypeError)
})

test('negative controls detect a CRC change, invalid DEFLATE, and false expanded lengths', async () => {
  const stored = zip([{ path: 'x', data: 'original' }])
  stored.bytes[stored.members[0].dataAt] ^= 1
  await assert.rejects(readEntry(await openZip(stored.bytes), 'x'), code('crc'))

  const compressed = zip([{ path: 'x', data: 'original', method: 8 }])
  compressed.bytes[compressed.members[0].dataAt] = 0xff
  await assert.rejects(readEntry(await openZip(compressed.bytes), 'x'), code('inflate'))
  for (const size of [1, 256]) {
    const bad = await openZip(zip([{ path: 'x', data: 'original', method: 8, size }]).bytes)
    await assert.rejects(readEntry(bad, 'x'), code('format'))
  }
})

test('preflights exact growth and rejects stale edits before invoking any validator', async () => {
  const { bytes: input } = zip([{ path: 'x', data: 'before' }, { path: 'y', data: 'before' }])
  const index = await openZip(input)
  let called = 0
  const validate = () => { called++ }
  const edits = [patch('x', 'before', 'longer by six'), patch('y', 'before', 'before')]
  const first = await spliceZip(index, edits, { maxGrowth: 7, validate })
  assert.equal(first.receipt.growthBytes, 7)
  assert.equal(called, 2)
  called = 0
  await assert.rejects(spliceZip(index, edits, { maxGrowth: 6, validate }), code('growth'))
  await assert.rejects(spliceZip(index, [
    edits[0], patch('y', 'stale snapshot', 'before'),
  ], { maxGrowth: 7, validate }), code('digest'))
  assert.equal(called, 0)
  const corrupt = zip([{ path: 'x', data: 'before' }])
  corrupt.bytes[corrupt.members[0].dataAt] ^= 1
  const damaged = await openZip(corrupt.bytes)
  await assert.rejects(spliceZip(damaged, [edits[0]], { maxGrowth: 6 }), code('growth'))
  await assert.rejects(spliceZip(damaged, [edits[0]], { maxGrowth: 7 }), code('crc'))
  await assert.rejects(spliceZip(index, edits, { maxGrowth: 7, validate: () => false }), code('validation'))
  await assert.rejects(spliceZip(index, [{ path: 'x', data: bytes('no digest') }], { maxGrowth: 7 }), code('exists'))
  await assert.rejects(spliceZip(index, [patch('z', '', '')], { maxGrowth: 7 }), code('missing'))
  const shrink = await spliceZip(index, [patch('x', 'before', '')], { maxGrowth: 0 })
  assert.equal(shrink.receipt.growthBytes, -6)
  const noChange = await spliceZip(index, [], { maxGrowth: 0 })
  assert.equal(noChange.receipt.sourceBytesRead, 0)
  assert.deepEqual(Buffer.from(await noChange.blob.arrayBuffer()), input)
})

test('budgets cap index reads, archive declarations, entry reads and cumulative patches', async () => {
  const fixture = zip([{ path: 'x', data: 'abcd' }, { path: 'yy', data: 'efgh' }])
  const open = limits => openZip(fixture.bytes, { limits })
  for (const limits of [
    { maxArchiveBytes: fixture.bytes.length - 1 }, { maxIndexBytes: fixture.bytes.length - 1 },
    { maxCentralDirectoryBytes: 1 }, { maxEntries: 1 }, { maxNameBytes: 1 },
    { maxTotalUncompressedBytes: 7 },
  ]) await assert.rejects(open(limits), code('limit'))
  assert.equal((await open({ maxIndexBytes: fixture.bytes.length })).indexBytesRead, fixture.bytes.length)
  const highRatio = zip([{ path: 'x', data: 'A'.repeat(300), method: 8 }])
  await assert.rejects(openZip(highRatio.bytes, { limits: { maxCompressionRatio: 2 } }), code('limit'))
  for (const limits of [{ maxEntryBytes: 3 }, { maxReadBytes: 3 }, { maxDecodedBytes: 3 }]) {
    await assert.rejects(readEntry(await open(limits), 'x'), code('limit'))
  }
  const edits = [patch('x', 'abcd', 'abcd'), patch('yy', 'efgh', 'efgh')]
  for (const limits of [{ maxReadBytes: 7 }, { maxDecodedBytes: 7 }, { maxPatchBytes: 7 }]) {
    await assert.rejects(spliceZip(await open(limits), edits, { maxGrowth: 0 }), code('limit'))
  }
  const cappedOutput = await open({ maxArchiveBytes: fixture.bytes.length })
  await assert.rejects(spliceZip(cappedOutput, [{ path: 'z', data: bytes('') }], { maxGrowth: 200 }), code('limit'))
  assert.ok(Object.isFrozen(defaultLimits))
  await assert.rejects(open({ maxEntries: Infinity }), TypeError)
})

test('rejects traversal, aliasing, duplicate entries and invalid requested paths', async () => {
  for (const path of ['../x', 'a/../x', '/absolute', 'C:/drive', 'a\\b', 'a//b', './x', 'x\0y', 'a./b', 'a /b']) {
    await assert.rejects(openZip(zip([{ path }]).bytes), code('path'))
  }
  for (const paths of [['same', 'same'], ['file', 'file/child'], ['dir/', 'dir'], ['a', 'a/b/c']]) {
    await assert.rejects(openZip(zip(paths.map(path => ({ path }))).bytes), code('duplicate'))
  }
  const alias = (raw, path) => {
    const header = Buffer.alloc(5)
    header[0] = 1
    header.writeUInt32LE(crc32(raw), 1)
    return extra(0x7075, Buffer.concat([header, bytes(path)]))
  }
  const raw = bytes('safe.txt')
  for (const header of ['localExtra', 'centralExtra']) {
    await assert.rejects(openZip(zip([{ path: raw, [header]: alias(raw, '../unsafe.txt') }]).bytes), code('path'))
    await openZip(zip([{ path: raw, [header]: alias(raw, 'safe.txt') }]).bytes)
  }
  await assert.rejects(openZip(zip([{ path: Buffer.from([0xff]), utf8: true }]).bytes), code('path'))
  const index = await openZip(zip([{ path: 'dir/file' }]).bytes)
  const add = path => ({ path, data: bytes('') })
  for (const path of ['../x', 'dir/', '\ud800']) {
    await assert.rejects(spliceZip(index, [add(path)], { maxGrowth: 500 }), code('path'))
  }
  for (const requests of [[add('dir')], [add('x'), add('x')], [add('x'), add('x/y')]]) {
    await assert.rejects(spliceZip(index, requests, { maxGrowth: 500 }), code('duplicate'))
  }
})

test('rejects inconsistent headers, offsets, descriptors and unrelated ZIP features', async () => {
  const spec = [{ path: 'first', data: 'payload', descriptor: 24, sizes64: true }, { path: 'second' }]
  for (const mutate of [
    ({ bytes }) => { bytes[30] ^= 1 },
    ({ bytes }) => { bytes[6] ^= 2 },
    ({ bytes, members }) => { bytes[members[0].dataEnd] ^= 1 },
    ({ bytes, members }) => { bytes[members[0].dataEnd + 4] ^= 1 },
    ({ bytes, members, centralAt }) => { bytes.writeUInt32LE(0, centralAt + members[0].directory.length + 42) },
    ({ bytes, centralAt }) => { bytes.writeBigUInt64LE(2n ** 61n, centralAt + 46 + 'first'.length + 4) },
  ]) {
    const fixture = zip(spec)
    mutate(fixture)
    await assert.rejects(openZip(fixture.bytes), error => error instanceof ZipError && ['format', 'limit'].includes(error.code))
  }
  for (const item of [{ attributes: 0xa1ff0000 }, { flags: 1 }, { flags: 0x2000 }]) {
    await assert.rejects(openZip(zip([{ path: 'special', ...item }]).bytes), code('unsupported'))
  }
  const loc = zip(spec, { zip64: true })
  loc.bytes.writeUInt32LE(2, loc.bytes.length - 22 - 4)
  await assert.rejects(openZip(loc.bytes), code('unsupported'))
  const unknown = zip([{ path: 'opaque', method: 12, data: 'blind copy' }])
  const index = await openZip(unknown.bytes)
  await assert.rejects(readEntry(index, 'opaque'), code('unsupported'))
  const preserved = await spliceZip(index, [{ path: 'new', data: bytes('') }], { maxGrowth: 200 })
  assert.deepEqual(await range(preserved.blob, preserved.receipt.untouched[0].output), unknown.members[0].raw)
})

test('rejects extra bytes between local records', async () => {
  const first = records({ path: 'first', data: 'payload' }, 0)
  const firstBytes = Buffer.concat([first.local, first.packed])
  const padding = Buffer.alloc(4)
  const second = records({ path: 'second' }, firstBytes.length + padding.length)
  const local = Buffer.concat([firstBytes, padding, second.local, second.packed])
  const directory = Buffer.concat([first.directory, second.directory])
  const input = Buffer.concat([local, directory, end(2, local.length, directory.length, false)])
  await assert.rejects(openZip(input), code('format'))
})

test('rejects local CRC and sizes that disagree with the central directory', async () => {
  for (const [field, offset] of [['CRC', 14], ['compressed size', 18], ['uncompressed size', 22]]) {
    const { bytes: input } = zip([{ path: 'file', data: 'payload' }])
    input[offset] ^= 1
    await assert.rejects(openZip(input), code('format'), field)
  }
})

test('rejects trailing bytes inside the central directory', async () => {
  const { members: [member], centralAt } = zip([{ path: 'file', data: 'payload' }])
  const directory = Buffer.concat([member.directory, Buffer.alloc(4)])
  const input = Buffer.concat([member.raw, directory, end(1, centralAt, directory.length, false)])
  await assert.rejects(openZip(input), code('format'))
})

test('rejects surplus fields in a central ZIP64 extra', async () => {
  const centralExtra = extra(1, Buffer.alloc(8))
  const { bytes: input } = zip([{ path: 'file', data: 'payload', centralExtra }])
  await assert.rejects(openZip(input), code('format'))
})

test('rejects mismatched classic end-record entry counts', async () => {
  const { bytes: input } = zip([{ path: 'file', data: 'payload' }])
  const endAt = input.length - 22
  input.writeUInt16LE(0, endAt + 8)
  await assert.rejects(openZip(input), code('format'))
})

test('rejects mismatched compressed and uncompressed sizes for a stored entry', async () => {
  const data = 'payload'
  const { bytes: input } = zip([{ path: 'file', data, size: data.length + 1 }])
  await assert.rejects(openZip(input), code('format'))
})

test('snapshots patch views and propagates cancellation', async () => {
  const { bytes: input } = zip([{ path: 'x', data: 'old' }])
  const index = await openZip(input)
  const replacement = bytes('prefixnewsuffix').subarray(6, 9)
  const promise = spliceZip(index, [
    { path: 'x', expectedDigest: digest('old'), data: replacement },
  ], { maxGrowth: 0 })
  replacement.fill(0)
  assert.equal(Buffer.from(await readEntry(await openZip((await promise).blob), 'x')).toString(), 'new')

  const controller = new AbortController()
  const reason = new Error('cancelled')
  const signal = controller.signal
  await assert.rejects(spliceZip(index, [patch('x', 'old', 'new')], {
    maxGrowth: 0, signal, validate(context) { assert.equal(context.signal, signal); controller.abort(reason) },
  }), error => error === reason)
  await assert.rejects(openZip(input, { signal }), error => error === reason)
  await assert.rejects(readEntry(index, 'x', { signal }), error => error === reason)
})

test('creates an archive from an empty ZIP and preserves a maximum-length comment', async () => {
  const comment = Buffer.alloc(0xffff, 65)
  const fakeEnd = comment.length - 22
  comment.fill(0, fakeEnd)
  comment.writeUInt32LE(0x06054b50, fakeEnd)
  comment.writeUInt32LE(comment.length, fakeEnd + 16)
  const index = await openZip(zip([], { comment }).bytes)
  assert.equal(index.entries.length, 0)
  const result = await spliceZip(index, [{ path: 'new', data: bytes('x') }], { maxGrowth: 100 })
  assert.equal((await range(result.blob, { start: result.blob.size - comment.length, end: result.blob.size })).compare(comment), 0)
  assert.equal(Buffer.from(await readEntry(await openZip(result.blob), 'new')).toString(), 'x')
})

test('splices a near-4-GiB sparse ZIP64 entry and rejects Node Blob overflow', { timeout: 15000 }, async () => {
  const folder = await mkdtemp(join(process.cwd(), '.test-sparse-'))
  const file = join(folder, 'sparse.zip')
  try {
    const first = records({ path: 'edit.txt', data: 'x' }, 0)
    const firstBytes = Buffer.concat([first.local, first.packed])
    const size = 4294966171
    // CRC32 of exactly 4,294,966,171 zero bytes, computed with zlib crc32_combine.
    const big = records({
      path: 'padding.bin', size, compressed: size, sizes64: true, crc: 0xdf6d0d6b,
    }, firstBytes.length)
    const thirdAt = firstBytes.length + big.local.length + size
    assert.equal(thirdAt, 0xffffffff - 1024)
    const third = records({ path: 'after.txt', data: 'classic' }, thirdAt)
    const fourthAt = thirdAt + third.local.length + third.packed.length
    const last = records({ path: 'extra.txt', data: 'wide fields', sizes64: true, disk64: true }, fourthAt)
    const ending = Buffer.concat([third.local, third.packed, last.local, last.packed])
    const central = Buffer.concat([first.directory, big.directory, third.directory, last.directory])
    const tail = Buffer.concat([ending, central, end(4, thirdAt + ending.length, central.length, false)])
    const head = Buffer.concat([firstBytes, big.local])
    let handle = await open(file, 'wx')
    try {
      await handle.write(head, 0, head.length, 0)
    } finally {
      await handle.close()
    }
    if (process.platform === 'win32') {
      execFileSync('fsutil', ['sparse', 'setflag', file], { stdio: 'ignore' })
    }
    handle = await open(file, 'r+')
    try {
      await handle.write(tail, 0, tail.length, thirdAt)
    } finally {
      await handle.close()
    }
    const source = await openAsBlob(file)
    const index = await openZip(source, { limits: { maxIndexBytes: 70_000 } })
    assert.equal(source.size, thirdAt + ending.length + central.length + 22)
    await assert.rejects(spliceZip(index, [patch('edit.txt', 'x', 'z'.repeat(2048))], {
      maxGrowth: 4096,
    }), error => code('limit')(error) && error.message.includes('Node.js Blob'))
    const oversized = new Blob([source, Buffer.alloc(1024)])
    assert.ok(oversized.size >= 2 ** 32)
    await assert.rejects(openZip(oversized), code('limit'))
    const result = await spliceZip(index, [patch('edit.txt', 'x', 'xyz')], { maxGrowth: 2 })
    assert.equal(result.receipt.sourceBytesRead, 1)
    assert.equal(result.receipt.growthBytes, 2)
    const output = await openZip(result.blob, { limits: { maxIndexBytes: 70_000 } })
    assert.equal(output.entries[2].localRecord.start, thirdAt + 2)
    assert.equal(output.entries[3].localRecord.start, fourthAt + 2)
    const bigRecord = result.receipt.untouched[0]
    assert.equal(bigRecord.input.end - bigRecord.input.start, size + big.local.length)
    assert.equal(bigRecord.output.end - bigRecord.output.start, size + big.local.length)
    for (const item of result.receipt.untouched.slice(1)) {
      assert.deepEqual(await range(result.blob, item.output), await range(source, item.input))
    }
    assert.equal(Buffer.from(await readEntry(output, 'after.txt')).toString(), 'classic')
    assert.equal(Buffer.from(await readEntry(output, 'extra.txt')).toString(), 'wide fields')
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

test('encodes true 64-bit relocated offsets and places them before the ZIP64 disk field', () => {
  const offset = 2 ** 32 + 19
  const rawName = bytes('file')
  const tagAt = 46 + rawName.length
  for (const sizes64 of [false, true]) {
    const disk64 = sizes64
    const { directory } = records({
      path: rawName, data: 'payload', sizes64, disk64, comment: 'tail',
    }, 8)
    const updated = Buffer.from(moveCentral({
      offset: 8, rawName, central: directory, zip64ExtraAt: sizes64 ? tagAt : undefined,
    }, offset))
    assert.equal(updated.readUInt32LE(42), 0xffffffff)
    assert.equal(updated.readUInt16LE(6), 45)
    assert.equal(updated.readUInt16LE(tagAt), 1)
    assert.equal(updated.readUInt16LE(tagAt + 2), sizes64 ? 28 : 8)
    assert.equal(updated.readBigUInt64LE(tagAt + (sizes64 ? 20 : 4)), BigInt(offset))
    if (sizes64) {
      assert.equal(updated.readBigUInt64LE(tagAt + 4), 7n)
      assert.equal(updated.readBigUInt64LE(tagAt + 12), 7n)
      assert.equal(updated.readUInt32LE(tagAt + 28), 0)
    }
    assert.equal(updated.subarray(-4).toString(), 'tail')
  }
  const trailer = Buffer.from(archiveEnd(4, offset, 300, bytes(''), false))
  assert.equal(trailer.readBigUInt64LE(48), BigInt(offset))
  assert.equal(trailer.readBigUInt64LE(64), BigInt(offset + 300))
  assert.equal(trailer.readUInt32LE(92), 0xffffffff)
})
