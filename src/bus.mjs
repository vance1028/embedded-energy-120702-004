/**
 * One SPI controller shared by the NOR storage (chip 1 by convention) and the
 * waveform panel (chip 2). Every transaction is serialized through this bus.
 *
 * Three facts are kept strictly separate from one another:
 *   1. bytes actually clocked on the bus (this module's transaction log,
 *      including a truncated prefix when a transaction breaks);
 *   2. storage completion (RecordStore read-back + busy handling);
 *   3. rows that actually latched on the panel (ScreenModel).
 *
 * A data phase that has started is non-interruptible by scheduling decisions:
 * the executor runs the commit to its conclusion (or the environment fault
 * cuts it after the actually-transferred prefix). Scheduling never commits a
 * page/row based on an estimated release time.
 */

export class TransactionBroken extends Error {
  constructor(message, { expectedData = 0, transferredData = 0, transaction = null } = {}) {
    super(message)
    this.name = 'TransactionBroken'
    this.expectedData = expectedData
    this.transferredData = transferredData
    this.transaction = transaction
  }
}

let transactionSeq = 0

export class SpiBus {
  constructor({ windowBytes = 40, chips = { flash: 1, screen: 2 }, faults = [] } = {}) {
    this.windowBytes = windowBytes
    this.chips = { ...chips }
    this.log = []
    this.faults = faults.map(fault => ({ ...fault, consumed: false }))
    this._chain = Promise.resolve()
  }

  /** Arm a one-shot (or persistent) bus fault. match(tx) decides the target. */
  addFault(fault) {
    const armed = { once: true, afterBytes: 0, ...fault, consumed: false }
    this.faults.push(armed)
    return armed
  }

  clearFaults() {
    this.faults.length = 0
  }

  /**
   * Run one CS-asserted transaction. `spec`:
   *   { kind, chip|chipName, at, address, frame, row, payload (Buffer|number[]),
   *     overhead (protocol bytes per transaction, default 4) }
   * `commit({ tx, data })` performs the device effect (board flash write or
   * panel row latch). It is only called when the full data phase is clocked.
   */
  run(spec, commit) {
    const job = this._chain.then(() => this.#execute(spec, commit))
    // Keep the chain alive even when a transaction fails; callers handle the
    // rejection of the returned promise.
    this._chain = job.then(() => {}, () => {})
    return job
  }

  async #execute(spec, commit) {
    const data = spec.payload == null ? Buffer.alloc(0) : Buffer.from(spec.payload)
    const overhead = spec.overhead ?? 4
    const wireBytes = data.length + overhead
    // The controller window limits a single CS session; count the windowed
    // chunks the transfer would require. All shipped operations fit one window.
    const payloadPerWindow = Math.max(1, this.windowBytes - overhead)
    const chunks = Math.max(1, Math.ceil(wireBytes / this.windowBytes), Math.ceil(data.length / payloadPerWindow))

    const chip = spec.chip ?? this.chips[spec.chipName] ?? null
    const tx = {
      seq: ++transactionSeq,
      at: spec.at ?? null,
      kind: spec.kind ?? 'spi',
      chip,
      chipName: spec.chipName ?? (chip === this.chips.flash ? 'flash' : chip === this.chips.screen ? 'screen' : null),
      address: spec.address ?? null,
      frame: spec.frame ?? null,
      row: spec.row ?? null,
      dataBytes: data.length,
      overheadBytes: overhead,
      wireBytes,
      windowBytes: this.windowBytes,
      chunks,
      status: 'running',
      transferredData: 0,
      startedAt: spec.startedAt ?? null,
    }
    this.log.push(tx)

    const fault = this.faults.find(f => !f.consumed && (f.match ? f.match(tx) : true))
    if (fault) {
      if (fault.once !== false) fault.consumed = true
      const after = Math.max(0, Math.min(Number.isInteger(fault.afterBytes) ? fault.afterBytes : 0, data.length))
      tx.status = 'broken'
      tx.transferredData = after
      tx.error = fault.message ?? 'spi-transaction-broken'
      tx.fault = fault.name ?? 'injected'
      throw new TransactionBroken(`${tx.kind} 事务在传 ${after}/${data.length} 字节后中断`, {
        expectedData: data.length,
        transferredData: after,
        transaction: tx,
      })
    }

    let commitResult = null
    try {
      commitResult = await commit({ tx, data })
    } catch (error) {
      tx.status = 'failed'
      tx.error = error.message
      throw error
    }

    tx.status = 'ok'
    tx.transferredData = data.length
    if (commitResult && typeof commitResult === 'object') {
      if (Number.isInteger(commitResult.written)) tx.written = commitResult.written
      if (commitResult.powered !== undefined) tx.powered = commitResult.powered
      if (commitResult.readbackVerified !== undefined) tx.readbackVerified = commitResult.readbackVerified
      if (commitResult.visible !== undefined) tx.visible = commitResult.visible
      if (commitResult.boot !== undefined) tx.boot = commitResult.boot
      if (commitResult.tick !== undefined) tx.tick = commitResult.tick
    }
    return tx
  }

  byKind(kind) {
    return this.log.filter(tx => tx.kind === kind)
  }

  summary() {
    const ok = this.log.filter(tx => tx.status === 'ok').length
    const broken = this.log.filter(tx => tx.status === 'broken').length
    const failed = this.log.filter(tx => tx.status === 'failed').length
    const transferredBytes = this.log.reduce((sum, tx) => sum + (tx.status === 'ok' ? tx.dataBytes : tx.transferredData), 0)
    return { transactions: this.log.length, ok, broken, failed, transferredBytes }
  }
}
