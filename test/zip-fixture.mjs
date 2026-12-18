import { createHash } from 'node:crypto'
import { crc32, deflateRawSync } from 'node:zlib'

export const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const extra = (type, payload) => {
  const field = Buffer.alloc(4 + payload.length)
  field.writeUInt16LE(type)
  field.writeUInt16LE(payload.length, 2)
  field.set(payload, 4)
  return field
}

const words64 = (...values) => {
  const buffer = Buffer.alloc(values.length * 8)
  values.forEach((value, i) => buffer.writeBigUInt64LE(BigInt(value), 8 * i))
  return buffer
}

export function records(spec, offset) {
  const {
    path, data = '', method = 0, descriptor = 0, sizes64 = false, local64 = sizes64,
    offset64 = false, disk64 = false, utf8 = true, comment = '', attributes = 0,
    localExtra = Buffer.alloc(0), centralExtra = Buffer.alloc(0), flags = 0,
  } = spec
  const name = Buffer.from(path)
  const payload = Buffer.from(data)
  const packed = method === 8 ? deflateRawSync(payload) : payload
  const size = spec.size ?? payload.length
  const compressed = spec.compressed ?? packed.length
  const crc = spec.crc ?? crc32(payload)
  const bits = flags | (utf8 ? 0x800 : 0) | (descriptor ? 8 : 0)
  const localFields = Buffer.concat([
    local64 ? extra(1, words64(descriptor ? 0 : size, descriptor ? 0 : compressed)) : Buffer.alloc(0),
    localExtra,
  ])
  const centralZip64 = Buffer.concat([
    sizes64 ? words64(size, compressed) : Buffer.alloc(0),
    offset64 ? words64(offset) : Buffer.alloc(0),
    disk64 ? Buffer.alloc(4) : Buffer.alloc(0),
  ])
  const centralFields = Buffer.concat([
    centralZip64.length ? extra(1, centralZip64) : Buffer.alloc(0), centralExtra,
  ])
  const local = Buffer.alloc(30 + name.length + localFields.length)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt16LE(local64 ? 45 : 20, 4)
  local.writeUInt16LE(bits, 6)
  local.writeUInt16LE(method, 8)
  local.writeUInt16LE(0x5821, 12)
  local.writeUInt32LE(descriptor ? 0 : crc, 14)
  local.writeUInt32LE(local64 ? 0xffffffff : descriptor ? 0 : compressed, 18)
  local.writeUInt32LE(local64 ? 0xffffffff : descriptor ? 0 : size, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(localFields.length, 28)
  local.set(name, 30)
  local.set(localFields, 30 + name.length)

  const footer = Buffer.alloc(descriptor)
  if (descriptor) {
    const signed = descriptor === 16 || descriptor === 24
    const wide = descriptor === 20 || descriptor === 24
    const start = signed ? 4 : 0
    if (signed) footer.writeUInt32LE(0x08074b50)
    footer.writeUInt32LE(crc, start)
    if (wide) footer.set(words64(compressed, size), start + 4)
    else {
      footer.writeUInt32LE(compressed, start + 4)
      footer.writeUInt32LE(size, start + 8)
    }
  }
  const note = Buffer.from(comment)
  const directory = Buffer.alloc(46 + name.length + centralFields.length + note.length)
  directory.writeUInt32LE(0x02014b50)
  directory.writeUInt16LE(0x033f, 4)
  directory.writeUInt16LE(local64 || centralZip64.length ? 45 : 20, 6)
  directory.writeUInt16LE(bits, 8)
  directory.writeUInt16LE(method, 10)
  directory.writeUInt16LE(0x5821, 14)
  directory.writeUInt32LE(crc, 16)
  directory.writeUInt32LE(sizes64 ? 0xffffffff : compressed, 20)
  directory.writeUInt32LE(sizes64 ? 0xffffffff : size, 24)
  directory.writeUInt16LE(name.length, 28)
  directory.writeUInt16LE(centralFields.length, 30)
  directory.writeUInt16LE(note.length, 32)
  directory.writeUInt16LE(disk64 ? 0xffff : 0, 34)
  directory.writeUInt32LE(attributes, 38)
  directory.writeUInt32LE(offset64 ? 0xffffffff : offset, 42)
  directory.set(name, 46)
  directory.set(centralFields, 46 + name.length)
  directory.set(note, 46 + name.length + centralFields.length)
  return { local, packed, footer, directory }
}

export function end(count, offset, length, zip64, comment = '') {
  const note = Buffer.from(comment)
  const classic = Buffer.alloc(22 + note.length)
  classic.writeUInt32LE(0x06054b50)
  classic.writeUInt16LE(zip64 ? 0xffff : count, 8)
  classic.writeUInt16LE(zip64 ? 0xffff : count, 10)
  classic.writeUInt32LE(zip64 ? 0xffffffff : length, 12)
  classic.writeUInt32LE(zip64 ? 0xffffffff : offset, 16)
  classic.writeUInt16LE(note.length, 20)
  classic.set(note, 22)
  if (!zip64) return classic

  const wide = Buffer.alloc(56)
  wide.writeUInt32LE(0x06064b50)
  wide.writeBigUInt64LE(44n, 4)
  wide.writeUInt16LE(45, 12)
  wide.writeUInt16LE(45, 14)
  wide.set(words64(count, count, length, offset), 24)
  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50)
  locator.writeBigUInt64LE(BigInt(offset + length), 8)
  locator.writeUInt32LE(1, 16)
  return Buffer.concat([wide, locator, classic])
}

export function zip(specs, { zip64 = false, comment = '', reverseDirectory = false } = {}) {
  const members = []
  let offset = 0
  for (const spec of specs) {
    const { local, packed, footer, directory } = records(spec, offset)
    const raw = Buffer.concat([local, packed, footer])
    members.push({ raw, directory, offset, dataAt: offset + local.length, dataEnd: offset + raw.length - footer.length })
    offset += raw.length
  }
  const ordered = reverseDirectory ? [...members].reverse() : members
  const central = Buffer.concat(ordered.map(member => member.directory))
  const bytes = Buffer.concat([...members.map(member => member.raw), central, end(members.length, offset, central.length, zip64, comment)])
  return { bytes, members, centralAt: offset }
}

export async function range(blob, { start, end }) {
  return Buffer.from(await blob.slice(start, end).arrayBuffer())
}
