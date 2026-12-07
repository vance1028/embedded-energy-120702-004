import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { spawnBoard, BoardClient, BoardError } from '../src/protocol.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = resolve(repoRoot, 'data')

test('BoardClient 驱动独立板进程：寄存器、时钟、RAM/Flash、掉电重启', { timeout: 15000 }, async () => {
  const session = await spawnBoard({ dataDir, timeoutMs: 8000 })
  try {
    const client = session.client
    assert.equal(typeof session.port, 'number')
    const info = await client.inspect()
    assert.equal(info.ram, 128)
    assert.equal(info.flash, 128)

    assert.equal((await client.regRead('frame')).value, 8)
    assert.equal((await client.regWrite('range', 3)).value, 3)
    assert.equal((await client.regRead('range')).value, 3)
    assert.equal((await client.advance(7)).tick, 7)

    const ram = await client.read('ram', 0, 4)
    assert.deepEqual(ram.bytes, [8, 21, 13, 10])

    const sector = 32
    await client.erase(0)
    const written = await client.write('flash', 0, [0xde, 0xad, 0xbe, 0xef])
    assert.equal(written.written, 4)
    const back = await client.read('flash', 0, 4)
    assert.deepEqual(back.bytes, [0xde, 0xad, 0xbe, 0xef])

    // A second connection to the same surviving board sees the same state.
    const second = await BoardClient.connect(session.port)
    assert.equal((await second.regRead('range')).value, 3)
    await second.close()

    // cutAfter powers the board off after 2 bytes; reboot increments boot and
    // resets registers while real flash bytes survive.
    const cut = await client.write('flash', 16, [17, 9, 3, 2], { cutAfter: 2 })
    assert.equal(cut.written, 2)
    assert.equal(cut.powered, false)
    await assert.rejects(client.read('flash', 16, 4), (error) => error instanceof BoardError && error.message === 'board-off')
    const on = await client.powerOn()
    assert.equal(on.powered, true)
    assert.equal(client.boot, 2)
    const after = await client.read('flash', 16, 4)
    assert.deepEqual(after.bytes, [17, 9, 255, 255])
    assert.equal((await client.regRead('range')).value, 1)
  } finally {
    await session.stop()
  }
})

test('板进程退出后端口不可连，spawnBoard 可再次拉起', { timeout: 15000 }, async () => {
  const first = await spawnBoard({ dataDir })
  const port = first.port
  await first.stop()
  await assert.rejects(BoardClient.connect(port, '127.0.0.1', { connectTimeoutMs: 1000 }))
  const second = await spawnBoard({ dataDir })
  try {
    const info = await second.client.inspect()
    assert.equal(info.powered, true)
  } finally {
    await second.stop()
  }
})
