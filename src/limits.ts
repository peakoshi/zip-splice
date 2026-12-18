import { max32, nonnegativeInteger, within, ZipError } from './format.js'

export interface ZipLimits {
  readonly maxArchiveBytes: number
  readonly maxCentralDirectoryBytes: number
  readonly maxIndexBytes: number
  readonly maxEntries: number
  readonly maxNameBytes: number
  readonly maxTotalUncompressedBytes: number
  readonly maxCompressionRatio: number
  readonly maxEntryBytes: number
  readonly maxReadBytes: number
  readonly maxDecodedBytes: number
  readonly maxPatchBytes: number
}

const MiB = 1024 ** 2
const GiB = 1024 ** 3

export const defaultLimits: ZipLimits = Object.freeze({
  maxArchiveBytes: 16 * GiB,
  maxCentralDirectoryBytes: 64 * MiB,
  maxIndexBytes: 128 * MiB,
  maxEntries: 100_000,
  maxNameBytes: 4096,
  maxTotalUncompressedBytes: 32 * GiB,
  maxCompressionRatio: 1000,
  maxEntryBytes: 32 * MiB,
  maxReadBytes: 64 * MiB,
  maxDecodedBytes: 64 * MiB,
  maxPatchBytes: 64 * MiB,
})

export function resolveLimits(overrides?: Partial<ZipLimits>): ZipLimits {
  const limits = { ...defaultLimits, ...overrides }
  for (const key of Object.keys(defaultLimits) as (keyof ZipLimits)[]) {
    const value = limits[key]
    if (key === 'maxCompressionRatio') {
      if (!Number.isFinite(value) || value < 1) throw new TypeError(`${key} must be finite and at least 1`)
    } else nonnegativeInteger(value, key)
  }
  return limits
}

export function checkReadBudget(
  entry: { compressedSize: number; uncompressedSize: number; path: string },
  limits: ZipLimits,
  spent: { compressed: number; decoded: number },
): void {
  within(entry.uncompressedSize, limits.maxEntryBytes, `Decoded bytes for ${entry.path}`)
  within(spent.compressed + entry.compressedSize, limits.maxReadBytes, 'Compressed read bytes')
  within(spent.decoded + entry.uncompressedSize, limits.maxDecodedBytes, 'Decoded read bytes')
  spent.compressed += entry.compressedSize
  spent.decoded += entry.uncompressedSize
}

export function checkRatio(plain: number, compressed: number, max: number, path: string): void {
  if (plain > 0 && plain / compressed > max) {
    throw new ZipError('limit', `Compression ratio for ${path} exceeds ${max}`)
  }
}

export function checkArchiveBudget(bytes: number, limits: ZipLimits): void {
  within(bytes, limits.maxArchiveBytes, 'Archive bytes')
  const runtime = globalThis as { process?: { versions?: { node?: string } } }
  // Native Node Blob.slice asserts on offsets above uint32 (nodejs/node#52585).
  if (runtime.process?.versions?.node) within(bytes, max32, 'Node.js Blob bytes')
}
