import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAltDataDir, masterEntryPath } from '../src/fixtures.mjs'
import { loadDataDir } from '../src/config.mjs'
import { spawnBoard } from '../src/protocol.mjs'
import { OperatorSession } from '../src/operator.mjs'

async function runCli(args, { input = null, timeoutMs = 90000 } = {}) {
  const child = spawn(process.execPath, [masterEntryPath(), ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  if (input != null) {
    child.stdin.write(input)
    child.stdin.end()
  }
  const [code] = await once(child, 'exit', { signal: AbortSignal.timeout(timeoutMs) })
  return { code, stdout, stderr }
}

test('操作员在另一套屏配置下：开启/读页/扫描/切换方式/坏事务重试/重启/下一次采集', { timeout: 60000 }, async () => {
  const alt = await createAltDataDir()
  const geo = await loadDataDir(alt.root)
  const session = await spawnBoard({ dataDir: alt.root })
  try {
    const op = new OperatorSession(geo, session.client)

    let r = await op.handle('inspect')
    assert.equal(r.ok, true)
    assert.equal(r.data.powered, true)
    assert.equal(r.data.flash, 128)

    r = await op.handle('regs range')
    assert.equal(r.ok, true)
    assert.match(r.text, /range=2/)

    r = await op.handle('acquire 7 0')
    assert.equal(r.ok, true)
    assert.match(r.text, /到达页 \[0,1\]/)
    assert.match(r.text, /range=2 frame=1/)

    r = await op.handle('record 7')
    assert.equal(r.ok, true, r.text)
    assert.match(r.text, /记录 7 已写入 @0/)

    r = await op.handle('read-page 0')
    assert.equal(r.ok, true)
    assert.match(r.text, /sample=7 range=2 frame=1 dataPages=2/)

    r = await op.handle('scan')
    assert.equal(r.ok, true)
    assert.match(r.text, /@0 VALID sample=7 range=2 frame=1/)

    // Switch display mode to full and deliver the complete 2-row frame from
    // the slot-0 waveform (16 bytes = 2 rows x 8).
    r = await op.handle('mode full')
    assert.equal(r.ok, true)
    assert.match(r.text, /切换为 full/)
    r = await op.handle('screen 2')
    assert.equal(r.ok, true, r.text)
    assert.deepEqual(r.data.visible.deliveredRows.map(row => row.row), [0, 1])
    assert.equal(r.data.visible.complete, true)
    assert.ok(op.master.screen.readRow(2, 0).equals(alt.wave7.subarray(0, 8)))
    assert.ok(op.master.screen.readRow(2, 1).equals(alt.wave7.subarray(8, 16)))

    // Arm a one-shot broken transaction on the next screen transfer: the first
    // row aborts after 3 bytes, is not latched, and the controller retries.
    r = await op.handle('fault screen-row 3')
    assert.equal(r.ok, true)
    r = await op.handle('screen 3')
    assert.equal(r.ok, true, r.text)
    assert.equal(r.data.visible.frame, 3)
    assert.deepEqual(r.data.visible.deliveredRows.map(row => row.row), [0, 1])
    const broken = op.master.bus.log.filter(tx => tx.status === 'broken')
    assert.equal(broken.length, 1)
    assert.equal(broken[0].transferredData, 3)
    const brokenRowLatch = op.master.screen.readRow(3, 0)
    assert.ok(brokenRowLatch, '重试成功后行 0 应已锁存')
    assert.ok(brokenRowLatch.equals(alt.wave7.subarray(0, 8)))

    // Simulated reboot via power ops: boot increments, registers return to the
    // alt data-set defaults, flash record survives.
    r = await op.handle('power-off')
    assert.equal(r.ok, true)
    r = await op.handle('power-on')
    assert.equal(r.ok, true)
    assert.equal(r.data.boot, 2)
    r = await op.handle('regs range')
    assert.match(r.text, /range=2/)
    r = await op.handle('scan')
    assert.match(r.text, /@0 VALID sample=7/)

    // Continue with the next waveform acquisition after reboot.
    r = await op.handle('next 8')
    assert.equal(r.ok, true, r.text)
    assert.equal(r.data.sampleId, 8)
    assert.equal(r.data.recordBase, 64)
    assert.equal(r.data.visible.complete, true)
    assert.deepEqual(r.data.visible.deliveredRows.map(row => row.row), [0, 1])

    r = await op.handle('scan')
    assert.match(r.text, /@0 VALID sample=7/)
    assert.match(r.text, /@64 VALID sample=8/)

    r = await op.handle('status')
    assert.equal(r.ok, true)
    assert.ok(r.data.bus.ok >= 6)
  } finally {
    await session.stop()
  }
})

test('CLI run 子进程在另一数据目录下输出 JSON 报告、写报告文件并以 0 退出', { timeout: 90000 }, async () => {
  const alt = await createAltDataDir()
  const reportPath = join(alt.root, 'report.json')
  const { code, stdout, stderr } = await runCli([
    'run', '--data', alt.root, '--json', '--report', reportPath,
  ])
  assert.equal(code, 0, `exit=${code}\nstderr=${stderr}\nstdout=${stdout.slice(-2000)}`)
  assert.ok(!stderr.includes('主控运行失败'), stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.allChecksPassed, true)
  assert.equal(report.eventReconciliation.every(e => e.match === true), true)
  const onDisk = JSON.parse(await readFile(reportPath, 'utf8'))
  assert.equal(onDisk.allChecksPassed, true)
  assert.ok(onDisk.storage.records.some(r => r.header?.sampleId === 13 && r.status === 'valid'))
})

test('CLI operator REPL 子进程接受管道命令并干净退出', { timeout: 45000 }, async () => {
  const alt = await createAltDataDir()
  const { code, stdout, stderr } = await runCli(
    ['operator', '--data', alt.root],
    { input: 'inspect\nregs\nscan\nexit\n', timeoutMs: 40000 },
  )
  assert.equal(code, 0, `exit=${code}\nstderr=${stderr}`)
  assert.match(stdout, /SPI 示波记录主控控制台/)
  assert.match(stdout, /powered=true ram=64 flash=128/)
  assert.match(stdout, /range=2/)
  assert.match(stdout, /bye/)
  assert.equal(stderr.trim(), '')
})

test('CLI 无参数打印帮助且未知子命令返回 2', { timeout: 15000 }, async () => {
  const help = await runCli(['--help'], { timeoutMs: 15000 })
  assert.equal(help.code, 0)
  assert.match(help.stdout, /模拟主控/)
  const bad = await runCli(['frobnicate'], { timeoutMs: 15000 })
  assert.equal(bad.code, 2)
})

test('CLI 接受裸数据目录参数（等价于 run --data <dir>）', { timeout: 90000 }, async () => {
  const alt = await createAltDataDir()
  const { code, stdout, stderr } = await runCli([alt.root], { timeoutMs: 90000 })
  assert.equal(code, 0, `exit=${code}\nstderr=${stderr}\nstdout=${stdout.slice(-1500)}`)
  assert.match(stdout, /全部不变量检查: 22\/22 通过/)
  assert.match(stdout, /记录块 @0: INVALID sample=7/)
  assert.match(stdout, /记录块 @64: VALID sample=13/)
})
