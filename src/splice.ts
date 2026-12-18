import { getIndex } from './archive.js'
import type { ByteRange, IndexedEntry, ZipIndex } from './archive.js'
import { consume, max16, nonnegativeInteger, put32, view, within, ZipError } from './format.js'
import { checkArchiveBudget, checkReadBudget } from './limits.js'
import { checkPath, checkPathSet, decodePath } from './paths.js'
import { checkDigest, verifyIndexed } from './read.js'
import type { EntryReceipt } from './read.js'
import { archiveEnd, moveCentral, storedHeaders } from './write-records.js'

export interface ZipPatch {
  readonly path: string
  readonly data: Blob | Uint8Array
  readonly expectedDigest?: string
}

export interface PatchValidation {
  readonly path: string
  readonly data: Blob
  readonly previous?: EntryReceipt
  readonly signal?: AbortSignal
}

export interface SpliceOptions {
  readonly maxGrowth: number
  readonly signal?: AbortSignal
  readonly validate?: (patch: PatchValidation) => void | boolean | Promise<void | boolean>
}

export interface UntouchedRecord {
  readonly path: string
  readonly input: ByteRange
  readonly output: ByteRange
}

export interface SpliceReceipt {
  readonly inputBytes: number
  readonly outputBytes: number
  readonly growthBytes: number
  readonly sourceBytesRead: number
  readonly changed: readonly { readonly path: string; readonly previous?: EntryReceipt }[]
  readonly untouched: readonly UntouchedRecord[]
}

export interface SpliceResult {
  readonly blob: Blob
  readonly receipt: SpliceReceipt
}

type Bytes = Uint8Array<ArrayBuffer>

interface PlannedPatch {
  path: string
  data: ZipPatch['data']
  size: number
  name: Bytes
  expectedDigest?: string
  old?: IndexedEntry
}

interface OutputPatch {
  request: PlannedPatch
  local: Bytes
  central: Bytes
}

const encoder = new TextEncoder()

export async function spliceZip(
  index: ZipIndex,
  patches: readonly ZipPatch[],
  { maxGrowth, signal, validate }: SpliceOptions,
): Promise<SpliceResult> {
  signal?.throwIfAborted()
  nonnegativeInteger(maxGrowth, 'maxGrowth')
  const { source, limits, comment, zip64, physical, directory, byPath } = getIndex(index)
  const untouched: UntouchedRecord[] = []
  if (patches.length === 0) {
    for (const { entry } of physical) {
      untouched.push({ path: entry.path, input: entry.localRecord, output: entry.localRecord })
    }
    return { blob: source, receipt: {
      inputBytes: source.size, outputBytes: source.size, growthBytes: 0, sourceBytesRead: 0, changed: [], untouched,
    } }
  }

  within(patches.length, limits.maxEntries, 'ZIP patches')
  const planned = new Map<string, PlannedPatch>()
  const read = { compressed: 0, decoded: 0 }
  let patchBytes = 0
  let added = 0
  for (const { path, data, expectedDigest } of patches) {
    within(path.length, limits.maxNameBytes, 'ZIP path length')
    checkPath(path)
    if (path.endsWith('/')) throw new ZipError('path', 'Patches require a file path')
    if (planned.has(path)) throw new ZipError('duplicate', `Duplicate patch path: ${path}`)
    if (!(data instanceof Blob) && !(data instanceof Uint8Array)) throw new TypeError('Expected patch bytes')
    const old = byPath.get(path)
    if (expectedDigest === undefined) {
      if (old) throw new ZipError('exists', `Replacing ${path} requires its SHA-256 digest`)
      added++
    } else {
      if (!old) throw new ZipError('missing', `ZIP entry does not exist: ${path}`)
      checkDigest(expectedDigest)
      checkReadBudget(old, limits, read)
    }
    const name = old?.rawName ?? encoder.encode(path)
    within(name.length, Math.min(max16, limits.maxNameBytes), 'ZIP path length')
    if (!old && decodePath(name, true) !== path) throw new ZipError('path', 'Path contains an unpaired surrogate')
    const size = data instanceof Blob ? data.size : data.byteLength
    within(size, limits.maxEntryBytes, `Patch bytes for ${path}`)
    patchBytes += size
    within(patchBytes, limits.maxPatchBytes, 'Total patch bytes')
    planned.set(path, { path, data, name, size, old, expectedDigest })
  }
  const count = physical.length + added
  within(count, limits.maxEntries, 'ZIP entries')
  if (added) checkPathSet([...byPath.keys(), ...[...planned.values()].filter(p => !p.old).map(p => p.path)])

  // Plan the actual headers before reading a payload or invoking validation.
  const locals: (ByteRange | OutputPatch)[] = []
  const centrals = new Map<string, Bytes>()
  const outputPatches: OutputPatch[] = []
  let offset = 0
  let centralSize = 0
  let expandedSize = 0
  const include = (path: string, localSize: number, plainSize: number, central: Bytes) => {
    offset += localSize
    centralSize += central.length
    expandedSize += plainSize
    within(offset, limits.maxArchiveBytes, 'Archive bytes')
    within(centralSize, limits.maxCentralDirectoryBytes, 'Central directory bytes')
    within(expandedSize, limits.maxTotalUncompressedBytes, 'Declared uncompressed archive bytes')
    centrals.set(path, central)
  }
  const includePatch = (request: PlannedPatch) => {
    const headers = storedHeaders(request.name, request.size, offset, request.old)
    const output = { request, ...headers }
    locals.push(output)
    outputPatches.push(output)
    include(request.path, output.local.length + request.size, request.size, output.central)
  }
  for (const old of physical) {
    const patch = planned.get(old.path)
    if (patch) {
      includePatch(patch)
    } else {
      const input = old.entry.localRecord
      const length = input.end - input.start
      untouched.push({ path: old.path, input, output: { start: offset, end: offset + length } })
      locals.push(input)
      include(old.path, length, old.uncompressedSize, moveCentral(old, offset))
    }
  }
  const newNames: string[] = []
  for (const request of planned.values()) {
    if (request.old) continue
    includePatch(request)
    newNames.push(request.path)
  }

  const trailer = archiveEnd(count, offset, centralSize, comment, zip64)
  const outputBytes = offset + centralSize + trailer.length
  checkArchiveBudget(outputBytes, limits)
  const growthBytes = outputBytes - source.size
  if (growthBytes > maxGrowth) throw new ZipError('growth', `Archive would grow by ${growthBytes} bytes`)

  const data = new Map<string, Blob>()
  for (const { request } of outputPatches) {
    data.set(request.path, request.data instanceof Blob ? request.data : new Blob([new Uint8Array(request.data)]))
  }
  const changed = new Map<string, { path: string; previous?: EntryReceipt }>()
  for (const { request } of outputPatches) {
    signal?.throwIfAborted()
    const previous = request.old
      ? await verifyIndexed(source, request.old, request.expectedDigest!, signal)
      : undefined
    changed.set(request.path, { path: request.path, previous })
  }
  for (const { request, local, central } of outputPatches) {
    signal?.throwIfAborted()
    const bytes = data.get(request.path)!
    const previous = changed.get(request.path)?.previous
    if (validate && await validate({ path: request.path, data: bytes, previous, signal }) === false) {
      signal?.throwIfAborted()
      throw new ZipError('validation', `Validation rejected ${request.path}`)
    }
    signal?.throwIfAborted()
    const crc = await consume(bytes.stream(), request.size, signal)
    put32(view(local), 14, crc)
    put32(view(central), 16, crc)
  }

  const parts: BlobPart[] = []
  for (const local of locals) {
    if ('request' in local) parts.push(local.local, data.get(local.request.path)!)
    else parts.push(source.slice(local.start, local.end))
  }
  for (const { path } of directory) parts.push(centrals.get(path)!)
  for (const path of newNames) parts.push(centrals.get(path)!)
  parts.push(trailer)
  signal?.throwIfAborted()
  const blob = new Blob(parts, { type: 'application/zip' })
  return { blob, receipt: {
    inputBytes: source.size, outputBytes, growthBytes, sourceBytesRead: read.compressed,
    changed: [...changed.values()], untouched,
  } }
}
