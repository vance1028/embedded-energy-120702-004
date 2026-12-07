# SPI 共享总线的仪表波形与屏显抢占

实验台手持示波记录器用一条 SPI 控制器同时连接 NOR 非易失存储（芯片 1）和小尺寸波形屏（芯片 2）。本仓库在 `bench/board.mjs` 合成板卡（TCP 回环 JSON 行协议，见《接口》）之上，用 Node.js 22.14.0 内置库实现**模拟主控**：总线调度、波形留存、屏显交付、来件核对、掉电恢复与操作员控制台。无外部依赖。

```text
npm run board -- 7560        # 单独启动模拟板（固定端口 7560，数据目录默认 data/）
npm test                     # 板卡契约 + 主控编解码/场景/操作员端到端测试（20 项）
npm run run                  # 主控跑 data/shift.json 完整联调场景（自行拉起端口 0 板卡）
npm run compare              # 两种调度策略各跑一遍并对比
npm run operator             # 交互式操作员控制台
```

接口契约见《接口.md》。`data/board.json` 记录存储布局与寄存器，`data/contract.json` 是采样/总线/屏/记录约束，`data/shift.json` 保留独立现场事件与申请（不会被板卡自动回放，由主控解析）。用另一套同目录结构的合成板数据时，把目录作为参数即可，例如 `node bench/master.mjs run --data examples/data-alt`。

## 快速开始

```bash
# 1) 一键完整场景（默认 interleave 策略），终端打印中文核对摘要，退出码反映不变量
node bench/master.mjs run --data data
node bench/master.mjs run --data data --json --report /tmp/report.json

# 2) 两种争用策略对比（各自起一块全新板卡）
node bench/master.mjs compare --data data --report /tmp/compare.json

# 3) 对接已经启动的板卡（npm run board -- 7560）
node bench/master.mjs run --data data --port 7560

# 4) 操作员控制台（管道或交互）
printf 'inspect\nacquire 12 0\nrecord 12\nmode full\nscreen 9\ntransaction... \nscan\nexit\n' | node bench/master.mjs operator --data data
node bench/master.mjs operator --data examples/data-alt   # 另一套屏配置（2 行 × 8B、忙等 2 tick）

# 5) 只检查板卡与 Flash 记录块
node bench/master.mjs verify --data data
```

`run` 可选 `--policy interleave|persist-first`、`--busy-ticks N`、`--window-bytes N`、`--no-next`、`--report <文件>`、`--json`。

## 操作员命令（operator 控制台）

| 命令 | 作用 |
| --- | --- |
| `inspect` | powered / RAM / Flash 容量 / 各页擦写次数 wear |
| `power-on` / `power-off` | 上电 / 停电（RAM 仅保留 `retainRamBytes` 起始区，Flash 保留实写字节，上电 boot+1 并复位寄存器） |
| `regs [name]` / `set <name> <v>` / `inject <name> <v>` | 读实际寄存器 / 写控制器寄存器 / 注入独立器件反馈 |
| `advance <n>` | 推进虚拟时钟 |
| `read <ram\|flash> <off> <n>`、`read-page <page>` | 字节级读回；读页并尝试解码记录头 |
| `erase <sectorOffset>` | 擦除对齐扇区为 FF |
| `acquire <sampleId> [slot]` | 解析 RAM 中 DMA 槽批次与绑定的 range/frame |
| `record <sampleId> [slot]` | 写记录块（头 + 数据页），逐页忙等并读回校验 |
| `mode partial\|full` | 切换屏局部/整帧刷新方式 |
| `screen <frame> [row,...]` | 从真实 RAM 来源按整行（rowBytes）刷行并读回屏锁存 |
| `load <采样文件> [offset]` | 把外部采样文件写入 RAM，模拟新采样批次 |
| `fault screen-row\|flash-page\|record-header\|txn [afterBytes]` | 武装一次性坏事务（在传 N 字节后中断），用于联调恢复 |
| `next [sampleId]` | 重启后载入下一次波形，完成记录 + 整帧刷显 |
| `scan` / `status` / `help` / `exit` | 扫描有效/无效记录块 / 总线与屏状态 / 帮助 / 退出 |

## 核心语义（与实验要求一一对应）

**三件事严格分离**，报告与总线台账分别记账：

1. **板端实际传完的字节**：`src/bus.mjs` 的 `SpiBus` 对每条 CS 事务记录 `dataBytes/wireBytes/chunks/status/transferredData`；坏事务保留截断前缀（如 3/8、7/16）。
2. **存储完成**：`src/records.mjs` 每页写完后等 `busyTicks` 忙信号（可由 shift 的 `flash {busy:0}` 事件反馈），再从 Flash **实际读回逐字节比较**；只有读回一致才记 `readbackVerified`。
3. **已出现在屏上的行**：`src/screen.mjs` 中一行必须是完整 `rowBytes` 的旧版整行地址传输且锁存读回一致才计数；绘制命令/请求帧号本身不算可见。

**字节级来件与有效记录块**：`src/codec.mjs` 定义 16 字节记录头 `SWR1` + 版本/标志/样本号/量程 range/显示帧 frame/数据页数/缺页掩码/头部 CRC16/载荷 CRC16。`scanRecords()` 重启后扫描整片 Flash，头 CRC 与载荷 CRC 都通过才判 `valid`；中途掉电截断的页留下擦除尾字节且载荷 CRC 不符，判 `invalid` 并给出原因。缺页由 DMA 事件的 `pages` 注明（如样本 12 到达 `[0,1]`、缺 `[2,3]`），缺页字节绝不提升为波形数据。每条记录绑定**取件当时**从 `range/frame` 寄存器读到的真实值（默认数据即 range=1、frame=8）。

**不可中断数据阶段与掉电规则**：已开始的页数据阶段按当前总线实际状态执行；`cutAfter` 由板卡语义只复制实际字节并停电（默认场景在 flash page 2 传 7/16 时停电，与 `shift.json` 的 `power@40`、`flash@47 {page:2,written:7}` 精确吻合）。恢复（`power-on`，boot=2）后扫描：样本 12 记录为 `invalid`，**不得**标为有效波形；随后操作员载入样本 13 的新批次，在 flash @64 写出 CRC 完整的 `valid` 记录并把 frame 10 四行全部刷上屏，完成“坏掉事务/重启后继续下一次获取”。

**两种争用策略**（`run --policy` 或 `compare`）：

- `persist-first`：先把已采内存逐页固化（头 + flash page 1 读回校验），屏更新排队；事故截断落在尾页时 frame 9 一行未刷，现场仍保持 t=4 观测到的 frame 8 先前区域。
- `interleave`（默认，对应题述第二种做法）：存储**真正完成一页并读回后**才穿插屏行——t=32 的 `spi {chip:2,bytes:8,row:0}` 对应 frame 9 第 0 行（来源是 RAM slot1 @64 的新波形，即“另一名操作者要看的新实时波形”），随后第 1 行满足 `minRows=2`；t=35 的 `take` 用同一次取件的 RAM/Flash 读回字节与屏真实行核对，并明确画面来源是 slot1 而非样本 12 的 slot0。尾页 page 2 尚未固化即遇 t=40 掉电。

**只认实际结果**：调度器从不按预计释放时刻承诺写页或屏更新；`report.checks` 中 22 项不变量全部基于读回/事务/屏锁存事实。默认场景 8/8 条 shift 事件全部与本地事务或观测吻合。

## 报告

`run --json` 输出（或 `--report` 落盘）的 JSON 包含：`board`（inspect、前后寄存器）、`timeline`、`acquisitions`（页/缺页/绑定/指纹）、`recordRequest`（最少页与缺页允许量的诚实判定）、`transactions`（完整总线台账）、`storage.records`（扫描结论）、`display`（请求帧、来源偏移、实际交付行、可见帧、先前区域、事件核对）、`take`（同次取件读回核对包）、`incident`、`recovery`、`next`、`eventReconciliation`、`checks`、`busSummary`。`allChecksPassed` 为进程退出码依据。

## 代码结构

```text
bench/board.mjs        合成板卡 TCP 服务（既有，未改契约）
bench/master.mjs      模拟主控 CLI 入口
src/cli.mjs           命令解析与 run/compare/operator/verify
src/config.mjs        数据目录加载、几何归一、shift 时间线/芯片号推断
src/protocol.mjs      BoardClient（JSON 行协议、id 配对、超时）、spawnBoard/重连
src/bus.mjs           共享 SPI 总线：串行化、窗口记账、坏事务故障注入
src/screen.mjs        屏模型：整行锁存、partial/full、可见帧与观测对账
src/codec.mjs         记录头/CRC16、DMA 槽页提取、行切分、合成波形
src/records.mjs       Flash 分配/擦除/写页/忙等/读回校验/重启扫描
src/master.mjs        MasterController 高层 API + ShiftRun 场景编排 + runScenario
src/operator.mjs      OperatorSession 命令分发与串行 REPL
src/fixtures.mjs      测试用另一套数据目录生成器
src/index.mjs         库面导出
examples/data-alt/    可直接运行的另一套合成数据（2 行屏、不同时序/量程）
test/*.test.mjs       20 项 node:test 测试（含既有板卡测试）
```

库用法示例：

```js
import { runScenario } from './src/index.mjs'
const report = await runScenario({ dataDir: 'data', policy: 'interleave' })
if (!report.allChecksPassed) process.exit(1)
```

## 联调扩展

- **改器件页尺寸/时序/屏配置**：复制 `data/` 为新目录，改 `board.json`（ram/flash/page/regs/sector）与 `contract.json`（windowBytes/busyTicks/screen/buffer），并让 `initial.bin` 长度等于 `ram+flash`；通过 `--data` 或 `runScenario({ dataDir })` 传入。`examples/data-alt` 与 `src/fixtures.mjs` 是两个范例。
- **改中断来件**：编辑 `shift.json` 的 events/requests（`at` 为独立现场时间），或在运行时用 `inject`/`fault` 命令、`runScenario({ faults })` 注入。
- **接真实/外部板进程**：`npm run board -- <port> <dataDir>` 后用 `run --port <port>`；连接中断不改变板上状态，客户端可重连同一端口继续。
- 测试使用端口 0 的独立板进程与临时数据目录，互不干扰；`npm test` 全绿。
