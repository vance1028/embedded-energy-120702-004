import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/**
 * Create a fresh "another sampling file + screen config" data directory in a
 * temp folder. Geometry differs from data/: a 2-row panel with 8-byte rows
 * (full frame = 16B = one page), bus window 24, busy timing 2 ticks, range
 * register boots to 2, flash 128B.
 *
 * Layout: ram=64 (2 slots x 2 pages x 16B), flash=128 (8 pages, sectors 32).
 * RAM@0  = slot0 page0: sample 7 waveform (also a complete 2-row frame).
 * RAM@16 = slot0 page1: zeros (second annotated arrived page, later cut).
 * RAM@32 = slot1 page0: second waveform (new frame source).
 */
export async function createAltDataDir({ prefix = 'spi-alt-' } = {}) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const board = {
    ram: 64,
    flash: 128,
    page: 16,
    regs: { cs: 0, busy: 0, address: 0, frame: 1, row: 0, range: 2 },
    clear: [],
    sector: 32,
    storageType: 'nor',
    retainRamBytes: 0,
  }
  const contract = {
    bus: { windowBytes: 24, frameBytes: 16, pageBytes: 16, busyTicks: 2 },
    screen: { rows: 2, rowBytes: 8, partial: true },
    buffer: { slots: 2, pageCount: 2 },
    record: { missingPagesAllowed: 0 },
    display: { minRows: 1, targetFrame: 2 },
  }
  // Same story shape as data/ but compressed to the smaller panel and with an
  // explicit power cut on flash page 2 after 5 bytes.
  const shift = {
    events: [
      { at: 1, device: 'screen', fields: { frame: 1, row: 1 } },
      { at: 2, device: 'dma', fields: { slot: 0, sample: 7, pages: [0, 1] } },
      { at: 5, device: 'spi', fields: { chip: 1, bytes: 16, busy: 1 } },
      { at: 7, device: 'flash', fields: { page: 1, busy: 0 } },
      { at: 9, device: 'screen', fields: { requested: 2, actual: 1 } },
      { at: 11, device: 'spi', fields: { chip: 2, bytes: 8, row: 0 } },
      { at: 14, device: 'power', fields: { state: 0 } },
      { at: 16, device: 'flash', fields: { page: 2, written: 5 } },
    ],
    requests: [
      { id: 'record', at: 3, sample: 7, minimumPages: 2 },
      { id: 'display', at: 8, frame: 2, minimumRows: 1 },
      { id: 'take', at: 12, sample: 7, includeVisibleFrame: true },
    ],
  }

  const ram = Buffer.alloc(64, 0)
  const wave7 = Buffer.from([10, 12, 14, 16, 18, 20, 22, 24, 30, 28, 26, 24, 22, 20, 18, 16])
  wave7.copy(ram, 0)
  const waveNext = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 16, 15, 14, 13, 12, 11, 10, 9])
  waveNext.copy(ram, 32)
  const flash = Buffer.alloc(128, 0xff)
  const initial = Buffer.concat([ram, flash])

  await writeFile(join(root, 'board.json'), JSON.stringify(board, null, 2))
  await writeFile(join(root, 'contract.json'), JSON.stringify(contract, null, 2))
  await writeFile(join(root, 'shift.json'), JSON.stringify(shift, null, 2))
  await writeFile(join(root, 'initial.bin'), initial)
  await mkdir(join(root, 'samples'), { recursive: true })
  await writeFile(join(root, 'samples', 'external.bin'), waveNext)
  return { root, board, contract, shift, wave7, waveNext }
}

/** Copy the shipped data/ set into a temp directory. */
export async function copyDefaultDataDir() {
  const root = await mkdtemp(join(tmpdir(), 'spi-default-'))
  const dataUrl = new URL('../data/', import.meta.url)
  for (const name of ['board.json', 'contract.json', 'shift.json', 'initial.bin']) {
    const bytes = await readFile(new URL(name, dataUrl))
    await writeFile(join(root, name), bytes)
  }
  return root
}

/** Absolute path to the repo's bench/master.mjs entry (for subprocess tests). */
export function masterEntryPath() {
  return fileURLToPath(new URL('../bench/master.mjs', import.meta.url))
}
