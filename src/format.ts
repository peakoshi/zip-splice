export type ZipErrorCode =
  | 'format' | 'unsupported' | 'path' | 'duplicate' | 'limit' | 'growth'
  | 'missing' | 'exists' | 'crc' | 'digest' | 'inflate' | 'validation'

export class ZipError extends Error {
  constructor(readonly code: ZipErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZipError'
  }
}

export function requireZip(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ZipError('format', message)
}

export function within(value: number, limit: number, label: string): void {
  if (!Number.isSafeInteger(value) || value > limit) {
    throw new ZipError('limit', `${label} exceeds ${limit}`)
  }
}

export function nonnegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a nonnegative safe integer`)
  }
}

export const sig = {
  local: 0x04034b50,
  central: 0x02014b50,
  descriptor: 0x08074b50,
  end: 0x06054b50,
  end64: 0x06064b50,
  locator: 0x07064b50,
}
export const max16 = 0xffff
export const max32 = 0xffffffff

export function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export function u16(v: DataView, at: number): number { return v.getUint16(at, true) }
export function u32(v: DataView, at: number): number { return v.getUint32(at, true) }
export function u64(v: DataView, at: number): bigint { return v.getBigUint64(at, true) }
export function put16(v: DataView, at: number, n: number): void { v.setUint16(at, n, true) }
export function put32(v: DataView, at: number, n: number): void { v.setUint32(at, n, true) }
export function put64(v: DataView, at: number, n: number): void { v.setBigUint64(at, BigInt(n), true) }

export function safeNumber(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipError('limit', 'ZIP64 value is out of range')
  return Number(n)
}

export interface ExtraField {
  readonly start: number
  readonly data: Uint8Array<ArrayBuffer>
}

export function specialExtras(bytes: Uint8Array<ArrayBuffer>): Map<number, ExtraField> {
  const v = view(bytes)
  const fields = new Map<number, ExtraField>()
  for (let at = 0; at < bytes.length;) {
    requireZip(bytes.length - at >= 4, 'Truncated extra field header')
    const tag = u16(v, at)
    const end = at + 4 + u16(v, at + 2)
    requireZip(end <= bytes.length, 'Truncated extra field payload')
    if (tag === 1 || tag === 0x7075) {
      requireZip(!fields.has(tag), 'Duplicate ZIP64 or Unicode path extra field')
      fields.set(tag, { start: at, data: bytes.subarray(at + 4, end) })
    }
    at = end
  }
  return fields
}

export class Crc32 {
  private value = max32

  update(bytes: Uint8Array): void {
    let crc = this.value
    for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
    this.value = crc
  }

  digest(): number {
    return (this.value ^ max32) >>> 0
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0)
  }
  return value
})

export async function consume(
  stream: ReadableStream<Uint8Array>,
  size: number,
  signal?: AbortSignal,
  onChunk?: (chunk: Uint8Array, offset: number) => void,
): Promise<number> {
  const crc = new Crc32()
  const reader = stream.getReader()
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  let offset = 0
  try {
    signal?.throwIfAborted()
    while (true) {
      const next = await reader.read()
      signal?.throwIfAborted()
      if (next.done) break
      requireZip(next.value.length <= size - offset, 'Entry exceeds its declared size')
      crc.update(next.value)
      onChunk?.(next.value, offset)
      offset += next.value.length
    }
    requireZip(offset === size, 'Entry is shorter than its declared size')
    return crc.digest()
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
