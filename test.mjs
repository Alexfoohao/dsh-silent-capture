#!/usr/bin/env node
/**
 * 发版流水线的自测入口。
 *
 * scripts/release.mjs 第 1 步只认插件根目录下的 /^test.*\.mjs$/，并且要求输出里
 * 同时出现 `PASS <n>` 与 `FAIL <n>`，判定式是：
 *     good = exit===0 && failSum===0 && 出现过 FAIL 字样
 * 所以这里做两件事：跑真测试、把结果按那个格式报出来。
 *
 * 默认只跑**完全不碰前台**四项：
 *   tests/load.test.mjs             模块可加载、工具可注册、schema 过宿主校验
 *   tests/e2e.test.mjs web          网页路线端到端（无头浏览器，一个窗口都不开）
 *   tests/evidence.test.mjs         窗口集 diff、时间线归因、sidecar
 *   tests/web-interactive.test.mjs  点击/输入/元素截图/仿真/懒加载（同样无头）
 *
 * 反向验证（tests/verify-negative.test.mjs）默认**不跑**：它按设计要故意抢一次
 * 前台来证明自检不是摆设。全队硬规矩是任何实测都不得打扰用户前台，所以它必须
 * 由人显式开启 —— 见下面 --with-negative。
 *
 *   node test.mjs                     默认两项
 *   node test.mjs --quick             只跑 load（不启浏览器）
 *   node test.mjs --with-negative     额外跑反向验证（会短暂抢前台后还原）
 *   node test.mjs --only load,web     指定子项
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const ROOT = import.meta.dirname

function parseArgs(argv) {
  const a = { quick: false, negative: false, only: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--quick') a.quick = true
    else if (argv[i] === '--with-negative') a.negative = true
    else if (argv[i] === '--only') a.only = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean)
  }
  return a
}
const args = parseArgs(process.argv.slice(2))

/** 子项表：name → 命令参数。顺序即执行顺序。 */
const SUITES = [
  {
    name: 'load',
    label: 'tests/load.test.mjs',
    argv: [path.join(ROOT, 'tests', 'load.test.mjs')],
    // 不启浏览器，但要走宿主校验器
  },
  {
    name: 'web',
    label: 'tests/e2e.test.mjs web',
    argv: [path.join(ROOT, 'tests', 'e2e.test.mjs'), 'web'],
    // 无头浏览器：不开窗、不抢前台
  },
  {
    name: 'foreground',
    label: 'tests/foreground.test.mjs',
    argv: [path.join(ROOT, 'tests', 'foreground.test.mjs')],
    // 纯函数断言：样本规整与判定，不起进程、不碰前台
  },
  {
    name: 'evidence',
    label: 'tests/evidence.test.mjs',
    argv: [path.join(ROOT, 'tests', 'evidence.test.mjs')],
    // 只读桌面窗口集与时间线，不产生窗口
  },
  {
    name: 'interactive',
    label: 'tests/web-interactive.test.mjs',
    argv: [path.join(ROOT, 'tests', 'web-interactive.test.mjs')],
    // 交互全在无头渲染进程内完成
  },
  {
    name: 'qtroute',
    label: 'tests/qt-route.test.mjs',
    argv: [path.join(ROOT, 'tests', 'qt-route.test.mjs')],
    // 只读文件与源码做断言，不起任何进程
  },
  {
    name: 'scan',
    label: 'tests/scan-paths.test.mjs',
    argv: [path.join(ROOT, 'tests', 'scan-paths.test.mjs')],
    // 纯字符串扫描：验证发布前敏感内容扫描器能抓到三种斜杠写法，不起进程、不碰前台
  },
  {
    name: 'adversarial',
    label: 'tests/scan-paths-adversarial.test.mjs',
    argv: [path.join(ROOT, 'tests', 'scan-paths-adversarial.test.mjs')],
    // 26 个对抗样本：两轮外部复核发现的每一种绕过，都是纯字符串测试
  },
  {
    name: 'pngsample',
    label: 'tests/png-sample.test.mjs',
    argv: [path.join(ROOT, 'tests', 'png-sample.test.mjs')],
    // 纯计算：自己造的 PNG 喂给解码器，验空帧判据。不读桌面、不起进程
  },
  {
    name: 'targets',
    label: 'tests/targets.test.mjs',
    argv: [path.join(ROOT, 'tests', 'targets.test.mjs')],
    // 纯函数断言：候选筛选与路线推断，用假窗口数据，不读真实桌面
  },
  {
    name: 'negative',
    label: 'tests/verify-negative.test.mjs',
    argv: [path.join(ROOT, 'tests', 'verify-negative.test.mjs')],
    // 故意抢一次前台再还原 —— 只在 --with-negative 时跑
    stealsForeground: true,
  },
]

function pick() {
  let list = SUITES
  if (args.quick) list = list.filter((s) => s.name === 'load')
  if (args.only) list = list.filter((s) => args.only.includes(s.name))
  if (!args.negative) list = list.filter((s) => !s.stealsForeground)
  return list
}

const suites = pick()
if (suites.length === 0) {
  console.log('FAIL 1')
  console.log('没有可跑的子项（检查 --only / --quick 的组合）')
  process.exit(1)
}

let pass = 0
let fail = 0
const skipped = SUITES.filter((s) => !suites.includes(s))

for (const s of suites) {
  const t0 = Date.now()
  process.stdout.write(`\n${'='.repeat(72)}\n[${s.label}]\n${'='.repeat(72)}\n`)
  const r = spawnSync(process.execPath, s.argv, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 600000,
    env: process.env,
  })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  process.stdout.write(out.endsWith('\n') ? out : `${out}\n`)

  const code = r.status ?? (r.error ? 1 : 0)
  const ms = Date.now() - t0
  const ok = code === 0
  if (ok) pass++
  else fail++
  console.log(`--- ${s.label}: ${ok ? 'PASS' : 'FAIL'} exit ${code} ${ms}ms`)
}

if (skipped.length) {
  console.log(`\n按设计未跑：${skipped.map((s) => s.label).join('、')}`)
  if (skipped.some((s) => s.stealsForeground)) {
    console.log('  反向验证会短暂抢前台（随后还原），需显式 --with-negative 才跑。')
  }
}

// 这两行是发版流水线的机器判据，格式不要改
console.log(`\nPASS ${pass}`)
console.log(`FAIL ${fail}`)

if (fail > 0) {
  console.log(`\n自测未全绿：${fail} 项失败`)
  process.exit(1)
}
console.log(`\n全部通过：${pass} 项`)
process.exit(0)
