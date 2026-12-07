#!/usr/bin/env node
// 模拟主控入口：与 bench/board.mjs（模拟板卡）配对。
// 用法见 src/cli.mjs 的帮助或 README.md。
import { main } from '../src/cli.mjs'

main(process.argv.slice(2))
  .then(code => { process.exitCode = code ?? 0 })
  .catch(error => {
    process.stderr.write(`主控运行失败: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  })
