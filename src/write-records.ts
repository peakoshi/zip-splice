import type { IndexedEntry } from './archive.js'
import { max16, max32, put16, put32, put64, sig, u16, view, within } from './format.js'

type Bytes = Uint8Array<ArrayBuffer>

export function moveCentral(old: IndexedEntry, offset: number): Bytes {
  if (offset === old.offset) return old.central
  const raw = old.central
  const original = view(raw)
  if (old.zip64OffsetAt !== undefined) {
    const central = raw.slice()
    put64(view(central), old.zip64OffsetAt, offset)
    return central
  }
  if (offset < max32) {
    const central = raw.slice()
    put32(view(central), 42, offset)
    return central
  }

  // ZIP64 orders the offset after the two sizes and before the optional disk field.
  const extraLength = u16(original, 30)
  const tagAt = old.zip64ExtraAt
  const add = tagAt === undefined ? 12 : 8
  within(extraLength + add, max16, 'Relocated central header extra field')
  const central = new Uint8Array(raw.length + add)
  const dest = view(central)
  const insertAt = tagAt === undefined
    ? 46 + old.rawName.length + extraLength
    : tagAt + 4 + u16(original, tagAt + 2) - (u16(original, 34) === max16 ? 4 : 0)
  central.set(raw.subarray(0, insertAt))
  central.set(raw.subarray(insertAt), insertAt + add)
  if (tagAt === undefined) {
    put16(dest, insertAt, 1)
    put16(dest, insertAt + 2, 8)
  } else put16(dest, tagAt + 2, u16(original, tagAt + 2) + 8)
  put64(dest, insertAt + add - 8, offset)
  put16(dest, 6, Math.max(u16(original, 6), 45))
  put16(dest, 30, extraLength + add)
  put32(dest, 42, max32)
  return central
}

function sizeFields(dest: DataView, at: number, size: number): void {
  put32(dest, at, Math.min(size, max32))
  put32(dest, at + 4, Math.min(size, max32))
}

function zip64Extra(dest: DataView, at: number, size: number, offset: number): void {
  const wideSize = size >= max32
  const wideOffset = offset >= max32
  if (!wideSize && !wideOffset) return
  put16(dest, at, 1)
  put16(dest, at + 2, (wideSize ? 16 : 0) + (wideOffset ? 8 : 0))
  if (wideSize) {
    put64(dest, at + 4, size)
    put64(dest, at + 12, size)
  }
  if (wideOffset) put64(dest, at + (wideSize ? 20 : 4), offset)
}

export function storedHeaders(name: Bytes, size: number, offset: number, previous?: IndexedEntry) {
  const prior = previous && view(previous.central)
  const wideSize = size >= max32
  const wideOffset = offset >= max32
  const localExtra = wideSize ? 20 : 0
  const centralExtra = wideSize || wideOffset ? 4 + (wideSize ? 16 : 0) + (wideOffset ? 8 : 0) : 0
  const commentLength = prior ? u16(prior, 32) : 0
  const local = new Uint8Array(30 + name.length + localExtra)
  const central = new Uint8Array(46 + name.length + centralExtra + commentLength)
  const l = view(local)
  const c = view(central)
  const flags = previous ? previous.flags & 0x800 : 0x800
  const stamp = prior?.getUint32(12, true) ?? 0x00210000

  put32(l, 0, sig.local)
  put16(l, 4, wideSize ? 45 : 20)
  put16(l, 6, flags)
  put32(l, 10, stamp)
  sizeFields(l, 18, size)
  put16(l, 26, name.length)
  put16(l, 28, localExtra)
  local.set(name, 30)
  zip64Extra(l, 30 + name.length, size, 0)

  put32(c, 0, sig.central)
  put16(c, 4, prior ? u16(prior, 4) : 20)
  put16(c, 6, wideSize || wideOffset ? 45 : 20)
  put16(c, 8, flags)
  put32(c, 12, stamp)
  sizeFields(c, 20, size)
  put16(c, 28, name.length)
  put16(c, 30, centralExtra)
  put16(c, 32, commentLength)
  if (prior) {
    put16(c, 36, u16(prior, 36))
    put32(c, 38, prior.getUint32(38, true))
  }
  put32(c, 42, Math.min(offset, max32))
  central.set(name, 46)
  zip64Extra(c, 46 + name.length, size, offset)
  if (previous && commentLength) {
    central.set(previous.central.subarray(-commentLength), 46 + name.length + centralExtra)
  }
  return { local, central }
}

export function archiveEnd(count: number, offset: number, size: number, comment: Bytes, preserveZip64: boolean): Bytes {
  const useZip64 = preserveZip64 || count >= max16 || offset >= max32 || size >= max32
  const endAt = useZip64 ? 76 : 0
  const bytes = new Uint8Array(endAt + 22 + comment.length)
  const v = view(bytes)
  if (useZip64) {
    put32(v, 0, sig.end64)
    put64(v, 4, 44)
    put16(v, 12, 45)
    put16(v, 14, 45)
    put64(v, 24, count)
    put64(v, 32, count)
    put64(v, 40, size)
    put64(v, 48, offset)
    put32(v, 56, sig.locator)
    put64(v, 64, offset + size)
    put32(v, 72, 1)
  }
  put32(v, endAt, sig.end)
  put16(v, endAt + 8, useZip64 ? max16 : count)
  put16(v, endAt + 10, useZip64 ? max16 : count)
  put32(v, endAt + 12, useZip64 ? max32 : size)
  put32(v, endAt + 16, useZip64 ? max32 : offset)
  put16(v, endAt + 20, comment.length)
  bytes.set(comment, endAt + 22)
  return bytes
}
