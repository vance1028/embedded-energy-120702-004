/**
 * Small waveform panel model.
 *
 * The panel supports partial (region) refresh, but the old firmware addresses
 * only a complete row: a row transfer is exactly rowBytes and the row becomes
 * visible only after its full payload has been clocked and latched. A draw
 * command (frame select) alone never makes pixels appear.
 *
 * This model is the "true screen source" ledger used for reconciliation with
 * the independent screen observations in shift.json. Commanded/requested frame
 * ids are recorded separately from delivered rows.
 */
export class ScreenModel {
  constructor({ rows = 4, rowBytes = 8, partial = true } = {}) {
    this.rowsPerFrame = rows
    this.rowBytes = rowBytes
    this.partialCapable = partial
    this.mode = partial ? 'partial' : 'full'
    /** frameId -> Map<rowIndex, { bytes: Buffer, at, txnSeq, source }> */
    this.frames = new Map()
    /** Independent field observations from shift.json / injects. */
    this.observations = []
    this.activeFrame = null
    this.powered = true
  }

  reset() {
    this.frames.clear()
    this.observations = []
    this.activeFrame = null
    this.powered = true
    this.mode = this.partialCapable ? 'partial' : 'full'
  }

  powerLost() {
    // Whole bench power loss wipes panel GRAM; the previously visible area is
    // only remembered through the shift observations, not as live pixels.
    this.powered = false
    this.frames.clear()
    this.activeFrame = null
  }

  powerRestored() {
    this.powered = true
  }

  setMode(mode) {
    if (mode !== 'partial' && mode !== 'full') throw new Error(`未知显示方式: ${mode}`)
    if (mode === 'partial' && !this.partialCapable) throw new Error('该屏配置不支持局部刷新')
    this.mode = mode
    return this.mode
  }

  ensureFrame(frameId) {
    if (!this.frames.has(frameId)) this.frames.set(frameId, new Map())
    return this.frames.get(frameId)
  }

  /** Record an independent device reading (shift event or injected feedback). */
  observe(observation) {
    const record = { ...observation, observedAt: observation.at ?? null }
    this.observations.push(record)
    if (Number.isInteger(observation.frame)) {
      const frame = this.ensureFrame(observation.frame)
      if (Number.isInteger(observation.row)) {
        frame.set(`observed-row-${observation.row}`, { row: observation.row, at: observation.at ?? null })
        frame.observedLastRow = Math.max(frame.observedLastRow ?? -1, observation.row)
      }
      if (observation.actual !== undefined) record.actualFrame = observation.actual
    }
    return record
  }

  /**
   * Latch one complete row. Throws if the payload is not exactly one full row
   * (old firmware has no sub-row addressing); a truncated transaction must
   * not update the panel.
   */
  deliverRow({ frame, row, bytes, at = null, txnSeq = null, source = 'bus-transfer' }) {
    if (!this.powered) throw new Error('screen-off')
    const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    if (payload.length !== this.rowBytes) {
      throw new Error(`行 ${row} 载荷 ${payload.length} 字节 != 整行 ${this.rowBytes} 字节，旧版行地址不接受半行`)
    }
    if (!Number.isInteger(row) || row < 0 || row >= this.rowsPerFrame) {
      throw new Error(`行地址越界: ${row} (屏共 ${this.rowsPerFrame} 行)`)
    }
    const frameMap = this.ensureFrame(frame)
    frameMap.set(row, { bytes: Buffer.from(payload), at, txnSeq, source })
    this.activeFrame = frame
    return { frame, row, bytes: Buffer.from(payload), visible: true }
  }

  /** Simulated read-back of a latched row (the panel row latch). */
  readRow(frame, row) {
    return this.frames.get(frame)?.get(row)?.bytes ?? null
  }

  deliveredRows(frame) {
    const map = this.frames.get(frame)
    if (!map) return []
    return [...map.keys()]
      .filter(key => typeof key === 'number')
      .sort((a, b) => a - b)
      .map(row => ({ row, ...map.get(row) }))
  }

  status(frame = this.activeFrame) {
    if (frame == null) return { frame: null, deliveredRows: [], rowCount: 0, complete: false, minimumRowsMet: false }
    const rows = this.deliveredRows(frame)
    return {
      frame,
      mode: this.mode,
      deliveredRows: rows.map(r => ({ row: r.row, at: r.at, txnSeq: r.txnSeq, source: r.source, bytesHex: r.bytes.toString('hex') })),
      rowCount: rows.length,
      complete: rows.length === this.rowsPerFrame,
      // Minimum-row gate is evaluated by the caller with contract.display.minRows.
      minimumRowsMet: rows.length >= (this._minRows ?? 1),
    }
  }

  withMinimum(minRows) {
    this._minRows = minRows
    return this
  }

  /** The frame/rows that are actually on the panel right now. */
  currentVisible(minRows = 1) {
    if (this.activeFrame == null) {
      return { frame: null, mode: this.mode, deliveredRows: [], rows: [], rowCount: 0, complete: false, minimumRowsMet: false }
    }
    const status = this.status(this.activeFrame)
    return { ...status, rows: status.deliveredRows.map(r => r.row), minimumRowsMet: status.rowCount >= minRows }
  }

  /**
   * Reconcile commanded/requested frames against actual delivered rows and the
   * independent shift observations. Returns machine-readable matches.
   */
  reconcile(requestedFrame, minRows) {
    const current = this.currentVisible(minRows)
    const observations = this.observations
    const actualObservations = observations
      .filter(o => o.actual !== undefined)
      .map(o => ({ at: o.at, requested: o.requested ?? requestedFrame, actual: o.actual }))
    const rowObservations = observations
      .filter(o => o.frame !== undefined && o.row !== undefined && o.requested === undefined)
      .map(o => ({ at: o.at, frame: o.frame, row: o.row }))
    return {
      requestedFrame,
      requestedMinimumRows: minRows,
      currentVisible: current,
      actualFrameObservations: actualObservations,
      rowObservations,
      // The true source is the frame with completed row transfers, not the
      // last frame id written to the frame register.
      trueSource: current.rowCount > 0
        ? { frame: current.frame, rows: current.deliveredRows.map(r => r.row), basis: 'completed-row-transfers' }
        : { frame: null, rows: [], basis: 'no-completed-row-transfers' },
    }
  }
}
