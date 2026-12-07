import { crc16 } from './crc.mjs'
import {
  HEADER_SIZE,
  RECORD_MAGIC,
  encodeHeader,
  decodeHeader,
  headerPageCount,
} from './codec.mjs'

/**
 * Bump allocator over sector-aligned record regions. The board restarts from
 * the original image when its process exits; within one power-on session the
 * controller owns flash placement.
 */
export class FlashAllocator {
  constructor(geo) {
    this.geo = geo
    this.sectorSize = geo.sectorSize
    this.flashLength = geo.board.flash
    this.cursor = 0
    this.used = []
  }

  allocate(pageCount, sampleId = null) {
    const bytesNeeded = pageCount * this.geo.pageSize
    const base = Math.ceil(this.cursor / this.sectorSize) * this.sectorSize
    if (base + bytesNeeded > this.flashLength) {
      throw new Error(`Flash 空间不足: 需要 ${bytesNeeded}B @${base}, flash=${this.flashLength}B`)
    }
    this.cursor = base + bytesNeeded
    const region = { base, pageCount, bytes: bytesNeeded, sampleId }
    this.used.push(region)
    return region
  }

  sectorsFor(base, bytes) {
    const first = Math.floor(base / this.sectorSize) * this.sectorSize
    const end = base + bytes
    const sectors = []
    for (let offset = first; offset < end; offset += this.sectorSize) sectors.push(offset)
    return sectors
  }
}

export class RecordStore {
  constructor(client, geo, bus) {
    this.client = client
    this.geo = geo
    this.bus = bus
    this.allocator = new FlashAllocator(geo)
  }

  async readBytes(area, offset, count) {
    const reply = await this.client.read(area, offset, count)
    return Buffer.from(reply.bytes)
  }

  async readFlashPage(pageIndex) {
    return this.readBytes('flash', pageIndex * this.geo.pageSize, this.geo.pageSize)
  }

  async eraseSector(offset, at = null) {
    return this.bus.run(
      { kind: 'erase-sector', chipName: 'flash', address: offset, at, payload: Buffer.alloc(0), overhead: 0 },
      async () => this.client.erase(offset),
    )
  }

  /**
   * Program one flash page through the shared bus. `cutAfter` reproduces the
   * board power-loss injection: only that many payload bytes are copied and
   * the board powers itself off mid data phase.
   */
  async programPage({ pageIndex, bytes, at = null, cutAfter = undefined, kind = 'flash-page' }) {
    const payload = Buffer.from(bytes)
    const pageSize = this.geo.pageSize
    const offset = pageIndex * pageSize
    await this.client.regWrite('cs', this.geo.chips.flash).catch(() => {})
    await this.client.regWrite('address', offset).catch(() => {})

    const tx = await this.bus.run(
      { kind, chipName: 'flash', address: offset, at, payload, overhead: 4 },
      async () => {
        const extra = cutAfter === undefined ? {} : { cutAfter }
        const reply = await this.client.write('flash', offset, payload, extra)
        return { written: reply.written, powered: reply.powered, boot: reply.boot, tick: reply.tick }
      },
    )

    if (tx.powered === false) {
      return { tx, cut: true }
    }

    // Page-program busy window: assert busy, advance virtual clock by the
    // configured timing, then accept device feedback that busy deasserted.
    await this.client.regWrite('busy', 1).catch(() => {})
    if (this.geo.busyTicks > 0) await this.client.advance(this.geo.busyTicks)
    await this.client.inject('busy', 0).catch(() => {})
    tx.busyTicks = this.geo.busyTicks

    const readback = await this.readFlashPage(pageIndex)
    const expected = payload.length === pageSize ? payload : payload.subarray(0, pageSize)
    const verified = readback.equals(expected)
    tx.readbackVerified = verified
    if (!verified) {
      tx.status = 'verify-failed'
      throw new Error(`flash 第 ${pageIndex} 页读回不一致`)
    }
    return { tx, cut: false, readback }
  }

  /**
   * Allocate a region, erase its sectors and write+verify the record header.
   * Returns a handle whose `writePage(k)` programs data pages one at a time so
   * the scheduler can interleave screen traffic between storage pages.
   *
   * The header data CRC covers the *intended* payload; a later cut therefore
   * makes the post-reboot scan fail the record.
   */
  async beginRecord({ sampleId, range, frame, mode = 'partial', dataPages, missingMask = 0, flags = 0, at = null, erase = true }) {
    const store = this
    const pageSize = this.geo.pageSize
    const headerPages = headerPageCount(pageSize)
    const pages = dataPages.map(page => Buffer.from(page))
    const totalPages = headerPages + pages.length
    const region = this.allocator.allocate(totalPages, sampleId)
    const base = region.base

    if (erase) {
      for (const sector of this.allocator.sectorsFor(base, totalPages * pageSize)) {
        await this.eraseSector(sector, at)
      }
    }

    const payload = Buffer.concat(pages)
    const header = encodeHeader({
      sampleId,
      range,
      frame,
      dataPages: pages.length,
      missingMask,
      flags: flags | (missingMask ? 0x02 : 0),
      dataCrc: crc16(payload),
    })

    let headerTx = null
    for (let hp = 0; hp < headerPages; hp += 1) {
      const start = hp * pageSize
      const chunk = header.subarray(start, Math.min(HEADER_SIZE, start + pageSize))
      if (chunk.length === 0) continue
      await this.client.regWrite('cs', this.geo.chips.flash).catch(() => {})
      const tx = await this.bus.run(
        { kind: 'record-header', chipName: 'flash', address: base + hp * pageSize, at, payload: chunk, overhead: 4 },
        async () => {
          const reply = await this.client.write('flash', base + hp * pageSize, chunk)
          return { written: reply.written, powered: reply.powered, tick: reply.tick }
        },
      )
      const readback = await this.readBytes('flash', base, HEADER_SIZE)
      if (!readback.subarray(0, HEADER_SIZE).equals(header)) {
        tx.status = 'verify-failed'
        throw new Error(`记录头 @${base} 读回不一致`)
      }
      tx.readbackVerified = true
      headerTx = tx
    }

    const handle = {
      base,
      region,
      header,
      headerDecoded: decodeHeader(header),
      headerPages,
      headerTx,
      sampleId,
      range,
      frame,
      mode,
      dataPages: pages,
      payloadCrc: crc16(payload),
      writtenPages: [],
      cut: null,
      async writePage(k, { cutAfter = undefined, at: pageAt = at } = {}) {
        const pageIndex = base / pageSize + headerPages + k
        const outcome = await store.programPage({ pageIndex, bytes: pages[k], at: pageAt, cutAfter })
        handle.writtenPages.push({ index: k, flashPage: pageIndex, offset: pageIndex * pageSize, ...outcome })
        if (outcome.cut) handle.cut = { index: k, flashPage: pageIndex, afterBytes: cutAfter ?? null, tx: outcome.tx }
        return outcome
      },
      async finish() {
        return {
          base,
          sampleId,
          range,
          frame,
          mode,
          status: handle.cut ? 'cut' : 'written',
          cut: handle.cut,
          pages: handle.writtenPages,
          payloadCrc: handle.payloadCrc,
        }
      },
    }
    return handle
  }

  /** Convenience: header + every data page in one call (operator commands). */
  async writeRecord(options) {
    const handle = await this.beginRecord(options)
    const cut = options.cut ?? null
    for (let k = 0; k < handle.dataPages.length; k += 1) {
      const cutHere = cut && Number.isInteger(cut.pageIndex) && cut.pageIndex === k ? cut : null
      const outcome = await handle.writePage(k, { cutAfter: cutHere?.afterBytes ?? undefined })
      if (outcome.cut) return handle.finish()
    }
    return handle.finish()
  }

  /**
   * Scan the whole non-volatile image for record blocks and classify each as
   * valid or invalid using header CRC + payload CRC over actual read bytes.
   * This is the post-reboot authority on what is a real waveform record.
   */
  async scanRecords() {
    const image = await this.readBytes('flash', 0, this.geo.board.flash)
    const pageSize = this.geo.pageSize
    const found = []

    for (let offset = 0; offset + HEADER_SIZE <= image.length; offset += 1) {
      if (!RECORD_MAGIC.equals(image.subarray(offset, offset + RECORD_MAGIC.length))) continue
      const header = decodeHeader(image.subarray(offset, offset + HEADER_SIZE))
      if (!header) {
        found.push({ offset, status: 'bogus-header', reasons: ['magic 存在但头部 CRC 无效'] })
        continue
      }

      const headerPages = headerPageCount(pageSize)
      const dataStart = offset + headerPages * pageSize
      const dataLength = header.dataPages * pageSize
      const reasons = []
      if (dataStart + dataLength > image.length) reasons.push('记录区超出 Flash 容量')
      const storedPayload = image.subarray(dataStart, Math.min(image.length, dataStart + dataLength))
      const payloadCrc = crc16(storedPayload)
      const crcOk = storedPayload.length === dataLength && payloadCrc === header.dataCrc

      const pages = []
      for (let k = 0; k < header.dataPages; k += 1) {
        const pOff = dataStart + k * pageSize
        const pageBytes = image.subarray(pOff, pOff + pageSize)
        const hasZero = pageBytes.some(b => b === 0x00)
        const hasErasedTail = [...pageBytes.slice(1)].some(b => b === 0xff)
        pages.push({
          index: k,
          flashPage: pOff / pageSize,
          offset: pOff,
          length: pageBytes.length,
          looksPartiallyWritten: hasZero && hasErasedTail,
        })
      }

      if (!crcOk) {
        reasons.push(`载荷 CRC 不匹配 (header=${header.dataCrc.toString(16)} readback=${payloadCrc.toString(16)})`)
        const partial = pages.find(p => p.looksPartiallyWritten)
        if (partial) reasons.push(`第 ${partial.index} 数据页 (flash page ${partial.flashPage}) 含未写完的擦除尾字节`)
      }

      found.push({ offset, status: crcOk ? 'valid' : 'invalid', reasons, header, pages, payloadCrc })
      // Skip past the block we just classified to avoid re-finding inner magic.
      offset += headerPages * pageSize + dataLength - 1
    }
    return found
  }

  async wear() {
    const inspect = await this.client.inspect()
    return inspect.wear ?? []
  }
}
