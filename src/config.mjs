import { readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'

/**
 * Load one synthetic board data set.
 *
 * Directory layout (same structure as data/):
 *   board.json   - what bench/board.mjs consumes: RAM/Flash size, page size,
 *                  register image, clear list, sector size, storage type...
 *   contract.json- experiment constraints: bus window/timing, screen geometry,
 *                  DMA buffer slots/pages, record missing-page allowance,
 *                  display minima/target frame.
 *   shift.json   - independent field events + operator requests. Never replayed
 *                  by the board itself; the master controller parses them.
 *   initial.bin  - RAM image followed by the non-volatile image (each from 0).
 */
export async function loadDataDir(dir = 'data') {
  const root = resolve(dir)
  const board = JSON.parse(await readFile(join(root, 'board.json'), 'utf8'))
  const contract = JSON.parse(await readFile(join(root, 'contract.json'), 'utf8'))
  const shift = JSON.parse(await readFile(join(root, 'shift.json'), 'utf8'))
  const initial = await readFile(join(root, 'initial.bin'))

  if (!Number.isInteger(board.ram) || !Number.isInteger(board.flash)) {
    throw new Error(`board.json 缺少整数 ram/flash: ${root}`)
  }
  if (initial.length !== board.ram + board.flash) {
    throw new Error(`initial.bin 长度 ${initial.length} 与 ram+flash=${board.ram + board.flash} 不一致 (${root})`)
  }
  if (!Number.isInteger(board.page) || board.page <= 0) throw new Error('board.json page 必须为正整数')
  if (board.flash % board.page !== 0) throw new Error('flash 容量必须是页大小的整数倍')

  const ramImage = Buffer.from(initial.subarray(0, board.ram))
  const flashImage = Buffer.from(initial.subarray(board.ram))

  const pageSize = board.page
  const bus = contract.bus ?? {}
  const screen = contract.screen ?? { rows: 1, rowBytes: 1 }
  const buffer = contract.buffer ?? { slots: 1, pageCount: 1 }
  const record = contract.record ?? {}
  const display = contract.display ?? {}

  // The DMA buffer page stride is expressed in the contract; in every shipped
  // data set bus.pageBytes equals the board flash page. We treat board.page as
  // the authoritative byte granularity for on-wire/flash pages and only use
  // contract.bus.pageBytes as a cross-check.
  const contractPageBytes = bus.pageBytes ?? pageSize
  if (contractPageBytes !== pageSize) {
    throw new Error(`contract.bus.pageBytes=${contractPageBytes} 与 board.page=${pageSize} 不一致；联调数据目录需保持页尺寸一致`)
  }

  const slotStride = buffer.pageCount * pageSize
  if (buffer.slots * slotStride > board.ram) {
    throw new Error(`buffer.slots*pageCount*page 超出 RAM: ${buffer.slots}*${buffer.pageCount}*${pageSize} > ${board.ram}`)
  }

  const chips = inferChips(shift)

  return {
    root,
    board,
    contract,
    shift,
    initial,
    ramImage,
    flashImage,
    pageSize,
    flashPages: board.flash / pageSize,
    sectorSize: board.sector ?? pageSize * 2,
    retainRamBytes: board.retainRamBytes ?? 0,
    storageType: board.storageType ?? 'nor',
    regNames: Object.keys(board.regs ?? {}),
    windowBytes: bus.windowBytes ?? pageSize * 2,
    busyTicks: bus.busyTicks ?? 0,
    screenRows: screen.rows,
    rowBytes: screen.rowBytes,
    screenPartial: screen.partial !== false,
    frameBytes: screen.rows * screen.rowBytes,
    slotCount: buffer.slots,
    pageCountPerSlot: buffer.pageCount,
    slotStride,
    missingPagesAllowed: record.missingPagesAllowed ?? 0,
    minRows: display.minRows ?? 1,
    targetFrame: display.targetFrame ?? 1,
    chips,
  }
}

/**
 * Chip-select numbering is not hard-coded: the shift log's SPI observations
 * reveal which chip id talks to storage (busy field) and which to the panel
 * (row field). Fall back to the bench convention 1=flash, 2=screen.
 */
export function inferChips(shift) {
  const chips = { flash: 1, screen: 2 }
  for (const event of shift?.events ?? []) {
    if (event.device !== 'spi' || !event.fields) continue
    if (event.fields.busy !== undefined && Number.isInteger(event.fields.chip)) chips.flash = event.fields.chip
    if (event.fields.row !== undefined && Number.isInteger(event.fields.chip)) chips.screen = event.fields.chip
  }
  return chips
}

/** Merge events and requests into one time-ordered item list. `at` is the
 *  independent field time from shift.json (not board tick). */
export function mergeTimeline(shift) {
  const items = []
  ;(shift?.events ?? []).forEach((event, index) => {
    items.push({ kind: 'event', at: event.at, order: index, device: event.device, raw: event })
  })
  ;(shift?.requests ?? []).forEach((request, index) => {
    items.push({ kind: 'request', at: request.at, order: 1000 + index, id: request.id, raw: request })
  })
  return items.sort((a, b) => (a.at - b.at) || (a.order - b.order))
}

export function findEvent(shift, predicate) {
  return (shift?.events ?? []).find(predicate) ?? null
}

export function findRequest(shift, id) {
  return (shift?.requests ?? []).find(row => row.id === id) ?? null
}
