import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { runScenario } from '../src/master.mjs'
import { createAltDataDir } from '../src/fixtures.mjs'
import { loadDataDir } from '../src/config.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = resolve(repoRoot, 'data')

async function readInitialWave() {
  const initial = await readFile(resolve(dataDir, 'initial.bin'))
  return {
    slot0Page0: Buffer.from(initial.subarray(0, 16)),
    slot1Page0: Buffer.from(initial.subarray(64, 80)),
  }
}

test('默认 shift 全流程（interleave）：三件事分离、事件全核对、掉电页无效、下次采集成功', { timeout: 60000 }, async () => {
  const report = await runScenario({ dataDir, policy: 'interleave' })
  const waves = await readInitialWave()

  assert.equal(report.allChecksPassed, true, JSON.stringify(report.checks.filter(c => !c.ok), null, 2))
  assert.equal(report.policy, 'interleave')

  // All eight shift events are reconciled (7 local matches + the power event).
  const matched = report.eventReconciliation.filter(e => e.match === true)
  assert.equal(matched.length, report.eventReconciliation.length,
    report.eventReconciliation.map(e => `${e.device}@${e.at}:${String(e.match)}`).join('\n'))

  // Acquisition parsing and the honest minimum-pages gap.
  const acq = report.acquisitions[0]
  assert.equal(acq.sampleId, 12)
  assert.deepEqual(acq.arrivedPages, [0, 1])
  assert.deepEqual(acq.missingPages, [2, 3])
  assert.equal(acq.binding.range, 1)
  assert.equal(acq.binding.frame, 8)
  assert.equal(report.recordRequest.minimumPages, 3)
  assert.equal(report.recordRequest.meetsMinimum, false)
  assert.equal(report.recordRequest.withinMissingAllowance, false)

  // Incident: flash page 2 (record data page 1) cut after exactly 7 bytes.
  assert.equal(report.incident.flashPage, 2)
  assert.equal(report.incident.actuallyWritten, 7)
  assert.equal(report.incident.requestedBytes, 16)
  assert.equal(report.incident.boardPowered, false)
  const wounded = report.recovery.woundedPageReadback.bytes
  assert.deepEqual(wounded.slice(0, 7), [0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(wounded.slice(7), Array(9).fill(0xff))
  assert.equal(report.recovery.bootAfter, 2)

  // Post-reboot scan: sample 12 is invalid and never a valid waveform record.
  const rec12 = report.storage.records.find(r => r.header?.sampleId === 12)
  assert.ok(rec12, 'sample 12 记录块存在（含坏头/CRC 判定）')
  assert.equal(rec12.status, 'invalid')
  assert.ok(rec12.reasons.some(r => r.includes('CRC')))
  assert.ok(!report.storage.records.some(r => r.header?.sampleId === 12 && r.status === 'valid'))

  // The next acquisition (sample 13) is fully persisted as a valid block @64.
  const rec13 = report.storage.records.find(r => r.header?.sampleId === 13)
  assert.ok(rec13)
  assert.equal(rec13.status, 'valid')
  assert.equal(rec13.offset, 64)
  assert.equal(rec13.header.range, 1)
  assert.equal(rec13.header.frame, 10)
  assert.equal(report.next.record.status, 'written')
  assert.equal(report.next.display.complete, true)
  assert.deepEqual(report.next.display.deliveredRows, [0, 1, 2, 3])

  // Take bundle: storage read-back matches the SAME acquisition bytes; the
  // visible frame 9 comes from RAM slot 1 (the newer waveform), not sample 12.
  const take = report.take
  assert.equal(take.sampleId, 12)
  assert.equal(take.storageMatch, true)
  assert.deepEqual(take.binding, { range: 1, frame: 8 })
  assert.equal(take.visibleFrame.frame, 9)
  assert.deepEqual(take.visibleFrame.rows.map(r => r.row), [0, 1])
  assert.equal(take.truePictureSource.offset, 64)
  assert.equal(take.truePictureSource.slot, 1)
  // Delivered frame-9 row bytes are exactly the two 8-byte halves of the
  // slot-1 waveform read from the board image.
  const frame9Rows = report.display.delivered
  assert.equal(frame9Rows.length, 2)
  assert.equal(frame9Rows[0].bytesHex, waves.slot1Page0.subarray(0, 8).toString('hex'))
  assert.equal(frame9Rows[1].bytesHex, waves.slot1Page0.subarray(8, 16).toString('hex'))
  // The persisted first data page of sample 12 is the slot-0 waveform.
  const page1 = take.flashReadback.find(p => p.flashPage === 1)
  assert.equal(page1.matchesSource, true)
  assert.equal(page1.hex, waves.slot0Page0.toString('hex'))
  // The pending tail page was correctly excluded from the t=35 checkpoint.
  assert.deepEqual(take.pendingPages, [1])

  // Bus ledger distinguishes transferred bytes and records the cut transaction.
  const cutTx = report.transactions.find(tx => tx.kind === 'flash-page' && tx.address === 32)
  assert.ok(cutTx)
  assert.equal(cutTx.written, 7)
  assert.equal(cutTx.powered, false)
  const screenRow0EventTx = report.transactions.find(tx => tx.kind === 'screen-row' && tx.frame === 9 && tx.row === 0)
  assert.equal(screenRow0EventTx.dataBytes, 8)
  assert.equal(screenRow0EventTx.chip, 2)
  assert.equal(report.busSummary.broken, 0)
})

test('persist-first 策略：存储优先，frame9 不刷行、先前 frame8 保留，事故结论一致', { timeout: 60000 }, async () => {
  const report = await runScenario({ dataDir, policy: 'persist-first' })
  assert.equal(report.allChecksPassed, true, JSON.stringify(report.checks.filter(c => !c.ok), null, 2))
  assert.equal(report.display.deferred, true)
  assert.equal(report.display.visible.frame, null)
  assert.equal(report.display.visible.rowCount, 0)
  // The t=32 screen SPI piece is classified as an external observation because
  // this policy never issued a local screen-row transaction.
  const spiScreenMatch = report.eventReconciliation.find(e => e.device === 'spi' && e.at === 32)
  assert.equal(spiScreenMatch.match, 'external')
  assert.equal(report.transactions.filter(tx => tx.kind === 'screen-row' && tx.frame === 9).length, 0)
  // Same power-cut rule and post-reboot outcome.
  assert.equal(report.incident.flashPage, 2)
  assert.equal(report.incident.actuallyWritten, 7)
  const rec12 = report.storage.records.find(r => r.header?.sampleId === 12)
  assert.equal(rec12.status, 'invalid')
  const rec13 = report.storage.records.find(r => r.header?.sampleId === 13)
  assert.equal(rec13.status, 'valid')
  // The take bundle falls back to the prior frame-8 area observation.
  assert.equal(report.take.visibleFrame.frame, 8)
  assert.equal(report.take.visibleFrame.basis, 'prior-area-observation')
})

test('坏掉的一条屏事务：失败行不计可见，重试后完成交付并继续', { timeout: 60000 }, async () => {
  const faults = [{
    name: 'test-broken-row0',
    match: tx => tx.kind === 'screen-row' && tx.frame === 9 && tx.row === 0,
    afterBytes: 3,
    once: true,
  }]
  const report = await runScenario({ dataDir, policy: 'interleave', faults })
  assert.equal(report.allChecksPassed, true, JSON.stringify(report.checks.filter(c => !c.ok), null, 2))
  const broken = report.transactions.filter(tx => tx.status === 'broken')
  assert.equal(broken.length, 1)
  assert.equal(broken[0].kind, 'screen-row')
  assert.equal(broken[0].transferredData, 3)
  // Retry produced a complete row 0 and row 1; both are actually visible.
  const okRow0 = report.transactions.find(tx => tx.kind === 'screen-row' && tx.frame === 9 && tx.row === 0 && tx.status === 'ok')
  assert.ok(okRow0)
  assert.equal(report.display.visible.frame, 9)
  assert.deepEqual(report.display.visible.deliveredRows.map(r => r.row), [0, 1])
  assert.equal(report.busSummary.broken, 1)
  assert.equal(report.busSummary.ok >= 15, true)
})

test('另一套数据目录（不同屏配置/页时序）下场景同样成立', { timeout: 60000 }, async () => {
  const alt = await createAltDataDir()
  const geo = await loadDataDir(alt.root)
  assert.equal(geo.screenRows, 2)
  assert.equal(geo.rowBytes, 8)
  assert.equal(geo.busyTicks, 2)
  assert.equal(geo.board.regs.range, 2)

  const report = await runScenario({ dataDir: alt.root, policy: 'interleave' })
  assert.equal(report.allChecksPassed, true, JSON.stringify(report.checks.filter(c => !c.ok), null, 2))
  assert.equal(report.eventReconciliation.every(e => e.match === true), true)
  // Sample 7 binds the alt range=2 and prior frame=1.
  const rec7 = report.storage.records.find(r => r.header?.sampleId === 7)
  assert.equal(rec7.status, 'invalid')
  assert.equal(rec7.header.range, 2)
  assert.equal(rec7.header.frame, 1)
  assert.equal(report.incident.flashPage, 2)
  assert.equal(report.incident.actuallyWritten, 5)
  // Frame 2 meets minRows=1 with one 8-byte row from the slot-1 source.
  assert.equal(report.display.visible.frame, 2)
  assert.deepEqual(report.display.visible.deliveredRows.map(r => r.row), [0])
  assert.equal(report.display.source.offset, 32)
  // Next acquisition fills the 2-row panel completely under full mode.
  const next = report.storage.records.find(r => r.header?.sampleId === 13)
  assert.equal(next.status, 'valid')
  assert.equal(report.next.display.complete, true)
  assert.deepEqual(report.next.display.deliveredRows, [0, 1])
})
