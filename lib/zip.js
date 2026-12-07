/**
 * Minimal read-only ZIP reader (stored + deflate entries).
 *
 * The official DeepSeek data export is a plain ZIP archive; this avoids a
 * dependency on a third-party unzip implementation so the bundle installs with
 * no network access.
 */
import { inflateRawSync } from 'node:zlib'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function findEndOfCentralDirectory(buffer) {
  const lowest = Math.max(0, buffer.length - 0xffff - 22)
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/**
 * Open a ZIP archive held in memory.
 *
 * @param {Buffer} buffer complete archive bytes.
 * @returns {{ names: string[], has(name: string): boolean, read(name: string): Buffer, text(name: string): string }}
 */
export function openZip(buffer) {
  const eocd = findEndOfCentralDirectory(buffer)
  if (eocd < 0) throw new Error('not a ZIP archive: end-of-central-directory record not found')
  const count = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  if (directoryOffset === 0xffffffff) throw new Error('ZIP64 archives are not supported')

  /** @type {Map<string, { method: number, compressedSize: number, size: number, localOffset: number }>} */
  const entries = new Map()
  let cursor = directoryOffset
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error(`corrupt ZIP central directory at entry ${index}`)
    }
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const size = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    entries.set(name, { method, compressedSize, size, localOffset })
    cursor += 46 + nameLength + extraLength + commentLength
  }

  function read(name) {
    const entry = entries.get(name)
    if (entry === undefined) throw new Error(`ZIP entry not found: ${name}`)
    const { localOffset } = entry
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`corrupt ZIP local header for ${name}`)
    }
    const nameLength = buffer.readUInt16LE(localOffset + 26)
    const extraLength = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + nameLength + extraLength
    const body = buffer.subarray(start, start + entry.compressedSize)
    if (entry.method === 0) return Buffer.from(body)
    if (entry.method === 8) return inflateRawSync(body)
    throw new Error(`unsupported ZIP compression method ${entry.method} for ${name}`)
  }

  return {
    names: [...entries.keys()],
    has: name => entries.has(name),
    read,
    text: name => read(name).toString('utf8'),
  }
}
