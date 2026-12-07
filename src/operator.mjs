import { createInterface } from 'node:readline'
import { MasterController } from './master.mjs'
import { loadDataDir } from './config.mjs'
import { spawnBoard } from './protocol.mjs'
import { nextWaveform } from './codec.mjs'

const HELP = `
可用命令（操作员控制台）:
  help                         显示本帮助
  inspect                      开机标记/RAM/Flash 容量/擦写次数
  power-on | power-off         上电 / 停电（停电后 RAM 仅保留 retainRamBytes 起始区）
  regs [name]                 读全部寄存器或指定寄存器实际值
  set <name> <value>          写寄存器（cs/busy/address/frame/row/range）
  inject <name> <value>       注入独立器件反馈
  advance <delta>             推进虚拟时钟
  read <ram|flash> <off> <n>  按字节读回
  read-page <pageIndex>       读一个 Flash 页并尝试解码记录头
  erase <sectorOffset>        擦除对齐扇区为 FF
  scan                         扫描 Flash 中的有效/无效记录块
  acquire <sampleId> [slot]   解析 RAM 中一个 DMA 槽的批次（默认按镜像到达页）
  record <sampleId> [slot]    把已解析批次写成记录（含读回校验）
  mode <partial|full>          切换屏显刷新方式
  screen <frame> [row,...]    从当前帧来源字节刷行（默认按 mode 选行）
  load <file> [offset]         把原始采样文件写入 RAM（模拟新采样批次）
  next [sampleId]              载入下一次波形并完成记录+整帧刷显
  fault <screen-row|flash-page|txn> [afterBytes]  注入一次坏掉的事务
  status                       总线/屏/记录状态摘要
  exit                         退出
`.trim()

/**
 * Scriptable operator console. `handle(line)` is used both by the stdio REPL
 * and by tests (including subprocess-driven end-to-end checks).
 */
export class OperatorSession {
  constructor(geo, client, options = {}) {
    this.geo = geo
    this.client = client
    this.master = new MasterController(geo, client, { faults: options.faults ?? [] })
    this.autoAcquired = new Map()
  }

  async handle(line) {
    const raw = String(line ?? '').trim()
    if (!raw) return { ok: true, text: '' }
    const [cmd, ...args] = raw.split(/\s+/)
    try {
      // `await` is essential: a bare `return this.#command()` would adopt the
      // promise without routing its rejection through this catch.
      return await this.dispatch(cmd.toLowerCase(), args)
    } catch (error) {
      return { ok: false, text: `ERROR: ${error.message}`, error: error.message }
    }
  }

  async dispatch(cmd, args) {
    switch (cmd) {
        case 'help':
        case '?':
          return { ok: true, text: HELP }
        case 'exit':
        case 'quit':
          return { ok: true, text: 'bye', exit: true }
        case 'inspect':
          return this.#inspect()
        case 'power-on':
        case 'on':
          return this.#power(true)
        case 'power-off':
        case 'off':
          return this.#power(false)
        case 'regs':
          return this.#regs(args[0])
        case 'set':
        case 'reg-write':
          return this.#setReg(args)
        case 'inject':
          return this.#inject(args)
        case 'advance':
          return this.#advance(args[0])
        case 'read':
          return this.#read(args)
        case 'read-page':
          return this.#readPage(args[0])
        case 'erase':
          return this.#erase(args[0])
        case 'scan':
          return this.#scan()
        case 'acquire':
          return this.#acquire(args)
        case 'record':
          return this.#record(args)
        case 'mode':
          return this.#mode(args[0])
        case 'screen':
          return this.#screen(args)
        case 'load':
          return this.#load(args)
        case 'next':
          return this.#next(args[0])
        case 'fault':
          return this.#fault(args)
        case 'status':
          return this.#status()
        default:
          return { ok: false, text: `未知命令: ${cmd}（输入 help 查看）` }
    }
  }

  async #inspect() {
    const info = await this.master.inspect()
    return { ok: true, data: info, text: `powered=${info.powered} ram=${info.ram} flash=${info.flash} wear=${JSON.stringify(info.wear)}` }
  }

  async #power(on) {
    const reply = on ? await this.master.powerOn() : await this.master.powerOff()
    return { ok: true, data: reply, text: `${on ? 'power-on' : 'power-off'} -> ${JSON.stringify(reply)} boot=${this.client.boot}` }
  }

  async #regs(name) {
    if (name) {
      const value = await this.master.reg(name)
      return { ok: true, data: { [name]: value }, text: `${name}=${value}` }
    }
    const values = {}
    for (const reg of this.geo.regNames) values[reg] = await this.master.reg(reg)
    return { ok: true, data: values, text: Object.entries(values).map(([k, v]) => `${k}=${v}`).join('  ') }
  }

  async #setReg(args) {
    const [name, valueText] = args
    if (!name || valueText == null) return { ok: false, text: '用法: set <name> <value>' }
    const value = Number(valueText)
    if (!Number.isSafeInteger(value)) return { ok: false, text: 'value 必须是整数' }
    const reply = await this.master.setReg(name, value)
    return { ok: true, data: reply, text: `reg-write ${name}=${reply.value}` }
  }

  async #inject(args) {
    const [name, valueText] = args
    if (!name || valueText == null) return { ok: false, text: '用法: inject <name> <value>' }
    const reply = await this.master.inject(name, Number(valueText))
    return { ok: true, data: reply, text: `inject ${name}=${reply.value}` }
  }

  async #advance(text) {
    const delta = Number(text ?? 0)
    if (!Number.isInteger(delta) || delta < 0) return { ok: false, text: 'delta 必须是非负整数' }
    const reply = await this.master.advance(delta)
    return { ok: true, data: reply, text: `advance ${delta} -> tick=${reply.tick}` }
  }

  async #read(args) {
    const [area, offText, countText] = args
    if (!['ram', 'flash'].includes(area) || offText == null || countText == null) {
      return { ok: false, text: '用法: read <ram|flash> <offset> <count>' }
    }
    const offset = Number(offText)
    const count = Number(countText)
    const buffer = area === 'ram' ? await this.master.readRam(offset, count) : await this.master.readFlash(offset, count)
    return { ok: true, data: { area, offset, count, bytes: [...buffer] }, text: `${area}@${offset} ${count}B: ${buffer.toString('hex')}` }
  }

  async #readPage(pageText) {
    const page = Number(pageText)
    if (!Number.isInteger(page) || page < 0 || page >= this.geo.flashPages) return { ok: false, text: `页号范围 0..${this.geo.flashPages - 1}` }
    const bytes = await this.master.store.readFlashPage(page)
    const { decodeHeader } = await import('./codec.mjs')
    const header = decodeHeader(bytes.subarray(0, 16))
    const text = [`flash page ${page} @${page * this.geo.pageSize}: ${bytes.toString('hex')}`,
      header ? `记录头: sample=${header.sampleId} range=${header.range} frame=${header.frame} dataPages=${header.dataPages} missingMask=0x${header.missingMask.toString(16)} dataCrc=0x${header.dataCrc.toString(16)}` : '（无有效记录头）']
    return { ok: true, data: { page, hex: bytes.toString('hex'), header }, text: text.join('\n') }
  }

  async #erase(offsetText) {
    const offset = Number(offsetText)
    if (!Number.isInteger(offset) || offset % this.geo.sectorSize !== 0) return { ok: false, text: `offset 必须对齐扇区 ${this.geo.sectorSize}` }
    const tx = await this.master.store.eraseSector(offset)
    return { ok: true, data: tx, text: `erase @${offset} -> ${tx.status}` }
  }

  async #scan() {
    const records = await this.master.scanRecords()
    const lines = records.map(r => r.status === 'bogus-header'
      ? `@${r.offset} bogus-header: ${r.reasons.join(';')}`
      : `@${r.offset} ${r.status.toUpperCase()} sample=${r.header.sampleId} range=${r.header.range} frame=${r.header.frame} pages=${r.header.dataPages}${r.reasons.length ? ` — ${r.reasons.join('; ')}` : ''}`)
    return { ok: true, data: records, text: lines.length ? lines.join('\n') : 'Flash 中没有记录块（全 FF）' }
  }

  async #acquire(args) {
    const sampleId = Number(args[0] ?? 1)
    const slot = Number(args[1] ?? 0)
    const acq = await this.master.acquire(sampleId, { slot })
    this.autoAcquired.set(sampleId, acq)
    const arrived = acq.pages.filter(p => p.arrived).map(p => p.index)
    return {
      ok: true,
      data: { sampleId, slot, arrivedPages: arrived, missingPages: acq.missingPages, binding: acq.binding },
      text: `样本 ${sampleId} slot=${slot}: 到达页 [${arrived}] 缺页 [${acq.missingPages}] 绑定 range=${acq.binding.range} frame=${acq.binding.frame}`,
    }
  }

  async #record(args) {
    const sampleId = Number(args[0] ?? 1)
    const slot = Number(args[1] ?? 0)
    let acq = this.master.acquisitions.get(sampleId) ?? this.autoAcquired.get(sampleId)
    if (!acq) acq = await this.master.acquire(sampleId, { slot })
    const result = await this.master.persistAcquisition(acq)
    if (result.status === 'cut') {
      return { ok: false, data: result, text: `记录 ${sampleId} 在第 ${result.cutPage.index} 数据页 (flash page ${result.cutPage.flashPage}) 被掉电截断: written=${result.cutPage.tx.written}` }
    }
    return {
      ok: true,
      data: result,
      text: `记录 ${sampleId} 已写入 @${result.base}: header(range=${result.range},frame=${result.frame}) + ${result.pages.length} 页，全部读回校验通过`,
    }
  }

  async #mode(text) {
    const mode = String(text ?? '').toLowerCase()
    if (!['partial', 'full'].includes(mode)) return { ok: false, text: '用法: mode <partial|full>' }
    const actual = this.master.setDisplayMode(mode)
    return { ok: true, data: { mode: actual }, text: `显示方式切换为 ${actual}` }
  }

  async #screen(args) {
    const frame = Number(args[0])
    if (!Number.isInteger(frame)) return { ok: false, text: '用法: screen <frame> [row,...]' }
    const rows = args.slice(1).map(Number)
    // Source: prefer the most recently acquired batch's first page(s) in RAM;
    // otherwise resolve the first non-empty slot page.
    const need = Math.max(this.geo.minRows, this.master.mode === 'full' ? this.geo.screenRows : this.geo.minRows) * this.geo.rowBytes
    let source
    const latest = [...this.master.acquisitions.values()].at(-1)
    if (latest) {
      const firstArrived = latest.pages.find(p => p.arrived)
      if (firstArrived) source = { bytes: firstArrived.bytes }
    }
    if (!source) source = await this.master.resolveFrameSource(need)
    const delivered = await this.master.deliverFrame(frame, source.bytes, { rows: rows.length ? rows : null })
    const vis = this.master.screen.currentVisible(this.geo.minRows)
    return {
      ok: true,
      data: { frame, deliveredRows: delivered.map(d => d.row), visible: vis },
      text: `帧 ${frame} 已刷行 [${delivered.map(d => d.row).join(',')}]；屏上可见行 [${vis.deliveredRows.map(r => r.row).join(',')}] (${vis.rowCount}/${this.geo.screenRows})`,
    }
  }

  async #load(args) {
    const [file, offText] = args
    if (!file) return { ok: false, text: '用法: load <采样文件路径> [offset]' }
    const { readFile } = await import('node:fs/promises')
    const bytes = await readFile(file)
    const offset = Number(offText ?? 0)
    const reply = await this.master.loadSample(bytes, offset)
    return { ok: true, data: { file, bytes: bytes.length, offset, reply }, text: `已载入采样文件 ${file} (${bytes.length}B) -> RAM@${offset}, written=${reply.written}` }
  }

  async #next(sampleText) {
    const sampleId = Number(sampleText ?? 900 + Math.floor(Math.random() * 90))
    const bytes = nextWaveform(sampleId).subarray(0, this.geo.frameBytes)
    this.master.setDisplayMode('full')
    const frame = this.geo.targetFrame + 100
    if (this.geo.regNames.includes('frame')) await this.master.setReg('frame', frame)
    await this.master.loadSample(bytes, 0)
    const pageCount = Math.max(1, Math.ceil(bytes.length / this.geo.pageSize))
    const arrivedPages = Array.from({ length: pageCount }, (_, i) => i)
    const acq = await this.master.acquire(sampleId, { slot: 0, arrivedPages })
    const record = await this.master.persistAcquisition(acq, { frame, mode: 'full' })
    const delivered = await this.master.deliverFrame(frame, bytes, {})
    const vis = this.master.screen.currentVisible(this.geo.minRows)
    return {
      ok: record.status === 'written',
      data: { sampleId, recordBase: record.base, frame, rows: delivered.map(d => d.row), visible: vis },
      text: `下一次波形 sample=${sampleId}: 记录@${record.base}(${record.status})，帧 ${frame} 刷行 [${delivered.map(d => d.row).join(',')}]，屏上 ${vis.rowCount}/${this.geo.screenRows} 行`,
    }
  }

  async #fault(args) {
    const target = args[0] ?? 'txn'
    const afterBytes = Number(args[1] ?? 0)
    const matchers = {
      'screen-row': tx => tx.kind === 'screen-row',
      'flash-page': tx => tx.kind === 'flash-page',
      'record-header': tx => tx.kind === 'record-header',
      txn: () => true,
    }
    const match = matchers[target]
    if (!match) return { ok: false, text: `fault 目标可选: ${Object.keys(matchers).join('|')}` }
    const armed = this.master.bus.addFault({ name: `operator-fault-${target}`, match, afterBytes, once: true })
    return { ok: true, data: armed, text: `已武装一次性故障 ${target}（传 ${afterBytes}B 后中断）` }
  }

  async #status() {
    const summary = this.master.bus.summary()
    const vis = this.master.screen.currentVisible(this.geo.minRows)
    return {
      ok: true,
      data: { bus: summary, screen: vis, mode: this.master.mode, acquisitions: [...this.master.acquisitions.keys()] },
      text: `bus=${JSON.stringify(summary)}\nmode=${this.master.mode}\nscreen=${JSON.stringify({ frame: vis.frame, rows: vis.deliveredRows.map(r => r.row), complete: vis.complete })}`,
    }
  }
}

/** Run a line-oriented REPL against an existing client (or spawn a board). */
export async function runRepl({ dataDir = 'data', port = 0, client = null, input = process.stdin, output = process.stdout } = {}) {
  const geo = await loadDataDir(dataDir)
  let session = null
  const activeClient = client ?? (session = await spawnBoard({ dataDir: geo.root, port })).client
  const operator = new OperatorSession(geo, activeClient)
  output.write(`SPI 示波记录主控控制台（数据目录 ${geo.root}，板端口 ${session?.port ?? 'external'}）。输入 help。\n`)
  const rl = createInterface({ input, output, terminal: false })

  // Serialize command handling so a fast piped script cannot tear the board
  // down (exit) while an earlier command is still in flight.
  let queue = Promise.resolve()
  let closing = false
  let sessionStopped = false
  const stopSession = async () => {
    if (session && !sessionStopped) {
      sessionStopped = true
      await session.stop().catch(() => {})
    }
  }
  const processed = []
  rl.on('line', line => {
    if (closing) return
    queue = queue.then(async () => {
      const result = await operator.handle(line)
      processed.push(result)
      if (result.text) output.write(result.text + '\n')
      if (result.exit) {
        closing = true
        rl.close()
        await stopSession()
      }
    }).catch(error => {
      output.write(`REPL 内部错误: ${error?.stack ?? error}\n`)
    })
  })

  await new Promise(resolve => rl.once('close', resolve))
  await queue.catch(() => {})
  await stopSession()
  return { operator, processed }
}
