import {
  max16, max32, requireZip, safeNumber, sig, specialExtras, u16, u32, u64, view, within, ZipError,
} from './format.js'
import { checkArchiveBudget, checkRatio, resolveLimits } from './limits.js'
import type { ZipLimits } from './limits.js'
import { checkPathSet, checkUnicodePath, decodePath } from './paths.js'

export interface ByteRange {
  readonly start: number
  readonly end: number
}

export interface ZipEntry {
  readonly path: string
  readonly directory: boolean
  readonly method: number
  readonly crc32: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localRecord: ByteRange
  readonly compressedData: ByteRange
  readonly descriptorBytes: number
}

export interface ZipIndex {
  readonly byteLength: number
  readonly indexBytesRead: number
  readonly entries: readonly ZipEntry[]
}

export interface OpenZipOptions {
  readonly limits?: Partial<ZipLimits>
  readonly signal?: AbortSignal
}

type Bytes = Uint8Array<ArrayBuffer>

interface DirectoryEntry {
  path: string
  directory: boolean
  method: number
  flags: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  offset: number
  zip64OffsetAt?: number
  zip64ExtraAt?: number
  central: Bytes
  rawName: Bytes
}

export interface IndexedEntry extends DirectoryEntry {
  entry: ZipEntry
}

interface IndexState {
  source: Blob
  limits: ZipLimits
  comment: Bytes
  zip64: boolean
  physical: readonly IndexedEntry[]
  directory: readonly IndexedEntry[]
  byPath: ReadonlyMap<string, IndexedEntry>
}

const indexes = new WeakMap<ZipIndex, IndexState>()

export function getIndex(index: ZipIndex): IndexState {
  const state = indexes.get(index)
  if (!state) throw new TypeError('Expected a ZipIndex returned by openZip')
  return state
}

function span(start: number, length: number, boundary: number): number {
  requireZip(start >= 0 && length >= 0 && start <= boundary && length <= boundary - start,
    'ZIP record goes out of bounds or overlaps another record')
  return start + length
}

class ArchiveReader {
  readBytes = 0
  private tail?: { start: number; bytes: Bytes }

  constructor(private source: Blob, private max: number, private signal?: AbortSignal) {}

  async read(start: number, length: number): Promise<Bytes> {
    this.signal?.throwIfAborted()
    const end = span(start, length, this.source.size)
    if (this.tail && start >= this.tail.start) {
      return this.tail.bytes.subarray(start - this.tail.start, end - this.tail.start)
    }
    within(this.readBytes + length, this.max, 'Index read bytes')
    this.readBytes += length
    const bytes = new Uint8Array(await this.source.slice(start, end).arrayBuffer())
    this.signal?.throwIfAborted()
    return bytes
  }

  async loadTail(): Promise<{ start: number; bytes: Bytes }> {
    const length = Math.min(this.source.size, 22 + max16 + 20)
    const start = this.source.size - length
    this.tail = { start, bytes: await this.read(start, length) }
    return this.tail
  }
}

async function readEnd(reader: ArchiveReader) {
  const { start, bytes } = await reader.loadTail()
  const tail = view(bytes)
  for (let at = bytes.length - 22; at >= 0; at--) {
    if (u32(tail, at) !== sig.end || at + 22 + u16(tail, at + 20) !== bytes.length) continue
    const eocd = start + at
    const diskCount = u16(tail, at + 8)
    const count = u16(tail, at + 10)
    const size = u32(tail, at + 12)
    const offset = u32(tail, at + 16)
    const hasLocator = at >= 20 && u32(tail, at - 20) === sig.locator
    const zip64 = hasLocator && (
      count === max16 || diskCount === max16 || size === max32 || offset === max32
      || offset + size !== eocd
    )
    if (!zip64) {
      if (offset + size !== eocd || (count === 0 ? eocd !== 0 : size < count * 46)) continue
      if (count && offset >= start && u32(tail, offset - start) !== sig.central) continue
    }
    if (u16(tail, at + 4) || u16(tail, at + 6)) {
      throw new ZipError('unsupported', 'Multi-disk ZIP archives are unsupported')
    }
    const comment = bytes.subarray(at + 22)
    if (!zip64) {
      requireZip(diskCount === count, 'Inconsistent end record entry counts')
      return { count, size, offset, comment, zip64 }
    }

    const locator = at - 20
    if (u32(tail, locator + 4) !== 0 || u32(tail, locator + 16) !== 1) {
      throw new ZipError('unsupported', 'Multi-disk ZIP64 archives are unsupported')
    }
    const end64 = safeNumber(u64(tail, locator + 8))
    requireZip(span(end64, 56, start + locator) === start + locator,
      'Invalid ZIP64 end record position or extensible data')
    const record = view(await reader.read(end64, 56))
    requireZip(u32(record, 0) === sig.end64 && u64(record, 4) === 44n, 'Invalid ZIP64 end record')
    if (u32(record, 16) || u32(record, 20)) {
      throw new ZipError('unsupported', 'Multi-disk ZIP64 archives are unsupported')
    }
    const actualCount = safeNumber(u64(record, 32))
    const actualSize = safeNumber(u64(record, 40))
    const actualOffset = safeNumber(u64(record, 48))
    requireZip(u64(record, 24) === BigInt(actualCount)
      && (diskCount === max16 || diskCount === actualCount)
      && (count === max16 || count === actualCount)
      && (size === max32 || size === actualSize)
      && (offset === max32 || offset === actualOffset)
      && span(actualOffset, actualSize, end64) === end64, 'Inconsistent ZIP64 end record')
    return { count: actualCount, size: actualSize, offset: actualOffset, comment, zip64 }
  }
  throw new ZipError('format', 'ZIP end record or central directory is missing or misplaced')
}

function parseDirectory(bytes: Bytes, count: number, limits: ZipLimits): DirectoryEntry[] {
  const v = view(bytes)
  const entries: DirectoryEntry[] = []
  let total = 0
  let cursor = 0
  for (let i = 0; i < count; i++) {
    const at = cursor
    const nameAt = span(at, 46, bytes.length)
    requireZip(u32(v, at) === sig.central, 'Missing central file header')
    const nameLength = u16(v, at + 28)
    within(nameLength, limits.maxNameBytes, 'ZIP path length')
    const extraAt = span(nameAt, nameLength, bytes.length)
    const commentAt = span(extraAt, u16(v, at + 30), bytes.length)
    cursor = span(commentAt, u16(v, at + 32), bytes.length)
    const flags = u16(v, at + 8)
    if ((flags & ~0x080e) !== 0) throw new ZipError('unsupported', 'Unsupported ZIP entry flags')
    const method = u16(v, at + 10)
    const crc32 = u32(v, at + 16)
    const rawName = bytes.subarray(nameAt, extraAt)
    const path = decodePath(rawName, Boolean(flags & 0x800))
    const extras = specialExtras(bytes.subarray(extraAt, commentAt))
    checkUnicodePath(rawName, path, extras.get(0x7075))

    const extra = extras.get(1)
    const zip64 = extra && view(extra.data)
    let zip64Cursor = 0
    const read64 = () => {
      requireZip(zip64 && zip64Cursor + 8 <= zip64.byteLength, 'Missing ZIP64 entry field')
      const n = safeNumber(u64(zip64, zip64Cursor))
      zip64Cursor += 8
      return n
    }
    const uncompressed = u32(v, at + 24)
    const compressed = u32(v, at + 20)
    const localOffset = u32(v, at + 42)
    const uncompressedSize = uncompressed === max32 ? read64() : uncompressed
    const compressedSize = compressed === max32 ? read64() : compressed
    const zip64ExtraAt = extra ? extraAt - at + extra.start : undefined
    const zip64OffsetAt = localOffset === max32 ? zip64ExtraAt! + 4 + zip64Cursor : undefined
    const offset = localOffset === max32 ? read64() : localOffset
    const disk = u16(v, at + 34)
    if (disk === max16) {
      requireZip(zip64 && zip64Cursor + 4 <= zip64.byteLength, 'Missing ZIP64 disk field')
      if (u32(zip64, zip64Cursor) !== 0) throw new ZipError('unsupported', 'Multi-disk ZIP entry')
      zip64Cursor += 4
    } else if (disk !== 0) throw new ZipError('unsupported', 'Multi-disk ZIP entry')
    requireZip(!zip64 || zip64.byteLength === zip64Cursor, 'Unexpected ZIP64 central fields')

    const host = u16(v, at + 4) >>> 8
    const attributes = u32(v, at + 38)
    const unixType = host === 3 || host === 19 ? attributes >>> 28 : 0
    if (unixType && unixType !== 4 && unixType !== 8) {
      throw new ZipError('unsupported', `Unsupported special file: ${path}`)
    }
    const directory = path.endsWith('/')
    requireZip(directory || (!(attributes & 0x10) && unixType !== 4), 'Directory path lacks a trailing slash')
    requireZip(!directory || (uncompressedSize === 0 && crc32 === 0), 'Directory contains file data')
    requireZip(method !== 0 || compressedSize === uncompressedSize, 'Stored entry sizes disagree')
    requireZip(compressedSize > 0 || uncompressedSize === 0, 'Entry has no compressed data')
    checkRatio(uncompressedSize, compressedSize, limits.maxCompressionRatio, path)
    total += uncompressedSize
    within(total, limits.maxTotalUncompressedBytes, 'Declared uncompressed archive bytes')
    entries.push({
      path, directory, method, flags, crc32, compressedSize, uncompressedSize, offset,
      zip64OffsetAt, zip64ExtraAt, central: bytes.subarray(at, cursor), rawName,
    })
  }
  requireZip(cursor === bytes.length, 'Unexpected bytes in the central directory')
  checkPathSet(entries.map(entry => entry.path))
  return entries
}

function checkLocalSizes(local: DataView, extra: Bytes | undefined, entry: DirectoryEntry, descriptor: boolean) {
  const crc = u32(local, 14)
  const compressed = u32(local, 18)
  const uncompressed = u32(local, 22)
  const sizes = extra && view(extra)
  requireZip(!sizes || sizes.byteLength === 16, 'Invalid local ZIP64 sizes')
  requireZip(sizes || (compressed !== max32 && uncompressed !== max32), 'Missing local ZIP64 sizes')
  const matches = (candidate: number | bigint, actual: number) =>
    candidate === (typeof candidate === 'bigint' ? BigInt(actual) : actual)
    || (descriptor && (candidate === 0 || candidate === 0n))
  requireZip(matches(crc, entry.crc32)
    && (compressed === max32 || matches(compressed, entry.compressedSize))
    && (uncompressed === max32 || matches(uncompressed, entry.uncompressedSize))
    && (!sizes || (matches(u64(sizes, 8), entry.compressedSize)
      && matches(u64(sizes, 0), entry.uncompressedSize))), 'Local sizes or CRC disagree with the central directory')
}

async function readLocal(reader: ArchiveReader, entry: DirectoryEntry, next: number): Promise<IndexedEntry> {
  const start = entry.offset
  const nameAt = span(start, 30, next)
  const v = view(await reader.read(start, 30))
  requireZip(u32(v, 0) === sig.local, 'Missing local file header')
  requireZip(u16(v, 6) === entry.flags && u16(v, 8) === entry.method, 'Local flags or compression method disagree')
  const nameLength = u16(v, 26)
  requireZip(nameLength === entry.rawName.length, 'Local name length disagrees')
  const dataAt = span(nameAt, nameLength + u16(v, 28), next)
  const dataEnd = span(dataAt, entry.compressedSize, next)
  const localFields = await reader.read(nameAt, dataAt - nameAt)
  const name = localFields.subarray(0, nameLength)
  requireZip(name.every((byte, i) => byte === entry.rawName[i]), 'Local path disagrees')
  const extras = specialExtras(localFields.subarray(nameLength))
  checkUnicodePath(name, entry.path, extras.get(0x7075))

  const descriptor = Boolean(entry.flags & 8)
  checkLocalSizes(v, extras.get(1)?.data, entry, descriptor)
  const descriptorBytes = next - dataEnd
  if (descriptor) {
    const signed = descriptorBytes === 16 || descriptorBytes === 24
    const wide = descriptorBytes === 20 || descriptorBytes === 24
    requireZip(descriptorBytes === (wide ? 20 : 12) + (signed ? 4 : 0), 'Invalid descriptor length')
    const d = view(await reader.read(dataEnd, descriptorBytes))
    const at = signed ? 4 : 0
    requireZip(!signed || u32(d, 0) === sig.descriptor, 'Missing descriptor signature')
    requireZip(u32(d, at) === entry.crc32
      && (wide ? u64(d, at + 4) === BigInt(entry.compressedSize) : u32(d, at + 4) === entry.compressedSize)
      && (wide ? u64(d, at + 12) === BigInt(entry.uncompressedSize) : u32(d, at + 8) === entry.uncompressedSize),
    'Descriptor sizes or CRC disagree with the central directory')
  } else {
    requireZip(descriptorBytes === 0, 'Unexpected bytes following a local record')
  }

  const { path, directory, method, crc32, compressedSize, uncompressedSize } = entry
  return { ...entry, entry: Object.freeze({
    path, directory, method, crc32, compressedSize, uncompressedSize, descriptorBytes,
    localRecord: Object.freeze({ start, end: next }),
    compressedData: Object.freeze({ start: dataAt, end: dataEnd }),
  }) }
}

export async function openZip(input: Blob | Uint8Array, options: OpenZipOptions = {}): Promise<ZipIndex> {
  const { signal } = options
  signal?.throwIfAborted()
  const limits = resolveLimits(options.limits)
  if (!(input instanceof Blob) && !(input instanceof Uint8Array)) throw new TypeError('Expected a Blob or Uint8Array')
  const byteLength = input instanceof Blob ? input.size : input.byteLength
  checkArchiveBudget(byteLength, limits)
  const source = input instanceof Blob ? input : new Blob([new Uint8Array(input)])
  const reader = new ArchiveReader(source, limits.maxIndexBytes, signal)
  const end = await readEnd(reader)
  within(end.count, limits.maxEntries, 'ZIP entries')
  within(end.size, limits.maxCentralDirectoryBytes, 'Central directory bytes')
  const central = await reader.read(end.offset, end.size)
  const records = parseDirectory(central, end.count, limits)
  const ordered = [...records].sort((a, b) => a.offset - b.offset)
  requireZip((ordered[0]?.offset ?? end.offset) === 0, 'Unexpected bytes before the first local record')
  const physical: IndexedEntry[] = []
  const byPath = new Map<string, IndexedEntry>()
  for (const [i, record] of ordered.entries()) {
    const local = await readLocal(reader, record, ordered[i + 1]?.offset ?? end.offset)
    physical.push(local)
    byPath.set(local.path, local)
  }
  const directory = records.map(record => byPath.get(record.path)!)
  const index = Object.freeze({
    byteLength, indexBytesRead: reader.readBytes, entries: Object.freeze(directory.map(record => record.entry)),
  })
  indexes.set(index, { source, limits, comment: end.comment, zip64: end.zip64, directory, physical, byPath })
  return index
}
