import { crc16 } from './crc.mjs'

/**
 * On-flash waveform record framing (master firmware format, version 1).
 *
 * The first 16 bytes of a record block are a fixed header that lives at the
 * start of the first device page (when page size is 16 it occupies exactly one
 * page; larger pages are padded with 0xFF; smaller pages split the header
 * across consecutive page writes).
 *
 *   offset  size  field
 *   0       4     magic "SWR1" (0x53 57 52 31)
 *   4       1     format version = 1
 *   5       1     flags bit0: complete-at-write; bit1: fetch carried annotated
 *                 missing pages; bit2: write ended in power loss
 *   6       2     sample / acquisition id (LE u16)
 *   8       1     range (量程 register value) bound at capture time
 *   9       1     display frame id bound at capture time
 *   10      1     number of waveform data pages following the header pages
 *   11      1     missing-page bit mask (acquisition page indices 0..7)
 *   12      2     CRC16/CCITT over header bytes [0,12)
 *   14      2     CRC16/CCITT over the concatenated waveform payload
 *
 * A block is a *valid waveform record* only when the header CRC verifies AND
 * the payload CRC over every claimed data page verifies against the bytes
 * actually read back from flash. A page whose data phase was cut short leaves
 * erased 0xFF tail bytes and therefore fails the payload check.
 */
export const RECORD_MAGIC = Buffer.from([0x53, 0x57, 0x52, 0x31]) // 'SWR1'
export const RECORD_VERSION = 1
export const HEADER_SIZE = 16

export const FLAG_COMPLETE = 0x01
export const FLAG_MISSING_ANNOTATED = 0x02
export const FLAG_POWER_CUT = 0x04

export function encodeHeader(fields) {
  const header = Buffer.alloc(HEADER_SIZE)
  RECORD_MAGIC.copy(header, 0)
  header.writeUInt8(RECORD_VERSION, 4)
  header.writeUInt8(fields.flags ?? 0, 5)
  header.writeUInt16LE(fields.sampleId & 0xffff, 6)
  header.writeUInt8(fields.range & 0xff, 8)
  header.writeUInt8(fields.frame & 0xff, 9)
  header.writeUInt8(fields.dataPages & 0xff, 10)
  header.writeUInt8(fields.missingMask & 0xff, 11)
  header.writeUInt16LE(crc16(header.subarray(0, 12)), 12)
  header.writeUInt16LE(fields.dataCrc & 0xffff, 14)
  return header
}

export function decodeHeader(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (buf.length < HEADER_SIZE) return null
  if (!RECORD_MAGIC.equals(buf.subarray(0, RECORD_MAGIC.length))) return null
  const storedHeaderCrc = buf.readUInt16LE(12)
  if (crc16(buf.subarray(0, 12)) !== storedHeaderCrc) return null
  return {
    version: buf[4],
    flags: buf[5],
    complete: (buf[5] & FLAG_COMPLETE) !== 0,
    missingAnnotated: (buf[5] & FLAG_MISSING_ANNOTATED) !== 0,
    powerCut: (buf[5] & FLAG_POWER_CUT) !== 0,
    sampleId: buf.readUInt16LE(6),
    range: buf[8],
    frame: buf[9],
    dataPages: buf[10],
    missingMask: buf[11],
    headerCrc: storedHeaderCrc,
    dataCrc: buf.readUInt16LE(14),
  }
}

/** Number of device pages consumed by the fixed header for a given page size. */
export function headerPageCount(pageSize) {
  return Math.ceil(HEADER_SIZE / pageSize)
}

/**
 * Extract the DMA batch held in one RAM slot.
 * Returns page descriptors with the exact byte slices the sampling hardware
 * formed. `arrivedPages` is the optional annotated page list from a DMA
 * interrupt (the "注明的缺页"); pages not in it are flagged missing and their
 * RAM bytes must never be promoted to waveform data.
 */
export function extractSlotPages(ram, geo, slot, arrivedPages = null) {
  const buf = Buffer.isBuffer(ram) ? ram : Buffer.from(ram)
  const base = slot * geo.slotStride
  if (base + geo.slotStride > buf.length) {
    throw new Error(`slot ${slot} 超出 RAM 镜像 (base=${base}, stride=${geo.slotStride}, ram=${buf.length})`)
  }
  const arrived = arrivedPages == null ? null : new Set(arrivedPages)
  const pages = []
  for (let index = 0; index < geo.pageCountPerSlot; index += 1) {
    const offset = base + index * geo.pageSize
    const bytes = Buffer.from(buf.subarray(offset, offset + geo.pageSize))
    pages.push({
      index,
      slot,
      offset,
      bytes,
      arrived: arrived === null ? true : arrived.has(index),
    })
  }
  return pages
}

export function missingPageIndices(pages) {
  return pages.filter(page => !page.arrived).map(page => page.index)
}

export function maskOf(indices) {
  return indices.reduce((mask, index) => mask | (1 << (index & 7)), 0) & 0xff
}

/** Concatenate waveform page payloads in page order. */
export function concatPages(pages) {
  return Buffer.concat(pages.map(page => (Buffer.isBuffer(page) ? page : Buffer.from(page.bytes ?? page))))
}

/** Split a byte buffer into fixed-size row payloads for the panel. */
export function splitRows(bytes, rowBytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const rows = []
  for (let offset = 0; offset + rowBytes <= buf.length; offset += rowBytes) {
    rows.push(Buffer.from(buf.subarray(offset, offset + rowBytes)))
  }
  return rows
}

export function hex(bytes, max = 64) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const shown = buf.subarray(0, max)
  return shown.toString('hex') + (buf.length > max ? `…(+${buf.length - max}B)` : '')
}

/** Deterministic synthetic next-acquisition waveform (32 bytes = 4 rows of 8). */
export function nextWaveform(sampleId = 13) {
  const out = Buffer.alloc(32)
  let seed = (sampleId * 2654435761) >>> 0
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }
  for (let i = 0; i < 32; i += 1) {
    const phase = (i / 32) * Math.PI * 2
    const base = 12 + Math.round(10 * Math.sin(phase + (sampleId % 5)))
    const jitter = Math.round(rand() * 4) - 2
    out[i] = Math.max(0, Math.min(255, base + jitter))
  }
  // Give it a recognisable scope-like peak so row reconciliation is visual.
  out[8] = 34
  out[9] = 36
  return out
}
