import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { crc16 } from '../src/crc.mjs'
import {
  loadDataDir,
  mergeTimeline,
} from '../src/config.mjs'
import {
  encodeHeader,
  decodeHeader,
  headerPageCount,
  extractSlotPages,
  maskOf,
  splitRows,
  nextWaveform,
  RECORD_MAGIC,
} from '../src/codec.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = resolve(repoRoot, 'data')

test('data 目录加载并给出一致的几何与芯片编号', async () => {
  const geo = await loadDataDir(dataDir)
  assert.equal(geo.board.ram, 128)
  assert.equal(geo.board.flash, 128)
  assert.equal(geo.pageSize, 16)
  assert.equal(geo.slotStride, 64)
  assert.equal(geo.slotCount * geo.slotStride, geo.board.ram)
  assert.equal(geo.frameBytes, 32)
  assert.equal(geo.chips.flash, 1)
  assert.equal(geo.chips.screen, 2)
  assert.equal(geo.busyTicks, 4)
  assert.equal(geo.windowBytes, 40)
  assert.equal(geo.missingPagesAllowed, 1)
  assert.equal(geo.minRows, 2)
  assert.equal(geo.targetFrame, 9)
  assert.equal(geo.initial.length, 256)
})

test('shift 时间线按 at 排序且事件/请求合并', async () => {
  const geo = await loadDataDir(dataDir)
  const items = mergeTimeline(geo.shift)
  const ats = items.map(i => i.at)
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b))
  assert.equal(items.length, 11)
  const requests = items.filter(i => i.kind === 'request').map(i => i.id)
  assert.deepEqual(requests, ['record', 'display', 'take'])
})

test('CRC16 为标准 CCITT-FALSE 向量', () => {
  assert.equal(crc16(Buffer.from('123456789')), 0x29b1)
  assert.equal(crc16(Buffer.alloc(0)), 0xffff)
})

test('记录头编码/解码往返，且损坏字节会被 CRC 识别', () => {
  const dataCrc = crc16(Buffer.alloc(32, 0x5a))
  const header = encodeHeader({ sampleId: 12, range: 1, frame: 8, dataPages: 2, missingMask: 0x0c, flags: 0x02, dataCrc })
  assert.equal(header.length, 16)
  assert.ok(RECORD_MAGIC.equals(header.subarray(0, 4)))
  const decoded = decodeHeader(header)
  assert.equal(decoded.sampleId, 12)
  assert.equal(decoded.range, 1)
  assert.equal(decoded.frame, 8)
  assert.equal(decoded.dataPages, 2)
  assert.equal(decoded.missingMask, 0x0c)
  assert.equal(decoded.dataCrc, dataCrc)

  const corrupted = Buffer.from(header)
  corrupted[6] ^= 0xff
  assert.equal(decodeHeader(corrupted), null)
  assert.equal(decodeHeader(Buffer.from([0, 0, 0, 0])), null)
})

test('不同页尺寸下头部占页数计算正确', () => {
  assert.equal(headerPageCount(16), 1)
  assert.equal(headerPageCount(32), 1)
  assert.equal(headerPageCount(8), 2)
})

test('从 RAM 镜像提取 DMA 槽页并应用注明缺页', async () => {
  const geo = await loadDataDir(dataDir)
  const slot0 = extractSlotPages(geo.ramImage, geo, 0, [0, 1])
  assert.equal(slot0.length, 4)
  assert.deepEqual(slot0.map(p => p.index), [0, 1, 2, 3])
  assert.equal(slot0[0].offset, 0)
  assert.equal(slot0[0].bytes[0], 0x08)
  assert.equal(slot0[0].bytes[8], 0x20)
  assert.deepEqual(slot0.map(p => p.arrived), [true, true, false, false])
  assert.equal(maskOf([2, 3]), 0x0c)

  const slot1 = extractSlotPages(geo.ramImage, geo, 1, null)
  assert.equal(slot1[0].offset, 64)
  assert.equal(slot1[0].bytes[0], 0x03)
  assert.equal(slot1[0].bytes[8], 0x20)
})

test('行切分严格按 rowBytes，下一波形为完整帧', () => {
  const rows = splitRows(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]), 8)
  assert.equal(rows.length, 2)
  assert.deepEqual([...rows[0]], [1, 2, 3, 4, 5, 6, 7, 8])
  const wave = nextWaveform(13)
  assert.equal(wave.length, 32)
  assert.equal(splitRows(wave, 8).length, 4)
})

test('原始镜像文件与仓库数据一致（防误改夹具）', async () => {
  const raw = await readFile(resolve(repoRoot, 'data', 'initial.bin'))
  const geo = await loadDataDir(dataDir)
  assert.ok(raw.equals(geo.initial))
})
