import { getIndex } from './archive.js'
import type { IndexedEntry, ZipIndex } from './archive.js'
import { consume, ZipError } from './format.js'
import { checkReadBudget } from './limits.js'
import { checkPath } from './paths.js'

export interface ReadEntryOptions {
  readonly signal?: AbortSignal
}

export interface EntryReceipt {
  readonly path: string
  readonly digest: string
  readonly crc32: number
  readonly bytesRead: number
  readonly decodedBytes: number
}

export function checkDigest(digest: string): void {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/iu.test(digest)) {
    throw new TypeError('Expected a SHA-256 digest as 64 hexadecimal characters')
  }
}

function entryFor(index: ZipIndex, path: string) {
  const state = getIndex(index)
  checkPath(path)
  const indexed = state.byPath.get(path)
  if (!indexed) throw new ZipError('missing', `ZIP entry does not exist: ${path}`)
  checkReadBudget(indexed, state.limits, { compressed: 0, decoded: 0 })
  return { source: state.source, indexed }
}

export async function decodeEntry(
  source: Blob,
  indexed: IndexedEntry,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted()
  const { entry } = indexed
  const { start, end } = entry.compressedData
  if (entry.method !== 0 && entry.method !== 8) {
    throw new ZipError('unsupported', `Unsupported compression method: ${entry.method}`)
  }
  const bytes = new Uint8Array(entry.uncompressedSize)
  let stream: ReadableStream<Uint8Array>
  if (entry.method === 0) stream = source.slice(start, end).stream()
  else {
    let inflate: DecompressionStream
    try {
      inflate = new DecompressionStream('deflate-raw')
    } catch (cause) {
      throw new ZipError('unsupported', 'Raw DEFLATE requires DecompressionStream support', { cause })
    }
    stream = source.slice(start, end).stream().pipeThrough(inflate)
  }

  let crc: number
  try {
    crc = await consume(stream, bytes.length, signal, (chunk, offset) => bytes.set(chunk, offset))
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof ZipError) throw cause
    throw new ZipError('inflate', `Unable to decode ${entry.path}`, { cause })
  }
  if (crc !== entry.crc32) throw new ZipError('crc', `CRC32 mismatch for ${entry.path}`)
  return bytes
}

export async function readEntry(
  index: ZipIndex,
  path: string,
  { signal }: ReadEntryOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted()
  const { source, indexed } = entryFor(index, path)
  return decodeEntry(source, indexed, signal)
}

export async function verifyIndexed(
  source: Blob,
  indexed: IndexedEntry,
  expectedDigest: string,
  signal?: AbortSignal,
): Promise<EntryReceipt> {
  const bytes = await decodeEntry(source, indexed, signal)
  signal?.throwIfAborted()
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  signal?.throwIfAborted()
  const digest = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
  if (digest !== expectedDigest.toLowerCase()) {
    throw new ZipError('digest', `SHA-256 mismatch for ${indexed.path}`)
  }
  return Object.freeze({
    path: indexed.path, digest, crc32: indexed.crc32,
    bytesRead: indexed.compressedSize, decodedBytes: indexed.uncompressedSize,
  })
}

export async function verifyEntry(
  index: ZipIndex,
  path: string,
  expectedDigest: string,
  { signal }: ReadEntryOptions = {},
): Promise<EntryReceipt> {
  signal?.throwIfAborted()
  checkDigest(expectedDigest)
  const { source, indexed } = entryFor(index, path)
  return verifyIndexed(source, indexed, expectedDigest, signal)
}
