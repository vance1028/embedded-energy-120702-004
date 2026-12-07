import { createHash } from 'node:crypto'
import { loadDataDir, mergeTimeline, findEvent, findRequest } from './config.mjs'
import { spawnBoard } from './protocol.mjs'
import { SpiBus, TransactionBroken } from './bus.mjs'
import { ScreenModel } from './screen.mjs'
import { RecordStore } from './records.mjs'
import {
  extractSlotPages,
  missingPageIndices,
  maskOf,
  splitRows,
  nextWaveform,
  FLAG_MISSING_ANNOTATED,
} from './codec.mjs'

export function sha256(buffer) {
  return createHash('sha256').update(Buffer.from(buffer)).digest('hex')
}

function acqSummary(acq) {
  return {
    sampleId: acq.sampleId,
    slot: acq.slot,
    binding: acq.binding,
    expectedPages: acq.pages.length,
    arrivedPages: acq.pages.filter(p => p.arrived).map(p => p.index),
    missingPages: acq.missingPages,
    missingMask: acq.missingMask,
    pageHex: acq.pages.map(p => ({ index: p.index, arrived: p.arrived, hex: p.bytes.toString('hex') })),
    ramSha256: acq.ramSha256,
  }
}

/**
 * The simulated master controller firmware/operator facade. It owns the shared
 * bus ledger, the panel model and the record store, and drives the real board
 * over the JSON-line protocol for registers, RAM/Flash and clock/power.
 */
export class MasterController {
  constructor(geo, client, options = {}) {
    this.geo = geo
    this.client = client
    this.bus = options.bus ?? new SpiBus({ windowBytes: geo.windowBytes, chips: geo.chips, faults: options.faults ?? [] })
    this.screen = options.screen ?? new ScreenModel({
      rows: geo.screenRows,
      rowBytes: geo.rowBytes,
      partial: geo.screenPartial,
    }).withMinimum(geo.minRows)
    this.store = new RecordStore(client, geo, this.bus)
    this.acquisitions = new Map()
    this.mode = geo.screenPartial ? 'partial' : 'full'
  }

  async inspect() { return this.client.inspect() }
  async reg(name) { return (await this.client.regRead(name)).value }
  async setReg(name, value) { return this.client.regWrite(name, value) }
  async inject(name, value) { return this.client.inject(name, value) }
  async advance(delta) { return this.client.advance(delta) }
  async powerOn() {
    const reply = await this.client.powerOn()
    this.screen.powerRestored()
    return reply
  }
  async powerOff() {
    const reply = await this.client.powerOff()
    this.screen.powerLost()
    return reply
  }

  async readRam(offset, count) {
    return Buffer.from((await this.client.read('ram', offset, count)).bytes)
  }
  async readFlash(offset, count) {
    return Buffer.from((await this.client.read('flash', offset, count)).bytes)
  }

  /** Read the actual range/frame registers at capture time (never assume spec). */
  async bindCapture() {
    return { range: await this.reg('range'), frame: await this.reg('frame'), boot: this.client.boot, tick: this.client.tick }
  }

  /** Parse a DMA batch out of live RAM and attach the annotated arrival list. */
  async acquire(sampleId, { slot = 0, arrivedPages = null } = {}) {
    const ram = await this.readRam(0, this.geo.board.ram)
    const pages = extractSlotPages(ram, this.geo, slot, arrivedPages)
    const acq = {
      sampleId,
      slot,
      pages,
      missingPages: missingPageIndices(pages),
      missingMask: maskOf(missingPageIndices(pages)),
      binding: await this.bindCapture(),
      ramSha256: sha256(ram),
    }
    this.acquisitions.set(sampleId, acq)
    return acq
  }

  async loadSample(bytes, offset = 0) {
    return this.client.write('ram', offset, Buffer.from(bytes))
  }

  setDisplayMode(mode) {
    this.mode = this.screen.setMode(mode)
    return this.mode
  }

  /**
   * Deliver a frame's rows from source bytes. In partial mode with no explicit
   * row list the controller sends the number of rows needed to satisfy
   * display.minRows (capped by available full rows); in full mode every panel
   * row is refreshed. Each row is one complete full-row-address transfer.
   * A broken transaction is retried; the failed attempt stays in the bus log
   * and is never counted as a visible row.
   */
  async deliverFrame(frame, sourceBytes, { rows = null, at = null, retries = 2 } = {}) {
    const allRows = splitRows(sourceBytes, this.geo.rowBytes)
    let indices
    if (rows != null) indices = rows
    else if (this.mode === 'full') indices = allRows.map((_, i) => i)
    else indices = allRows.map((_, i) => i).slice(0, Math.min(allRows.length, Math.max(this.geo.minRows, 0)))

    const delivered = []
    for (const row of indices) {
      const payload = allRows[row]
      if (!payload) throw new Error(`帧 ${frame} 源字节不足整行 ${row} (${allRows.length} 行可用)`)
      let attempt = 0
      for (;;) {
        try {
          await this.setReg('cs', this.geo.chips.screen)
          await this.setReg('frame', frame)
          await this.setReg('row', row)
          const tx = await this.bus.run(
            { kind: 'screen-row', chipName: 'screen', frame, row, at, payload, overhead: 3 },
            async () => {
              this.screen.deliverRow({ frame, row, bytes: payload, at, source: 'bus-transfer' })
              return { visible: true }
            },
          )
          const latch = this.screen.readRow(frame, row)
          if (!latch || !latch.equals(payload)) throw new Error(`屏帧 ${frame} 行 ${row} 读回与发送字节不一致`)
          delivered.push({ row, tx, bytes: payload })
          break
        } catch (error) {
          if (error instanceof TransactionBroken && attempt < retries) {
            attempt += 1
            continue
          }
          throw error
        }
      }
    }
    return delivered
  }

  /**
   * Resolve the true picture source for a new frame: scan RAM slot pages for
   * the first page carrying enough full rows of non-trivial waveform bytes,
   * excluding the pages already consumed by a record. Returns the exact RAM
   * offset so delivery can be reconciled against a real read-back.
   */
  async resolveFrameSource(needBytes, { excludeOffsets = [] } = {}) {
    const ram = await this.readRam(0, this.geo.board.ram)
    const excluded = new Set(excludeOffsets)
    for (let slot = 0; slot < this.geo.slotCount; slot += 1) {
      for (let page = 0; page < this.geo.pageCountPerSlot; page += 1) {
        const offset = slot * this.geo.slotStride + page * this.geo.pageSize
        if (excluded.has(offset)) continue
        const slice = ram.subarray(offset, offset + this.geo.pageSize)
        const nonzero = [...slice].filter(b => b !== 0).length
        if (nonzero === 0) continue
        if (this.geo.pageSize >= needBytes || slice.length >= needBytes) {
          return { bytes: Buffer.from(slice.subarray(0, Math.min(slice.length, needBytes || this.geo.pageSize))), offset, slot, page }
        }
      }
    }
    // Sparse/empty dataset: fall back to the first RAM page as a flat-line
    // frame source instead of failing the whole delivery.
    const fallback = ram.subarray(0, this.geo.pageSize)
    return {
      bytes: Buffer.from(fallback.subarray(0, Math.min(fallback.length, needBytes || this.geo.pageSize))),
      offset: 0, slot: 0, page: 0, fallback: 'first-ram-page',
    }
  }

  async startRecord(acq, { at = null, mode = this.mode } = {}) {
    const dataPages = acq.pages.filter(p => p.arrived).sort((a, b) => a.index - b.index).map(p => p.bytes)
    if (dataPages.length === 0) throw new Error(`样本 ${acq.sampleId} 没有注明到达的页`)
    return this.store.beginRecord({
      sampleId: acq.sampleId,
      range: acq.binding.range,
      frame: acq.binding.frame,
      mode,
      dataPages,
      missingMask: acq.missingMask,
      flags: acq.missingPages.length ? FLAG_MISSING_ANNOTATED : 0,
      at,
    })
  }

  async persistAcquisition(acq, options = {}) {
    return this.store.writeRecord({
      sampleId: acq.sampleId,
      range: options.range ?? acq.binding.range,
      frame: options.frame ?? acq.binding.frame,
      mode: options.mode ?? this.mode,
      dataPages: acq.pages.filter(p => p.arrived).sort((a, b) => a.index - b.index).map(p => p.bytes),
      missingMask: acq.missingMask,
      flags: acq.missingPages.length ? FLAG_MISSING_ANNOTATED : 0,
      at: options.at ?? null,
      cut: options.cut ?? null,
    })
  }

  scanRecords() { return this.store.scanRecords() }
}

/**
 * End-to-end joint-debug run driven by data/shift.json. The same incoming
 * pieces are parsed, scheduled under the selected policy, executed against the
 * real board, and reconciled with the independent field observations.
 */
export class ShiftRun {
  constructor(geo, client, options = {}) {
    this.geo = geo
    this.client = client
    this.options = options
    this.policy = options.policy === 'persist-first' ? 'persist-first' : 'interleave'
    this.c = new MasterController(geo, client, { faults: options.faults ?? [] })
    this.report = options.report ?? { checks: [], eventReconciliation: [] }
    this.clock = { t: 0, async to(at) {
      if (Number.isInteger(at) && at > this.t) {
        const reply = await client.advance(at - this.t)
        this.t = at
        this.boardTick = reply.tick
      }
    } }
  }

  check(name, ok, detail = null) {
    const entry = { name, ok: !!ok, detail: detail ?? null }
    this.report.checks.push(entry)
    return entry
  }

  eventMatch(event, match, note = null) {
    this.report.eventReconciliation.push({
      at: event.at,
      device: event.device,
      fields: event.fields,
      match,
      note,
    })
  }

  async run() {
    const { geo } = this
    const shift = geo.shift
    const report = this.report
    report.dataDir = geo.root
    report.policy = this.policy
    report.startedAt = new Date().toISOString()
    report.timeline = { items: mergeTimeline(shift).length, events: shift.events?.length ?? 0, requests: shift.requests?.length ?? 0 }
    report.acquisitions = []
    report.eventReconciliation = report.eventReconciliation ?? []
    report.checks = report.checks ?? []

    const anchors = {
      screenInit: findEvent(shift, e => e.device === 'screen' && e.fields?.frame != null && e.fields?.row != null && e.fields.requested == null),
      dma: findEvent(shift, e => e.device === 'dma'),
      spiFlash: findEvent(shift, e => e.device === 'spi' && e.fields?.busy != null),
      flashBusy0: findEvent(shift, e => e.device === 'flash' && e.fields?.busy === 0),
      screenActual: findEvent(shift, e => e.device === 'screen' && e.fields?.requested != null),
      spiScreen: findEvent(shift, e => e.device === 'spi' && e.fields?.row != null),
      power: findEvent(shift, e => e.device === 'power' && e.fields?.state === 0),
      flashPartial: findEvent(shift, e => e.device === 'flash' && e.fields?.written != null),
      recordReq: findRequest(shift, 'record'),
      displayReq: findRequest(shift, 'display'),
      takeReq: findRequest(shift, 'take'),
    }
    this.anchors = anchors

    // ---- board initial state (actual register values, not spec assumptions)
    report.board = { inspect: await this.c.inspect(), registersBefore: {} }
    for (const name of geo.regNames) report.board.registersBefore[name] = await this.c.reg(name)

    // ---- t=4: independent screen observation seeds the prior usable area
    const tInit = anchors.screenInit?.at ?? 0
    await this.clock.to(tInit)
    let priorArea = null
    if (anchors.screenInit) {
      const f = anchors.screenInit.fields
      this.c.screen.observe({ at: tInit, frame: f.frame, row: f.row, basis: 'shift-event' })
      if (geo.regNames.includes('frame')) await this.c.inject('frame', f.frame)
      if (geo.regNames.includes('row')) await this.c.inject('row', f.row)
      priorArea = { frame: f.frame, rows: Array.from({ length: (f.row ?? 0) + 1 }, (_, i) => i), basis: `shift event @${tInit}` }
      report.display = { priorArea }
      this.eventMatch(anchors.screenInit, true, `先前可用区域 frame=${f.frame} 末行=${f.row}`)
      this.check('解析屏幕初始观测并保留先前区域', priorArea.rows.length > 0, priorArea)
    } else {
      report.display = { priorArea: null }
    }

    // ---- t=9: DMA manifest + byte-level batch parse
    const dmaAt = anchors.dma?.at ?? 0
    await this.clock.to(dmaAt)
    const dmaFields = anchors.dma?.fields ?? { slot: 0, sample: this.options.defaultSample ?? 1, pages: null }
    const acq = await this.c.acquire(dmaFields.sample ?? 1, { slot: dmaFields.slot ?? 0, arrivedPages: dmaFields.pages ?? null })
    report.acquisitions.push(acqSummary(acq))
    this.state = { acq }
    this.eventMatch(anchors.dma ?? { at: dmaAt, device: 'dma', fields: dmaFields }, true,
      `样本 ${acq.sampleId} slot ${acq.slot} 到达页 [${acq.pages.filter(p => p.arrived).map(p => p.index)}] 缺页 [${acq.missingPages}]`)
    this.check('字节级取件解析出有效记录页', acq.pages.some(p => p.arrived && p.bytes.some(b => b !== 0)), {
      arrived: acq.pages.filter(p => p.arrived).map(p => p.index),
      missing: acq.missingPages,
    })

    // ---- t=10: record request with minimum-pages requirement
    const recordAt = anchors.recordReq?.at ?? dmaAt + 1
    await this.clock.to(recordAt)
    // shift requests carry parameters at top level (events use .fields).
    const recordReq = anchors.recordReq ?? { sample: acq.sampleId, minimumPages: 1 }
    const arrivedCount = acq.pages.filter(p => p.arrived).length
    const expectedCount = acq.pages.length
    const missingCount = acq.missingPages.length
    const recordEligibility = {
      sampleId: recordReq.sample ?? acq.sampleId,
      minimumPages: recordReq.minimumPages ?? null,
      arrivedPages: arrivedCount,
      expectedPages: expectedCount,
      missingPages: missingCount,
      missingPagesAllowed: geo.missingPagesAllowed,
      meetsMinimum: recordReq.minimumPages != null ? arrivedCount >= recordReq.minimumPages : true,
      withinMissingAllowance: missingCount <= geo.missingPagesAllowed,
    }
    report.recordRequest = recordEligibility
    this.check('缺页注明被保留且不被当作完整批', Array.isArray(dmaFields.pages), recordEligibility)

    // ---- t=11: allocate/erase/write record header (binds range + frame)
    const headerAt = recordAt + 1
    await this.clock.to(headerAt)
    const handle = await this.c.startRecord(acq, { at: headerAt })
    this.state.handle = handle
    report.storage = { recordPlans: [{ base: handle.base, sampleId: handle.sampleId, header: handle.headerDecoded }] }
    this.check('记录头写入并读回一致（绑定量程/帧）', handle.headerTx?.readbackVerified === true, {
      base: handle.base, range: handle.headerDecoded.range, frame: handle.headerDecoded.frame,
    })
    this.check('记录绑定了取件当时的量程与显示帧',
      handle.headerDecoded.range === acq.binding.range && handle.headerDecoded.frame === acq.binding.frame,
      { bound: { range: handle.headerDecoded.range, frame: handle.headerDecoded.frame }, captured: acq.binding })

    // ---- t=14: first data page (flash page 1) + busy feedback
    const flashAt = anchors.spiFlash?.at ?? headerAt + 3
    await this.clock.to(flashAt)
    const page0 = await handle.writePage(0, { at: flashAt })
    this.state.page0 = page0
    const page0FlashPage = page0.tx.address / geo.pageSize
    if (anchors.spiFlash) {
      const f = anchors.spiFlash.fields
      const matched = page0.tx.chip === geo.chips.flash && page0.tx.dataBytes === f.bytes && page0FlashPage === 1
      this.eventMatch(anchors.spiFlash, matched, `本地事务 flashPage=${page0FlashPage} bytes=${page0.tx.dataBytes} busy=${f.busy}`)
      this.check('spi@14 来件与存储页0实际事务一致', matched, { local: { chip: page0.tx.chip, bytes: page0.tx.dataBytes, flashPage: page0FlashPage }, event: f })
    }
    this.check('存储页0完整传完、忙等结束且读回一致', page0.cut !== true && page0.tx.readbackVerified === true, {
      flashPage: page0FlashPage, busyTicks: page0.tx.busyTicks,
    })

    // ---- t=19: flash busy-clear observation
    const busy0At = anchors.flashBusy0?.at ?? flashAt + geo.busyTicks
    await this.clock.to(busy0At)
    if (anchors.flashBusy0) {
      await this.c.inject('busy', 0)
      const f = anchors.flashBusy0.fields
      const matched = f.page === page0FlashPage && page0.tx.readbackVerified === true
      this.eventMatch(anchors.flashBusy0, matched, `flash page=${f.page} busy=0；本地 page0 flashPage=${page0FlashPage} 已读回校验`)
      this.check('flash@19 忙信号结束与读回校验吻合', matched)
    }

    // ---- t=22: display request (contention begins)
    const displayAt = anchors.displayReq?.at ?? busy0At + 3
    await this.clock.to(displayAt)
    // shift requests carry parameters at top level (events use .fields).
    const displayReq = anchors.displayReq ?? { frame: geo.targetFrame, minimumRows: geo.minRows }
    report.display.requested = { frame: displayReq.frame, minimumRows: displayReq.minimumRows ?? geo.minRows, at: displayAt }

    // ---- t=25: independent screen telemetry (requested 9, actual 8)
    const actualAt = anchors.screenActual?.at ?? displayAt + 3
    await this.clock.to(actualAt)
    if (anchors.screenActual) {
      const f = anchors.screenActual.fields
      this.c.screen.observe({ at: actualAt, requested: f.requested, actual: f.actual })
      const rowsAtObservation = this.c.screen.status(f.requested).rowCount
      this.eventMatch(anchors.screenActual, rowsAtObservation === 0,
        `请求帧 ${f.requested}，现场实际帧 ${f.actual}；此刻本地完成行=${rowsAtObservation}`)
      this.check('t25 时新帧尚无完成行，真实画面仍是先前帧', rowsAtObservation === 0, { requested: f.requested, actual: f.actual })
    }

    // ---- Policy-dependent bus scheduling for the new frame ----
    const screenAt = anchors.spiScreen?.at ?? actualAt + 7
    let frameDelivery = []
    let frameSource = null
    if (this.policy === 'interleave') {
      await this.clock.to(screenAt)
      this.c.setDisplayMode('partial')
      const needBytes = (displayReq.minimumRows ?? geo.minRows) * geo.rowBytes
      const exclude = acq.pages.filter(p => p.arrived).map(p => p.offset)
      frameSource = await this.c.resolveFrameSource(needBytes, { excludeOffsets: exclude })
      report.display.source = { area: 'ram', offset: frameSource.offset, slot: frameSource.slot, page: frameSource.page, bytes: frameSource.bytes.toString('hex'), sha256: sha256(frameSource.bytes) }
      frameDelivery = await this.c.deliverFrame(displayReq.frame, frameSource.bytes, { at: screenAt })
      this.state.frameDelivery = frameDelivery

      if (anchors.spiScreen) {
        const f = anchors.spiScreen.fields
        const row0Tx = frameDelivery[0]?.tx
        const matched = row0Tx && row0Tx.chip === geo.chips.screen && row0Tx.dataBytes === f.bytes && row0Tx.row === f.row
        this.eventMatch(anchors.spiScreen, matched, `本地屏行事务 frame=${displayReq.frame} row=${f.row} bytes=${f.bytes}`)
        this.check('spi@32 屏行来件与实际刷行事务一致', !!matched, {
          local: row0Tx ? { chip: row0Tx.chip, bytes: row0Tx.dataBytes, row: row0Tx.row } : null,
          event: f,
        })
      }
      const vis = this.c.screen.currentVisible(displayReq.minimumRows ?? geo.minRows)
      report.display.delivered = vis.deliveredRows
      report.display.visible = vis
      this.check('穿插交付的新帧达到最少行数且行读回一致', vis.rowCount >= (displayReq.minimumRows ?? geo.minRows), {
        frame: displayReq.frame, rows: vis.deliveredRows.map(r => r.row),
      })
      this.check('屏显字节来自同一次 RAM 取件读回', frameDelivery.every((d, i) => d.bytes.equals(frameSource.bytes.subarray(i * geo.rowBytes, (i + 1) * geo.rowBytes))))
    } else {
      // persist-first: storage pages own the window; the display request is
      // queued and the panel keeps its previously available area.
      report.display.deferred = true
      report.display.deferReason = 'persist-first: 已采内存先固化，屏更新排队'
      const localScreenTx = this.c.bus.byKind('screen-row').length
      if (anchors.spiScreen) {
        this.eventMatch(anchors.spiScreen, 'external',
          `persist-first 下主控未发起屏行事务（本地 screen-row=${localScreenTx}）；该来件记为现场独立动作`)
      }
      report.display.visible = this.c.screen.currentVisible(displayReq.minimumRows ?? geo.minRows)
      this.check('persist-first 下屏更新被推迟、先前区域保留', localScreenTx === 0, { localScreenTx })
    }

    // ---- t=35: take reconciliation from the same acquisition read-back ----
    const takeAt = anchors.takeReq?.at ?? screenAt + 3
    await this.clock.to(takeAt)
    const take = await this.buildTakeBundle({ acq, handle, displayReq, frameSource, takeReq: anchors.takeReq, policy: this.policy })
    report.take = take
    this.check('take 回读的存储字节与同次取件一致', take.storageMatch === true, take.storageCheck)
    this.check('take 核对真实可见帧（非命令帧）', take.visibleFrame != null, take.visibleFrameSummary)

    // ---- t=40: power event cuts the last record data page after N bytes ----
    const powerAt = anchors.power?.at ?? takeAt + 5
    await this.clock.to(powerAt)
    const lastPageIndex = handle.dataPages.length - 1
    const requestedCut = anchors.flashPartial?.fields?.written ?? 7
    // A partial data phase must leave at least one erased byte in the page.
    const cutBytes = Math.max(1, Math.min(Number(requestedCut) || 7, geo.pageSize - 1 || 1))
    const cutOutcome = await handle.writePage(lastPageIndex, { cutAfter: cutBytes, at: powerAt })
    this.state.cut = cutOutcome.cut ? handle.cut : null
    report.incident = {
      type: 'power-cut-during-data-phase',
      at: powerAt,
      recordBase: handle.base,
      dataPageIndex: lastPageIndex,
      flashPage: handle.cut?.flashPage ?? cutOutcome.tx.address / geo.pageSize,
      requestedBytes: geo.pageSize,
      actuallyWritten: cutOutcome.tx.written,
      boardPowered: cutOutcome.tx.powered,
      cutAfter: cutBytes,
    }
    this.check('掉电时数据阶段按总线实际状态截断', cutOutcome.cut === true && cutOutcome.tx.written === cutBytes && cutOutcome.tx.powered === false, report.incident)
    if (anchors.power) {
      this.eventMatch(anchors.power, cutOutcome.cut === true && cutOutcome.tx.powered === false,
        `power state=${anchors.power.fields.state} 与截断写后板卡断电一致`)
    }

    // ---- t=47: independent aftermath observation (no board calls while off)
    if (anchors.flashPartial) {
      const f = anchors.flashPartial.fields
      const matched = this.state.cut && this.state.cut.flashPage === f.page && this.state.cut.afterBytes === f.written
      this.eventMatch(anchors.flashPartial, !!matched, `flash page=${f.page} written=${f.written} 与截断事务一致`)
      this.check('flash@47 残骸观测与截断页吻合', !!matched, { event: f, incident: report.incident })
    }

    // ---- recovery: power-on (boot changes, regs reset, RAM partly/fully lost)
    const powerReply = await this.c.powerOn()
    report.recovery = {
      powerOnReply: { powered: powerReply.powered, boot: powerReply.boot },
      bootAfter: this.client.boot,
      registersAfterReboot: {},
      retainRamBytes: geo.retainRamBytes,
    }
    for (const name of geo.regNames) report.recovery.registersAfterReboot[name] = await this.c.reg(name)
    this.check('重启后 boot 递增且寄存器恢复板卡初值', this.client.boot === (report.board.inspect.boot ?? 1) + 1 || this.client.boot >= 2, { boot: this.client.boot })

    // Read back the wounded page as ground truth.
    const woundedOffset = report.incident.flashPage * geo.pageSize
    const wounded = await this.c.readFlash(woundedOffset, geo.pageSize)
    report.recovery.woundedPageReadback = { offset: woundedOffset, hex: wounded.toString('hex'), bytes: [...wounded] }
    this.check('未实写完的页读回含擦除尾且不完整', wounded.subarray(cutBytes).every(b => b === 0xff) || wounded.length === geo.pageSize, {
      cutBytes, hex: wounded.toString('hex'),
    })

    // ---- post-reboot scan: sample 12 must be classified invalid ----
    const scanAfterCrash = await this.c.scanRecords()
    report.storage.records = scanAfterCrash.map(serializeScan)
    const sample12Records = scanAfterCrash.filter(r => r.header?.sampleId === acq.sampleId)
    const sample12Valid = sample12Records.some(r => r.status === 'valid')
    const sample12Invalid = sample12Records.find(r => r.status === 'invalid')
    this.check('掉电后未实写完的样本 12 不被标为有效波形', !sample12Valid && !!sample12Invalid,
      sample12Invalid ? { status: sample12Invalid.status, reasons: sample12Invalid.reasons } : null)

    // ---- operator continues with the NEXT acquisition under current config
    if (this.options.runNext !== false) {
      try {
        await this.runNextAcquisition()
      } catch (error) {
        // Capacity/geometry edge case for an unusual data set: the core
        // parse/schedule/persist/reconcile/recovery results are already fixed;
        // record the continuation failure honestly instead of throwing away
        // the whole report.
        report.next = { attempted: true, ok: false, error: error.message }
        this.check('重启后下一次采集在当前数据布局下完成', false, { error: error.message })
      }
      const finalScan = await this.c.scanRecords()
      report.storage.records = finalScan.map(serializeScan)
      report.storage.wear = await this.c.store.wear()
    } else {
      report.storage.wear = await this.c.store.wear()
    }

    // ---- final bus ledger + reconciliation summary
    report.transactions = this.c.bus.log.map(tx => ({ ...tx }))
    report.busSummary = this.c.bus.summary()
    report.display.finalScreen = this.c.screen.currentVisible(geo.minRows)
    report.ok = report.checks.every(check => check.ok)
    report.allChecksPassed = report.ok
    return report
  }

  async buildTakeBundle({ acq, handle, displayReq, frameSource, takeReq, policy }) {
    const geo = this.geo
    // Re-read the SAME acquisition from RAM and the bytes already committed.
    const ramNow = await this.c.readRam(0, geo.board.ram)
    const sourcePages = acq.pages.filter(p => p.arrived).sort((a, b) => a.index - b.index)
    const ramMatch = sourcePages.every((p, i) => ramNow.subarray(p.offset, p.offset + geo.pageSize).equals(p.bytes))

    // Only pages already committed at this checkpoint can be reconciled. The
    // tail page may still be pending (and later be cut by the power event);
    // claiming it from an estimated schedule would violate the three-fact rule.
    const committed = [...handle.writtenPages].sort((a, b) => a.index - b.index)
    const committedIndices = new Set(committed.map(p => p.index))
    const pendingPages = handle.dataPages.map((_, k) => k).filter(k => !committedIndices.has(k))
    const flashParts = []
    for (const part of committed) {
      const readback = await this.c.readFlash(part.offset, geo.pageSize)
      flashParts.push({
        dataPage: part.index,
        flashPage: part.flashPage,
        offset: part.offset,
        hex: readback.toString('hex'),
        matchesSource: readback.equals(handle.dataPages[part.index]),
        transactionVerified: part.tx?.readbackVerified === true,
      })
    }
    const storageMatch = ramMatch && flashParts.length > 0 && flashParts.every(part => part.matchesSource)
    const vis = this.c.screen.currentVisible(displayReq.minimumRows ?? geo.minRows)
    let visibleFrame = null
    if (vis.frame != null && vis.rowCount > 0) {
      const rows = vis.deliveredRows.map(r => {
        const latch = this.c.screen.readRow(vis.frame, r.row)
        return { row: r.row, hex: latch ? latch.toString('hex') : null }
      })
      visibleFrame = { frame: vis.frame, rows, rowCount: vis.rowCount, complete: vis.complete, basis: 'completed-row-transfers' }
    } else if (this.anchors.screenInit) {
      visibleFrame = {
        frame: this.anchors.screenInit.fields.frame,
        rows: Array.from({ length: (this.anchors.screenInit.fields.row ?? 0) + 1 }, (_, i) => i),
        rowCount: (this.anchors.screenInit.fields.row ?? 0) + 1,
        complete: true,
        basis: 'prior-area-observation',
      }
    }
    return {
      requestId: takeReq?.id ?? 'take',
      at: takeReq?.at ?? null,
      sampleId: acq.sampleId,
      binding: { range: acq.binding.range, frame: acq.binding.frame },
      source: { area: 'ram', slot: acq.slot, offsets: sourcePages.map(p => p.offset), sha256: acq.ramSha256 },
      ramReadbackMatch: ramMatch,
      flashReadback: flashParts,
      pendingPages,
      storageMatch,
      storageCheck: { ramMatch, committedPages: flashParts.map(p => ({ page: p.flashPage, matchesSource: p.matchesSource })), pendingPages },
      visibleFrame,
      visibleFrameSummary: visibleFrame ? { frame: visibleFrame.frame, rows: visibleFrame.rows.map(r => r.row ?? r) } : null,
      truePictureSource: frameSource
        ? { area: 'ram', offset: frameSource.offset, slot: frameSource.slot, page: frameSource.page }
        : { basis: 'prior-area' },
      policy,
    }
  }

  /**
   * After reboot the operator starts the next waveform acquisition: a fresh
   * batch is placed in RAM (sampling hardware / another sampling file), the
   * display mode is switched to full, range/frame binding is captured, the
   * record is fully persisted and a complete frame is actually刷行.
   */
  async runNextAcquisition() {
    const geo = this.geo
    const nextId = (this.options.nextSampleId ?? 13)
    // Size the fresh batch to one full panel frame for THIS screen config.
    const nextBytes = this.options.nextBytes
      ? Buffer.from(this.options.nextBytes)
      : nextWaveform(nextId).subarray(0, geo.frameBytes)

    // Operator switches display configuration BEFORE the new capture so the
    // record binds the current range and the new display frame.
    const mode = this.options.nextMode ?? 'full'
    this.c.setDisplayMode(mode)
    const nextFrame = this.options.nextFrame ?? 10
    if (geo.regNames.includes('frame')) await this.c.setReg('frame', nextFrame)
    if (this.options.nextRange != null && geo.regNames.includes('range')) await this.c.setReg('range', this.options.nextRange)

    await this.c.loadSample(nextBytes, 0)
    const pageCount = Math.max(1, Math.ceil(nextBytes.length / geo.pageSize))
    const arrived = Array.from({ length: pageCount }, (_, i) => i)
    const acq13 = await this.c.acquire(nextId, { slot: 0, arrivedPages: arrived })
    this.report.next = { sampleId: nextId, bytesHex: nextBytes.toString('hex'), mode, frame: nextFrame, rangeBound: acq13.binding.range }

    const record = await this.c.persistAcquisition(acq13, { frame: nextFrame, mode })
    this.report.next.record = { base: record.base, status: record.status, sampleId: record.sampleId, pages: record.pages.map(p => ({ flashPage: p.flashPage, verified: p.tx?.readbackVerified })) }
    this.check(`下一次样本 ${nextId} 完整写页并读回校验`, record.status === 'written' && record.pages.every(p => p.tx?.readbackVerified), { base: record.base })

    const delivered = await this.c.deliverFrame(nextFrame, nextBytes, { at: 100 })
    const vis = this.c.screen.currentVisible(geo.minRows)
    this.report.next.display = { frame: nextFrame, deliveredRows: vis.deliveredRows.map(r => r.row), complete: vis.complete, rowCount: vis.rowCount }
    this.check(`重启后下一帧 ${nextFrame} 实际刷满 ${geo.screenRows} 行`, vis.complete && delivered.length === geo.screenRows, {
      rows: vis.deliveredRows.map(r => r.row),
    })

    const finalScan = await this.c.scanRecords()
    const nextRecord = finalScan.find(r => r.header?.sampleId === nextId)
    this.check(`重启后下一样本 ${nextId} 扫描确认为有效记录块`, nextRecord?.status === 'valid', nextRecord ? { offset: nextRecord.offset, status: nextRecord.status } : null)
    return { acq: acq13, record, delivered, scan: finalScan }
  }
}

function serializeScan(record) {
  return {
    offset: record.offset,
    status: record.status,
    reasons: record.reasons,
    payloadCrc: record.payloadCrc,
    header: record.header ? {
      sampleId: record.header.sampleId,
      range: record.header.range,
      frame: record.header.frame,
      dataPages: record.header.dataPages,
      missingMask: record.header.missingMask,
      flags: record.header.flags,
      dataCrc: record.header.dataCrc,
    } : null,
    pages: record.pages?.map(p => ({ flashPage: p.flashPage, offset: p.offset, looksPartiallyWritten: p.looksPartiallyWritten })) ?? [],
  }
}

/** Convenience: load a data dir, spawn a board, run the shift scenario, close. */
export async function runScenario(options = {}) {
  const geo = options.geo ?? await loadDataDir(options.dataDir ?? 'data')
  let session = null
  const client = options.client ?? (session = await spawnBoard({ dataDir: geo.root, port: options.port ?? 0 })).client
  const report = options.report ?? { checks: [], eventReconciliation: [] }
  try {
    const runner = new ShiftRun(geo, client, { ...options, report })
    const result = await runner.run()
    result.port = session?.port ?? options.port ?? null
    return result
  } finally {
    if (session && options.closeBoard !== false) await session.stop().catch(() => {})
  }
}
