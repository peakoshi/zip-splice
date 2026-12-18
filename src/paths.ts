import { Crc32, ZipError, requireZip, u32, view } from './format.js'
import type { ExtraField } from './format.js'

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const cp437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

export function checkPath(path: string): void {
  const stem = path.endsWith('/') ? path.slice(0, -1) : path
  if (/[:\\\u0000-\u001f\u007f]/u.test(path)
    || stem.split('/').some(part => !part || /[. ]$/u.test(part))) {
    throw new ZipError('path', `Unsafe ZIP path: ${JSON.stringify(path)}`)
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes)
  } catch (cause) {
    throw new ZipError('path', 'Invalid UTF-8 ZIP path', { cause })
  }
}

export function decodePath(raw: Uint8Array, useUtf8: boolean): string {
  let result = ''
  if (useUtf8) {
    result = decodeUtf8(raw)
  } else {
    for (const byte of raw) result += byte < 128 ? String.fromCharCode(byte) : cp437[byte - 128]
  }
  checkPath(result)
  return result
}

export function checkUnicodePath(raw: Uint8Array, path: string, unicode: ExtraField | undefined): void {
  if (!unicode) return
  const crc = new Crc32()
  crc.update(raw)
  const data = unicode.data
  requireZip(data.length >= 5 && data[0] === 1 && u32(view(data), 1) === crc.digest(),
    'Invalid Unicode path extra field')
  if (decodeUtf8(data.subarray(5)) !== path) {
    throw new ZipError('path', 'Unicode path extra field disagrees with the primary path')
  }
}

export function checkPathSet(paths: Iterable<string>): void {
  const files = new Set<string>()
  const sorted = Array.from(paths, path => {
    if (path.endsWith('/')) return path
    const key = path + '/'
    files.add(key)
    return key
  }).sort()
  for (let i = 1; i < sorted.length; i++) {
    const parent = sorted[i - 1]
    const next = sorted[i]
    if (next === parent || (files.has(parent) && next.startsWith(parent))) {
      throw new ZipError('duplicate', `Conflicting ZIP path: ${next.slice(0, -1)}`)
    }
  }
}
