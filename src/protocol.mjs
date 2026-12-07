import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { connect as netConnect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_BOARD_PATH = resolve(here, '..', 'bench', 'board.mjs')

export class BoardError extends Error {
  constructor(message, { op = null, id = null, reply = null, cause = null } = {}) {
    super(message)
    this.name = 'BoardError'
    this.op = op
    this.id = id
    this.reply = reply
    if (cause) this.cause = cause
  }
}

/**
 * Client for the newline-delimited JSON board protocol documented in 接口.md.
 * One pending request per id; calls are naturally serialized by the controller
 * but the pending map also tolerates out-of-order replies.
 */
export class BoardClient {
  constructor(socket, { timeoutMs = 10000, label = 'board' } = {}) {
    this.socket = socket
    this.timeoutMs = timeoutMs
    this.label = label
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    this.boot = null
    this.tick = 0

    this.lines = createInterface({ input: socket, crlfDelay: Infinity })
    this.lines.on('line', line => this.#onLine(line))
    socket.on('error', error => this.#rejectAll(new BoardError(`socket-error: ${error.message}`, { cause: error })))
    socket.on('close', () => {
      this.closed = true
      this.#rejectAll(new BoardError('board-connection-closed'))
    })
  }

  static async connect(port, host = '127.0.0.1', options = {}) {
    const socket = netConnect({ host, port })
    const timeoutMs = options.connectTimeoutMs ?? 5000
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new BoardError(`连接板卡超时 (${host}:${port})`))
      }, timeoutMs)
      socket.once('connect', () => {
        clearTimeout(timer)
        resolve()
      })
      socket.once('error', error => {
        clearTimeout(timer)
        reject(new BoardError(`连接板卡失败: ${error.message}`, { cause: error }))
      })
    })
    return new BoardClient(socket, options)
  }

  #onLine(line) {
    if (!line.trim()) return
    let reply
    try {
      reply = JSON.parse(line)
    } catch {
      return // ignore malformed frame; board never sends one
    }
    if (reply.boot !== undefined) this.boot = reply.boot
    if (reply.tick !== undefined) this.tick = reply.tick
    const pending = this.pending.get(reply.id)
    if (!pending) return
    this.pending.delete(reply.id)
    clearTimeout(pending.timer)
    if (reply.ok) pending.resolve(reply)
    else pending.reject(new BoardError(reply.error ?? 'board-error', { op: pending.op, id: reply.id, reply }))
  }

  #rejectAll(error) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
      this.pending.delete(id)
    }
  }

  request(op, fields = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new BoardError('board-client-closed', { op }))
    const id = ++this.nextId
    const payload = JSON.stringify({ id, op, ...fields }) + '\n'
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new BoardError(`timeout waiting for ${op}`, { op, id }))
        }
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolvePromise, reject, timer, op })
      this.socket.write(payload, error => {
        if (error) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new BoardError(`write-failed: ${error.message}`, { op, id, cause: error }))
        }
      })
    })
  }

  // ---- typed convenience operations (return the full reply) ----
  inspect() { return this.request('inspect') }
  regRead(name) { return this.request('reg-read', { name }) }
  regWrite(name, value) { return this.request('reg-write', { name, value: Math.trunc(value) }) }
  inject(name, value) { return this.request('inject', { name, value: Math.trunc(value) }) }
  advance(delta) { return this.request('advance', { delta: Math.max(0, Math.trunc(delta)) }) }
  read(area, offset, count) { return this.request('read', { area, offset, count }) }
  write(area, offset, bytes, extra = {}) {
    return this.request('write', { area, offset, bytes: Array.from(bytes), ...extra })
  }
  erase(offset) { return this.request('erase', { offset }) }
  powerOff() { return this.request('power-off') }
  powerOn() { return this.request('power-on') }

  async close() {
    if (this._closing) return
    this._closing = true
    this.closed = true
    this.#rejectAll(new BoardError('board-client-closed', { op: null }))
    try { this.lines?.close() } catch { /* noop */ }
    try {
      await new Promise(resolve => {
        if (this.socket.destroyed) return resolve()
        this.socket.end(resolve)
      })
    } catch { /* noop */ }
    this.socket.destroy()
  }
}

/**
 * Spawn a fresh bench/board.mjs process on an ephemeral port with the given
 * data directory, wait for its {"port":...} readiness line, and return a
 * ready BoardClient plus process handle.
 */
export async function spawnBoard({ dataDir = 'data', port = 0, boardPath = DEFAULT_BOARD_PATH, timeoutMs = 8000 } = {}) {
  const args = [boardPath, String(port), resolve(dataDir)]
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
  child.stderr.on('data', chunk => {
    if (process.env.MASTER_DEBUG) process.stderr.write(`[board] ${chunk}`)
  })
  const stdoutLines = createInterface({ input: child.stdout })
  const ready = once(stdoutLines, 'line', { signal: AbortSignal.timeout(timeoutMs) })
  let line
  try {
    ;[line] = await ready
  } catch (error) {
    child.kill('SIGKILL')
    throw new BoardError(`板卡进程未就绪: ${error.message}`, { cause: error })
  }
  let info
  try {
    info = JSON.parse(line)
  } catch {
    child.kill('SIGKILL')
    throw new BoardError(`板卡首行不是端口 JSON: ${line}`)
  }
  const client = await BoardClient.connect(info.port, '127.0.0.1', { timeoutMs })
  const session = {
    child,
    client,
    port: info.port,
    stdoutLines,
    async stop() {
      await client.close().catch(() => {})
      stdoutLines.close()
      if (child.exitCode === null) {
        const exited = once(child, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => {})
        child.kill()
        await exited
      }
    },
    async restart() {
      await this.stop()
      const next = await spawnBoard({ dataDir, port: 0, boardPath, timeoutMs })
      session.child = next.child
      session.client = next.client
      session.port = next.port
      session.stdoutLines = next.stdoutLines
      return session
    },
  }
  return session
}
