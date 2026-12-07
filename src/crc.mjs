// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, no xorout).
// Used to bind a record header to its on-flash payload so a partially
// programmed page after power loss can never be mistaken for a valid block.

export function crc16(buffer, seed = 0xffff) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  let crc = seed & 0xffff
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i] << 8
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc & 0xffff
}

// Simple deterministic 8-bit checksum for small framing fields.
export function crc8(buffer, seed = 0x00) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  let crc = seed & 0xff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff
    }
  }
  return crc & 0xff
}
