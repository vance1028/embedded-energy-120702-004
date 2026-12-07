import { writeFile, access } from 'node:fs/promises'
import { stat } from 'node:fs/promises'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDataDir } from './config.mjs'
import { BoardClient, spawnBoard } from './protocol.mjs'
import { runScenario, ShiftRun } from './master.mjs'
import { runRepl, OperatorSession } from './operator.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(here, '..')
export const DEFAULT_DATA = resolve(REPO_ROOT, 'data')

const USAGE = `
SPI 共享总线示波记录器 —— Node.js 模拟主控

用法:
  node bench/master.mjs run [数据目录] [选项]
      按 shift.json 跑完整联调场景（解析来件、总线调度、留存、屏显、掉电恢复、
      下一次采集），输出核对报告。
  node bench/master.mjs compare [数据目录]
      分别用 persist-first 与 interleave 策略各起一块板跑一遍并对比。
  node bench/master.mjs operator [数据目录] [--port 端口]
      进入操作员控制台（开启、读页、切换显示方式、注入故障、继续下一次波形）。
  node bench/master.mjs verify [数据目录] [--port 端口]
      连接板卡，inspect + 扫描 Flash 记录块并报告有效性。

选项:
  --data <目录>        合成板数据目录（默认仓库 data/；也可用位置参数）
  --port <端口>        连接已运行的 board（默认自行 spawn 端口 0 的板进程）
  --policy <策略>      interleave（默认）| persist-first
  --busy-ticks <n>     覆盖 contract.bus.busyTicks（存储忙等时序，联调用）
  --window-bytes <n>   覆盖 contract.bus.windowBytes（SPI 事务窗口）
  --report <文件>      将完整 JSON 报告写入文件
  --json               标准输出打印完整 JSON
  --no-next            不执行重启后的下一次采集
  --help               显示本帮助

也可通过 npm scripts: npm run run -- --policy interleave
`.trim()

export function parseArgs(argv) {
  const opts = { positional: [], flags: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--') { opts.positional.push(...argv.slice(i + 1)); break }
    if (token.startsWith('--')) {
      const inline = token.slice(2)
      const eq = inline.indexOf('=')
      if (eq >= 0) {
        opts.flags[inline.slice(0, eq)] = inline.slice(eq + 1)
      } else {
        const key = inline
        const next = argv[i + 1]
        if (next != null && !next.startsWith('--')) {
          opts.flags[key] = next
          i += 1
        } else {
          opts.flags[key] = true
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      opts.flags[token.slice(1)] = true
    } else {
      opts.positional.push(token)
    }
  }
  return opts
}

function dataDirFrom(opts) {
  return opts.positional[0] ?? (typeof opts.flags.data === 'string' ? opts.flags.data : DEFAULT_DATA)
}

function briefReport(report) {
  const checks = report.checks ?? []
  const failed = checks.filter(c => !c.ok)
  const events = report.eventReconciliation ?? []
  const eventOk = events.filter(e => e.match === true).length
  const lines = []
  lines.push(`=== SPI 主控联调报告 ===`)
  lines.push(`数据目录: ${report.dataDir}`)
  lines.push(`调度策略: ${report.policy}   全部不变量检查: ${checks.length - failed.length}/${checks.length} 通过`)
  if (report.board?.inspect) lines.push(`板卡: boot=${report.board.inspect.boot ?? report.board.boot ?? '?'} powered=${report.board.inspect.powered} wear=${JSON.stringify(report.board.inspect.wear)}`)
  lines.push(`来件核对: ${eventOk}/${events.length} 条事件与本地事务/观测吻合`)
  if (report.recordRequest) lines.push(`取件要求: sample=${report.recordRequest.sampleId} 最少页=${report.recordRequest.minimumPages} 到达=${report.recordRequest.arrivedPages}/${report.recordRequest.expectedPages} 缺页=${report.recordRequest.missingPages}(允许 ${report.recordRequest.missingPagesAllowed})`)
  if (report.storage?.records) {
    for (const rec of report.storage.records) {
      const h = rec.header
      lines.push(`记录块 @${rec.offset}: ${rec.status.toUpperCase()}${h ? ` sample=${h.sampleId} range=${h.range} frame=${h.frame} dataPages=${h.dataPages}` : ''}${rec.reasons?.length ? ` 原因: ${rec.reasons.join('; ')}` : ''}`)
    }
  }
  if (report.display) {
    const vis = report.display.visible ?? report.display.finalScreen
    if (report.display.requested) lines.push(`屏显请求: frame=${report.display.requested.frame} minRows=${report.display.requested.minimumRows}`)
    if (report.display.priorArea) lines.push(`先前可用区域: frame=${report.display.priorArea.frame} rows=[${report.display.priorArea.rows.join(',')}]`)
    if (vis) lines.push(`真实可见: frame=${vis.frame ?? '—'} rows=[${(vis.deliveredRows ?? []).map(r => r.row).join(',')}] ${vis.rowCount ?? 0} 行 complete=${vis.complete}`)
    if (report.display.deferred) lines.push(`屏更新: 已推迟（${report.display.deferReason}）`)
    if (report.display.source) lines.push(`画面来源: RAM ${report.display.source.area}@${report.display.source.offset} slot=${report.display.source.slot} page=${report.display.source.page}`)
  }
  if (report.incident) lines.push(`掉电事件: flash page ${report.incident.flashPage} 实写 ${report.incident.actuallyWritten}/${report.incident.requestedBytes}B powered=${report.incident.boardPowered}`)
  if (report.recovery) lines.push(`恢复: power-on boot=${report.recovery.bootAfter}，RAM 保留 ${report.recovery.retainRamBytes}B`)
  if (report.next) lines.push(`下一次采集: sample=${report.next.sampleId} frame=${report.next.frame} mode=${report.next.mode} 记录@${report.next.record?.base}(${report.next.record?.status}) 刷行=[${report.next.display?.deliveredRows?.join(',')}] complete=${report.next.display?.complete}`)
  if (report.busSummary) lines.push(`总线: ${JSON.stringify(report.busSummary)}`)
  if (failed.length) {
    lines.push('失败检查:')
    for (const f of failed) lines.push(`  ✗ ${f.name}${f.detail ? ` — ${JSON.stringify(f.detail).slice(0, 200)}` : ''}`)
  }
  return lines.join('\n')
}

async function writeReportFile(path, report) {
  await writeFile(resolve(path), JSON.stringify(report, null, 2) + '\n', 'utf8')
}

function applyTimingOverrides(geo, flags) {
  const overridden = { ...geo }
  if (flags['busy-ticks'] != null) {
    const value = Number(flags['busy-ticks'])
    if (!Number.isInteger(value) || value < 0) throw new Error('--busy-ticks 必须是非负整数')
    overridden.busyTicks = value
    overridden.contract = { ...geo.contract, bus: { ...geo.contract.bus, busyTicks: value } }
  }
  if (flags['window-bytes'] != null) {
    const value = Number(flags['window-bytes'])
    if (!Number.isInteger(value) || value <= 0) throw new Error('--window-bytes 必须是正整数')
    overridden.windowBytes = value
    overridden.contract = { ...geo.contract, bus: { ...geo.contract.bus, windowBytes: value } }
  }
  return overridden
}

async function runCommand(opts) {
  const dataDir = dataDirFrom(opts)
  const policy = opts.flags.policy === 'persist-first' ? 'persist-first' : 'interleave'
  const runNext = opts.flags['no-next'] !== true
  const reportPath = typeof opts.flags.report === 'string' ? opts.flags.report : null
  const asJson = opts.flags.json === true

  const geo = applyTimingOverrides(await loadDataDir(dataDir), opts.flags)

  let report
  if (typeof opts.flags.port === 'string') {
    const client = await BoardClient.connect(Number(opts.flags.port), '127.0.0.1')
    try {
      const runner = new ShiftRun(geo, client, { policy, runNext })
      report = await runner.run()
    } finally {
      await client.close().catch(() => {})
    }
  } else {
    report = await runScenario({ geo, policy, runNext })
  }

  if (reportPath) await writeReportFile(reportPath, report)
  if (asJson) process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  else process.stdout.write(briefReport(report) + '\n')
  if (reportPath && !asJson) process.stdout.write(`\n完整报告已写入: ${resolve(reportPath)}\n`)
  return report.allChecksPassed === true ? 0 : 1
}

async function compareCommand(opts) {
  const dataDir = dataDirFrom(opts)
  const reports = {}
  for (const policy of ['persist-first', 'interleave']) {
    process.stdout.write(`\n--- 策略 ${policy}：启动独立板卡运行 ---\n`)
    const report = await runScenario({ dataDir, policy })
    const phaseVisible = report.display?.visible ?? null
    reports[policy] = {
      ok: report.allChecksPassed,
      checks: `${report.checks.filter(c => c.ok).length}/${report.checks.length}`,
      eventMatches: `${report.eventReconciliation.filter(e => e.match === true).length}/${report.eventReconciliation.length}`,
      recordBlocks: (report.storage?.records ?? []).map(r => ({ offset: r.offset, status: r.status, sample: r.header?.sampleId })),
      display: {
        requested: report.display?.requested ?? null,
        // Policy outcome for the contention phase only; the post-reboot next
        // acquisition is reported separately under `next`.
        visibleFrame: phaseVisible?.frame ?? null,
        visibleRows: (phaseVisible?.deliveredRows ?? phaseVisible?.rows ?? []).map(r => (typeof r === 'number' ? r : r.row)),
        minimumRowsMet: phaseVisible?.minimumRowsMet ?? false,
        deferred: report.display?.deferred === true,
        priorAreaFrame: report.display?.priorArea?.frame ?? null,
      },
      incident: report.incident ? { flashPage: report.incident.flashPage, written: report.incident.actuallyWritten } : null,
      next: report.next ? { sample: report.next.sampleId, record: report.next.record?.status, frameComplete: report.next.display?.complete } : null,
    }
    process.stdout.write(briefReport(report) + '\n')
  }
  const comparison = { dataDir: resolve(dataDir), generatedAt: new Date().toISOString(), reports }
  if (typeof opts.flags.report === 'string') await writeReportFile(opts.flags.report, comparison)
  process.stdout.write('\n=== 策略对比 ===\n' + JSON.stringify(comparison, null, 2) + '\n')
  return 0
}

async function operatorCommand(opts) {
  const dataDir = dataDirFrom(opts)
  const port = typeof opts.flags.port === 'string' ? Number(opts.flags.port) : 0
  await runRepl({ dataDir, port })
  return 0
}

async function verifyCommand(opts) {
  const dataDir = dataDirFrom(opts)
  const geo = await loadDataDir(dataDir)
  let session = null
  let client
  if (typeof opts.flags.port === 'string') client = await BoardClient.connect(Number(opts.flags.port))
  else {
    session = await spawnBoard({ dataDir: geo.root })
    client = session.client
  }
  try {
    const operator = new OperatorSession(geo, client)
    const inspect = await operator.handle('inspect')
    process.stdout.write(inspect.text + '\n')
    const regs = await operator.handle('regs')
    process.stdout.write(regs.text + '\n')
    const scan = await operator.handle('scan')
    process.stdout.write(scan.text + '\n')
    return scan.ok ? 0 : 1
  } finally {
    if (session) await session.stop().catch(() => {})
    else await client.close().catch(() => {})
  }
}

async function isDataDirectory(path) {
  if (!path) return false
  try {
    const info = await stat(resolve(path))
    if (!info.isDirectory()) return false
    await access(join(resolve(path), 'board.json'))
    return true
  } catch {
    return false
  }
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  const first = opts.positional[0]
  if (opts.flags.help || opts.flags.h || first === 'help' || first === '--help') {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  const known = new Set(['run', 'compare', 'operator', 'repl', 'console', 'verify'])
  let command = 'run'
  if (first != null && known.has(first)) {
    command = opts.positional.shift()
  } else if (first != null) {
    // Accept `node bench/master.mjs <dataDir>` as a shorthand for `run --data <dir>`,
    // mirroring the board's data-directory startup parameter.
    if (await isDataDirectory(first)) command = 'run'
    else {
      process.stderr.write(`未知子命令或数据目录: ${first}\n\n${USAGE}\n`)
      return 2
    }
  }
  switch (command) {
    case 'run':
      return runCommand(opts)
    case 'compare':
      return compareCommand(opts)
    case 'operator':
    case 'repl':
    case 'console':
      return operatorCommand(opts)
    case 'verify':
      return verifyCommand(opts)
    default:
      process.stderr.write(`未知子命令: ${command}\n\n${USAGE}\n`)
      return 2
  }
}

// Allow direct execution: node bench/master.mjs ...
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code ?? 0 }).catch(error => {
    process.stderr.write(`主控运行失败: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
}
