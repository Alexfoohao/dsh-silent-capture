/**
 * dsh-silent-capture —— 不抢前台也能拍到真实渲染画面。
 *
 * 三条路线，各自用最干净的那一种姿态：
 *
 *   网页 / 本地 HTTP 服务   无头 Chromium + CDP 截图   —— 一个窗口都不开
 *   Electron 应用           hidden 窗口 + capturePage —— 不显示、不进任务栏
 *   Qt / 原生窗口           挪到屏幕外 + 应用自带抓图 —— 唯一可行的一条
 *
 * 为什么 Qt 要特殊对待：Qt 的 grabToImage 要求窗口「真实可见」，hidden 和
 * QT_QPA_PLATFORM=offscreen 两条更干净的路都不出图；PrintWindow 在 D3D 渲染的
 * Qt 窗口上拿不到内容。所以只能照常可见启动、起窗瞬间 SetWindowPos 挪出屏幕。
 *
 * 每次调用都返回前台自检：抓图前 pid/进程名 → 抓图后 pid/进程名 + 归属链 +
 * 是否我方抢了前台。判据不是「前后是否同一个窗口」（别的程序自己会抢，会误报），
 * 而是「新前台进程是不是我们自己起的进程树里的」（沿 ParentProcessId 追 12 层）。
 * 真抢了会如实报出来并尝试还原；还原失败按失败返回，不假装没事。
 *
 * 本文件刻意不 import 任何 @deepseek-ai/* —— profile 插件装进 profile 后它的
 * peerDependencies 无法从插件自己目录解析（pnpm 会明确警告这一点），所以工具定义
 * 走宿主 ctx.tools.register 接受的纯对象形态，参数直接用原生 JSON Schema。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describePng } from './lib/png.js'
import { readForeground, judgeForeground, agentReady } from './lib/foreground.js'
import {
  snapshotWindows, diffWindows, startWatcher, judgeTimeline, writeSidecar, evidenceReady,
} from './lib/evidence.js'
import { captureWeb, findBrowser } from './lib/web.js'
import { captureElectron, findElectron, electronReady } from './lib/electron.js'
import { captureQt, qtReady } from './lib/qt.js'

export const name = 'silent-capture'

// 只要 tools 与 systemPrompt：怎么用、注意什么由 systemPrompt 说明。
export const inject = ['tools', 'systemPrompt']

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 默认落盘位置：让用户能找到，又不塞进插件目录。 */
function defaultOutDir() {
  return process.env.DSH_SILENT_CAPTURE_DIR || path.join(HERE, '.shots')
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 修正传给目标的抓图路径参数 —— 目录必须以分隔符结尾。
 *
 * 这是实测撞出来的真缺陷，不是洁癖：
 *
 *   某些 Qt 应用的 `--grab-prefix` 语义是「文件名前缀」，它直接做字符串拼接
 *   `prefix + "main.png"`。于是传 `...\.shots` 会得到
 *   `...\.shotsmain.png` —— 图被写到 `.shots` 的**上一级**，
 *   文件名还长成 `.shotsmain.png` 这种谁都不认识的样子。
 *   插件在 `.shots` 里找不到图，就报「目标没出图」，把责任推给了目标。
 *
 *   实测对照：同一个目标，只把参数改成 `...\.shots\` 就正常出图。
 *   差别只在那一个反斜杠。
 *
 * 所以凡是指向「目录」的抓图参数，都在传给目标之前补上分隔符。
 * 已经以分隔符结尾的不动；看起来像文件前缀（最后一段带扩展名）的也不动 ——
 * 那种是调用方有意指定文件名模板。
 *
 * @param {string} grabArgs 原始参数串
 * @returns {string} 修正后的参数串
 */
function normalizeGrabArgs(grabArgs) {
  if (!grabArgs) return grabArgs
  const dirKeys = ['--grab-prefix', '--screenshot-dir', '--out', '--output', '--save-dir']
  const tokens = grabArgs.match(/"[^"]*"|\S+/g) ?? []
  const out = tokens.slice()

  for (let i = 0; i < out.length; i++) {
    for (const key of dirKeys) {
      // 形式一：--key <value>
      if (out[i] === key && out[i + 1] !== undefined) {
        const quoted = /^".*"$/.test(tokens[i + 1])
        const v = ensureTrailingSep(unquote(tokens[i + 1]))
        out[i + 1] = quoted ? `"${v}"` : v
        break
      }
      // 形式二：--key=<value>
      if (out[i].startsWith(`${key}=`)) {
        const raw = out[i].slice(key.length + 1)
        const quoted = /^".*"$/.test(raw)
        const v = ensureTrailingSep(unquote(raw))
        out[i] = `${key}=${quoted ? `"${v}"` : v}`
        break
      }
    }
  }
  return out.join(' ')
}

function unquote(s) {
  return /^".*"$/.test(s) ? s.slice(1, -1) : s
}

function ensureTrailingSep(p) {
  if (!p) return p
  if (/[\\/]$/.test(p)) return p

  const last = p.split(/[\\/]/).pop() || ''

  // 带「名.扩展名」形状的，视为调用方有意给的文件模板，不补。
  // 注意点号前面必须有非点字符：`.shots` 这种隐藏目录不能被当成扩展名 ——
  // 我们自己的 .shots 就是这种，误判会让整条修复失效（测试踩过）。
  if (/[^\s.]\.[A-Za-z0-9]{1,5}$/.test(last)) return p

  // 以 - 或 _ 结尾的也是文件名片段（如 `shot-`、`shot_`）
  if (/[-_]$/.test(last)) return p

  // Windows 程序普遍认反斜杠；正斜杠多数也认，但不必赌
  return `${p}\\`
}

/**
 * 从目标的抓图参数里抠出「图写到哪个目录」。
 *
 * 为什么必须抠：Qt 路线依赖目标自己出图，而图往哪写由目标自己的参数决定
 * （典型写法是 `--grab-prefix <prefix>`，实际文件是 `<prefix>main.png`）。
 * 插件如果另设一个目录去扫，就会对着空目录报「没出图」—— 实测踩过。
 *
 * 与 normalizeGrabArgs 的分工：那个负责**修正传给目标的参数**，
 * 这个只负责**猜结果落在哪个目录**。因为传之前已经补成以分隔符结尾，
 * 这里遇到以分隔符结尾的值要直接当目录用，不能再取父目录（会多退一级）。
 *
 * 支持几种常见写法，取第一个能解析出目录的：
 *   --grab-prefix <path> / --grab-prefix=<path> / --screenshot-dir / --out / --output
 *
 * @param {string} grabArgs
 * @returns {string|null} 绝对目录；解析不出来就 null（交给调用方回退）
 */
function qtPrefixDir(grabArgs) {
  if (!grabArgs) return null
  const parts = grabArgs.match(/"[^"]*"|\S+/g)?.map((s) => s.replace(/^"|"$/g, '')) ?? []
  const keys = ['--grab-prefix', '--screenshot-dir', '--out', '--output', '--save-dir']

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    for (const key of keys) {
      let raw = null
      if (p === key && parts[i + 1]) raw = parts[i + 1]
      else if (p.startsWith(`${key}=`)) raw = p.slice(key.length + 1)
      if (!raw) continue

      const abs = path.resolve(raw)
      // 以分隔符结尾 → 本来就是目录
      if (/[\\/]$/.test(raw)) return abs
      // 否则可能是文件前缀（如 `C:\out\shot-`），取父目录
      return path.dirname(abs)
    }
  }
  return null
}

/**
 * 前台自检 —— 工具返回里必须有这一块，而且读不到时必须说读不到。
 */
function foregroundReport(before, after, verdict, ourPids) {
  const chain = after.chain?.length ? after.chain.join(' < ') : '(空)'

  let conclusion
  if (!verdict.attributable) {
    // 读不到就如实说读不到，绝不当成「没抢」
    conclusion = `无法自证：${before.error || after.error || '前台探针不可用'}`
  } else if (verdict.stole) {
    conclusion = verdict.restored
      ? `我方抢了一次前台，已还原给 ${verdict.restoredBy}（算擦边，如实报出）`
      : `我方抢了一次前台且还原失败（${verdict.restoredBy}）`
  } else if (verdict.changedByOthers) {
    conclusion = '前台换过，但换到的是别的程序自己切的，与本次抓图无关'
  } else {
    conclusion = '前台没动过，没打扰使用者'
  }

  return {
    before: `${before.name || '?'}(${before.pid})`,
    after: `${after.name || '?'}(${after.pid})`,
    chain,
    attributable: verdict.attributable,
    stole: verdict.stole,
    changedByOthers: verdict.changedByOthers,
    restored: verdict.restored,
    restoredBy: verdict.restoredBy,
    ourPids,
    conclusion,
  }
}

/** 把路线细节压成一段可读文本，避免 output schema 为三条路线各开一套字段。 */
function detailText(extra) {
  const lines = []
  const page = extra.page
  if (page) {
    if (page.title) lines.push(`页面标题 ${page.title}`)
    if (page.viewport) lines.push(`视口 ${page.viewport}`)
    if (page.url) lines.push(`地址 ${page.url}`)
  }
  if (extra.browser) lines.push(`浏览器 ${extra.browser}`)
  if (extra.electron) lines.push(`Electron v${extra.electron}`)
  if (extra.executable) lines.push(`目标 ${extra.executable}`)
  if (extra.window) {
    const w = extra.window
    if (w.visible !== undefined) {
      lines.push(`窗口 visible=${w.visible} focused=${w.focused} size=${w.size}`)
    }
    if (w.moved) {
      const list = Array.isArray(w.moved) ? w.moved : [w.moved]
      lines.push(`挪出屏幕 ${list.length} 个窗口：${list.map((m) => `${m.cls || '?'} ${m.from} -> ${m.to}`).join('; ')}`)
      lines.push(`位置还原 ${w.restoredMove}`)
    }
  }
  if (extra.registry?.key) {
    lines.push(
      `注册表 ${extra.registry.name} 原值 ${extra.registry.before}(${extra.registry.kind}) `
      + `已还原 ${extra.registry.restored}`,
    )
  }
  if (extra.samples !== undefined) lines.push(`前台采样 ${extra.samples} 次，目标 exit ${extra.targetExit}`)
  if (extra.actions?.length) {
    const shown = extra.actions.slice(0, 6).map((a) => {
      if (a.failed) return `✗ ${a.failed}: ${a.error}`
      const key = Object.keys(a)[0] || '?'
      const val = a[key]
      return `${key}=${typeof val === 'object' ? JSON.stringify(val) : val}`
    })
    lines.push(`动作 ${extra.actions.length} 步：${shown.join(' → ')}`)
  }
  if (extra.emulationApplied?.length) lines.push(`仿真 ${extra.emulationApplied.join(', ')}`)
  if (extra.scrollInfo?.scrolled) lines.push(`懒加载滚动：页面高 ${extra.scrollInfo.height}px`)
  if (extra.clipped) lines.push(`只拍元素 ${extra.clipped}`)
  if (extra.notes?.length) lines.push(`备注 ${extra.notes.join(' | ')}`)
  return lines.join('\n') || '(无额外细节)'
}

function summaryText(value) {
  const fg = value.foreground
  const win = value.windows
  const tl = value.timeline
  const lines = [
    `${value.route} 路线出图：${value.png.file}`,
    `${value.png.width}x${value.png.height}  ${value.png.bytes} B  sha256_16=${value.png.sha256_16}  ${value.png.elapsedMs}ms`,
    `前台自检：${fg.before} -> ${fg.after}`,
    `归属链：${fg.chain}`,
  ]
  if (win) {
    lines.push(`窗口集：${win.before} → ${win.after} 个可见窗口，屏幕内新增 ${win.addedOnScreen}、屏幕外新增 ${win.addedOffscreen}`)
    lines.push(`  ${win.verdict}`)
  }
  if (tl) {
    lines.push(`时间线：${tl.samples} 次采样 / ${tl.spanMs}ms，我方占据前台 ${tl.oursMs}ms`)
    lines.push(`  ${tl.verdict}`)
  }
  lines.push(`结论：${fg.conclusion}`)
  if (value.png.evidence) lines.push(`证据：${value.png.evidence}`)
  lines.push(value.detail)
  return lines.join('\n')
}

const SILENT_SCREENSHOT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    route: {
      type: 'string',
      enum: ['web', 'electron', 'qt'],
      description: 'Which kind of target to capture. Defaults to the configured defaultRoute (web).',
    },
    url: {
      type: 'string',
      description: 'web: http(s), file, data, or about URL to capture. Required for the web route.',
    },
    width: { type: 'integer', description: 'web: viewport width in CSS pixels. Default 1440.' },
    height: { type: 'integer', description: 'web: viewport height in CSS pixels. Default 900.' },
    deviceScaleFactor: {
      type: 'number',
      description: 'web: device pixel ratio; 2 for a high-DPI render. Default 1.',
    },
    fullPage: { type: 'boolean', description: 'web: capture the whole page instead of the viewport.' },
    waitMs: {
      type: 'integer',
      description: 'Settle time in ms after load. web default 800; electron is the window wait, default 20000.',
    },
    browserPath: {
      type: 'string',
      description: 'web: browser executable; omit to auto-detect Chrome or Edge.',
    },
    executablePath: {
      type: 'string',
      description: 'electron/qt: target executable (the app .exe, or electron.exe plus appArgs).',
    },
    appArgs: {
      type: 'array',
      items: { type: 'string' },
      description: 'electron: arguments for the target, usually the app entry path.',
    },
    grabArgs: {
      type: 'string',
      description: 'qt: arguments for the target; must include the app\'s own grab switches '
        + '(for example --grab-prefix <dir> --grab-no-focus). Qt cannot be captured generically.',
    },
    cwd: { type: 'string', description: 'electron/qt: working directory for the target.' },
    outDir: { type: 'string', description: 'qt: directory for the target\'s own output files.' },
    out: { type: 'string', description: 'Where to write the PNG. Omit for a timestamped file.' },
    envPath: {
      type: 'string',
      description: 'qt: ";"-separated extra PATH entries, typically the Qt DLL folders.',
    },
    registryKey: {
      type: 'string',
      description: 'qt: registry key the target may rewrite (a theme flag, for example); read '
        + 'before the run and written back after.',
    },
    registryValue: { type: 'string', description: 'qt: value name under registryKey. Default "dark".' },
    timeoutMs: { type: 'integer', description: 'qt: upper bound for the target run. Default 60000.' },
    tag: { type: 'string', description: 'qt: prefix for the target\'s output file names.' },
    actions: {
      type: 'array',
      description: 'web: a list of interactions to run before the screenshot, in order. Each item is '
        + 'one object, e.g. {"click":"#submit"}, {"type":{"selector":"#q","text":"hello"}}, '
        + '{"waitForSelector":".result"}, {"waitMs":500}, {"scrollTo":["bottom"]}, '
        + '{"press":"Enter"}, {"evaluate":"document.title"}. Everything runs inside the headless '
        + 'browser, so nothing touches the desktop.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          click: { type: 'string', description: 'CSS selector to click.' },
          type: {
            type: 'object',
            additionalProperties: false,
            required: ['selector', 'text'],
            properties: {
              selector: { type: 'string' },
              text: { type: 'string' },
              clear: { type: 'boolean', description: 'Clear the field first. Default false.' },
            },
          },
          press: { type: 'string', description: 'Key name, e.g. Enter, Tab, Escape.' },
          waitForSelector: { type: 'string', description: 'Wait until this selector exists and is visible.' },
          waitMs: { type: 'integer', description: 'Plain sleep in ms.' },
          scrollTo: {
            type: 'array',
            items: { type: 'string' },
            description: 'Scroll targets, applied in order: "bottom", "top", or a CSS selector.',
          },
          evaluate: { type: 'string', description: 'JS expression; its value is recorded in the result.' },
        },
      },
    },
    clipSelector: {
      type: 'string',
      description: 'web: capture only this element (CSS selector) instead of the viewport or whole page.',
    },
    waitForSelector: {
      type: 'string',
      description: 'web: before capturing, wait until this selector is visible. Beats guessing a waitMs.',
    },
    emulation: {
      type: 'object',
      additionalProperties: false,
      description: 'web: page-level emulation applied before navigation.',
      properties: {
        colorScheme: { type: 'string', enum: ['light', 'dark'], description: 'prefers-color-scheme.' },
        locale: { type: 'string', description: 'BCP-47 locale, e.g. zh-CN.' },
        timezone: { type: 'string', description: 'IANA time zone, e.g. Asia/Shanghai.' },
        mobile: { type: 'boolean', description: 'Emulate a mobile viewport (adds touch and a mobile UA).' },
        userAgent: { type: 'string', description: 'Override the UA string.' },
        headers: {
          type: 'object',
          additionalProperties: true,
          description: 'Extra HTTP headers sent with every request, e.g. {"X-Token":"abc"}. '
            + 'The host schema validator only accepts additionalProperties:true for free-form maps.',
        },
        cookies: {
          type: 'array',
          description: 'Cookies to set before navigating.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'value'],
            properties: {
              name: { type: 'string' },
              value: { type: 'string' },
              domain: { type: 'string' },
              path: { type: 'string' },
              secure: { type: 'boolean' },
              httpOnly: { type: 'boolean' },
            },
          },
        },
      },
    },
    scrollToBottom: {
      type: 'boolean',
      description: 'web: scroll through the whole page first so lazy content loads, then capture. '
        + 'Useful with fullPage on infinite-scroll pages.',
    },
    watchIntervalMs: {
      type: 'integer',
      description: 'Evidence timeline sampling interval in ms. Default 250; 0 disables the timeline.',
    },
  },
}

const SILENT_SCREENSHOT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'route', 'png', 'foreground', 'windows', 'timeline', 'actions', 'detail'],
  properties: {
    ok: { type: 'boolean' },
    route: { type: 'string' },
    png: {
      type: 'object',
      additionalProperties: false,
      required: ['file', 'width', 'height', 'bytes', 'sha256_16', 'elapsedMs', 'evidence'],
      properties: {
        file: { type: 'string' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        bytes: { type: 'integer' },
        sha256_16: { type: 'string' },
        elapsedMs: { type: 'integer' },
        evidence: { type: 'string', description: 'Path of the JSON evidence sidecar written next to the PNG.' },
      },
    },
    foreground: {
      type: 'object',
      additionalProperties: false,
      required: [
        'before', 'after', 'chain', 'attributable', 'stole',
        'changedByOthers', 'restored', 'restoredBy', 'conclusion',
      ],
      properties: {
        before: { type: 'string' },
        after: { type: 'string' },
        chain: { type: 'string' },
        attributable: { type: 'boolean' },
        stole: { type: 'boolean' },
        changedByOthers: { type: 'boolean' },
        restored: { type: 'boolean' },
        restoredBy: { type: 'string' },
        conclusion: { type: 'string' },
      },
    },
    windows: {
      type: 'object',
      additionalProperties: false,
      required: ['comparable', 'before', 'after', 'addedOnScreen', 'addedOffscreen', 'verdict'],
      properties: {
        comparable: { type: 'boolean' },
        before: { type: 'integer', description: 'Visible top-level windows before the capture.' },
        after: { type: 'integer', description: 'Visible top-level windows after the capture.' },
        addedOnScreen: { type: 'integer', description: 'New visible windows inside the screen.' },
        addedOffscreen: { type: 'integer', description: 'New windows that are off-screen, e.g. a Qt window moved aside.' },
        verdict: { type: 'string' },
      },
    },
    timeline: {
      type: 'object',
      additionalProperties: false,
      required: ['samples', 'spanMs', 'oursMs', 'verdict'],
      properties: {
        samples: { type: 'integer' },
        spanMs: { type: 'integer' },
        oursMs: { type: 'integer', description: 'Rough ms during which our own process held the foreground.' },
        verdict: { type: 'string' },
      },
    },
    actions: {
      type: 'array',
      description: 'What each interaction step actually did, in order. Empty when no actions were sent.',
      items: { type: 'object', additionalProperties: true },
    },
    detail: { type: 'string', description: 'Route-specific facts as readable text.' },
  },
}

export function apply(ctx, config = {}) {
  const defaultRoute = config.defaultRoute || 'web'
  const shotsDir = config.shotsDir || defaultOutDir()

  ctx.systemPrompt.section({
    name: 'tool:silent_screenshot',
    order: ctx.systemPrompt.getSectionOrder?.('TOOL_WEB_FETCH') ?? 100,
    text: 'silent_screenshot captures a real rendered image without taking the foreground: '
      + 'web pages in a headless browser, Electron apps in a hidden window, native/Qt windows by '
      + 'moving them off-screen. Every result carries a foreground self-check. Treat that '
      + 'self-check as evidence: when it reports the foreground could not be read, the capture '
      + 'could not prove it left the foreground alone.',
  })

  ctx.tools.register({
    name: 'silent_screenshot',
    description:
      'Capture a real rendered PNG without bringing anything to the foreground or touching the '
      + 'mouse and keyboard. Routes: web (headless browser, no window at all), electron (hidden '
      + 'window + native capturePage), qt (native window moved off-screen; the target must produce '
      + 'its own image). Returns the PNG path, size, byte count, SHA-256 prefix, and a foreground '
      + 'self-check. When this plugin took the foreground and could not restore it, the call fails '
      + 'instead of reporting success.',
    parameters: SILENT_SCREENSHOT_PARAMETERS,
    output: {
      schema: SILENT_SCREENSHOT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: summaryText(value) }],
      presentationMeta: (_args, value) => ({
        title: `静默截图 · ${value.route}`,
        detail: `${value.png.width}x${value.png.height} ${value.png.bytes} B`,
      }),
    },
    timeoutMs: 240000,
    isConcurrencySafe: () => true,
    presentCall(args) {
      const route = args.route || defaultRoute
      const what = route === 'web' ? args.url : args.executablePath
      return { title: `静默截图 · ${route}`, detail: what || '' }
    },
    presentResult(_args, value) {
      if (!value?.ok) return { title: '静默截图失败', detail: '' }
      return {
        title: `静默截图 · ${value.route}`,
        detail: `${value.png.width}x${value.png.height} ${value.png.bytes} B · ${value.foreground.conclusion}`,
      }
    },
    async execute(args) {
      const route = args.route || defaultRoute
      if (route === 'web' && !args.url) throw new Error('the web route needs url')

      const before = readForeground()
      const ourPids = [process.pid]

      // 证据层：抓图前拍一次全窗口快照 + 起一个全程时间线采样器。
      // 两者都在抓图之外只读，不会自己产生窗口或抢前台。
      const winBefore = snapshotWindows()
      const watcher = startWatcher({ intervalMs: args.watchIntervalMs ?? 250 })
      const watchStarted = Date.now()

      let shot
      try {
        if (route === 'web') {
          const t0 = Date.now()
          const res = await captureWeb({
            url: args.url,
            width: args.width ?? 1440,
            height: args.height ?? 900,
            waitMs: args.waitMs ?? 800,
            fullPage: Boolean(args.fullPage),
            deviceScaleFactor: args.deviceScaleFactor ?? 1,
            browserPath: args.browserPath,
            actions: args.actions,
            clipSelector: args.clipSelector,
            waitForSelector: args.waitForSelector,
            emulation: args.emulation,
            scrollToBottom: args.scrollToBottom,
          })
          shot = {
            buffer: res.buffer,
            ms: Date.now() - t0,
            extra: {
              page: { title: res.page.title, viewport: `${res.page.w}x${res.page.h}` },
              browser: res.browser,
              notes: res.logs?.length ? res.logs.slice(0, 5) : [],
              actions: res.actionsRun,
            },
          }
        } else if (route === 'electron') {
          const exe = args.executablePath || findElectron()
          if (!exe) {
            throw new Error(
              'no electron executable: pass executablePath (the app .exe or electron.exe), '
              + 'or set DSH_SILENT_CAPTURE_ELECTRON',
            )
          }
          const t0 = Date.now()
          const res = await captureElectron({
            executablePath: exe,
            appArgs: args.appArgs ?? [],
            cwd: args.cwd,
            waitMs: args.waitMs ?? 20000,
          })
          shot = {
            buffer: res.buffer,
            ms: Date.now() - t0,
            extra: {
              page: { title: res.title, url: res.url },
              window: res.windowState,
              electron: res.electron,
              executable: path.basename(exe),
            },
          }
        } else if (route === 'qt') {
          // 出图目录不能想当然：目标自己的抓图参数已经指定了图往哪写，
          // 插件再另设一个目录就会对着空目录找图。
          //
          // 更要紧的一步是先规范化参数：目标的 prefix 是字符串拼接用的，
          // 目录不带结尾分隔符就会把文件名拼到父目录去（实测踩过，
          // 图被写成 `.shotsmain.png` 落在 .shots 的上一级）。
          const grabArgs = normalizeGrabArgs(args.grabArgs)
          const prefixDir = qtPrefixDir(grabArgs)
          const outDir = args.outDir || prefixDir || path.join(shotsDir, `qt-${stamp()}`)
          const t0 = Date.now()
          const res = await captureQt({
            executablePath: args.executablePath,
            grabArgs,
            outDir,
            tag: args.tag || 'shot',
            workDir: args.cwd,
            envPath: args.envPath,
            registryKey: args.registryKey,
            registryValue: args.registryValue || 'dark',
            timeoutMs: args.timeoutMs ?? 60000,
          })
          if (!res.images || res.images.length === 0) {
            throw new Error(
              `qt route produced no image (target exit ${res.exitCode})${res.stderr ? `\n${res.stderr}` : ''}`,
            )
          }
          const latest = res.images.reduce((a, b) => ((b.mtimeMs || 0) >= (a.mtimeMs || 0) ? b : a))
          shot = {
            buffer: readFileSync(latest.file),
            ms: Date.now() - t0,
            extra: {
              window: { moved: res.moved, restoredMove: res.restoredMove },
              registry: res.registry,
              targetExit: res.exitCode,
              samples: res.samples,
              notes: res.notes ?? [],
            },
          }
        } else {
          throw new Error(`unknown route: ${route}`)
        }
      } finally {
        // 无论成功失败，时间线必须收尾，否则会留下常驻子进程
        watcher.stop()
      }

      const after = readForeground()
      const verdict = judgeForeground(before, after, ourPids)
      const fg = foregroundReport(before, after, verdict, ourPids)

      // 窗口集 diff：抓图后再拍一次，比对可见顶层窗口有没有多出用户看得见的东西
      const winAfter = snapshotWindows()
      const winDiff = diffWindows(winBefore, winAfter, {
        isOurs: (pid) => pid > 0 && ourPids.includes(pid),
      })
      const timeline = judgeTimeline(watcher.samples, ourPids)
      const watchMs = Date.now() - watchStarted

      const outPath = args.out
        ? path.resolve(args.out)
        : path.join(shotsDir, `${route}-${stamp()}.png`)
      mkdirSync(path.dirname(outPath), { recursive: true })
      writeFileSync(outPath, shot.buffer)

      const png = describePng(shot.buffer, outPath)

      // 综合判定：三种证据里任何一条指向「打扰」，都不算干净
      const disturbed = (verdict.stole && !verdict.restored)
        || winDiff.addedOnScreen.some((w) => w.ours)
        || timeline.oursSeen.length > 0
      const evidencePath = writeSidecar(outPath, {
        route,
        png: { ...png, elapsedMs: shot.ms },
        foreground: { before, after, verdict, ourPids },
        windows: {
          before: { count: winBefore.count, available: winBefore.available },
          after: { count: winAfter.count, available: winAfter.available },
          added: winDiff.added,
          removed: winDiff.removed,
          verdict: winDiff.verdict,
        },
        timeline: { intervalMs: args.watchIntervalMs ?? 250, watchMs, ...timeline },
        disturbed,
      })

      const value = {
        ok: true,
        route,
        png: { ...png, elapsedMs: shot.ms, evidence: evidencePath },
        foreground: {
          before: fg.before,
          after: fg.after,
          chain: fg.chain,
          attributable: fg.attributable,
          stole: fg.stole,
          changedByOthers: fg.changedByOthers,
          restored: fg.restored,
          restoredBy: fg.restoredBy,
          conclusion: fg.conclusion,
        },
        windows: {
          comparable: winDiff.comparable,
          before: winBefore.count,
          after: winAfter.count,
          addedOnScreen: winDiff.addedOnScreen.length,
          addedOffscreen: winDiff.addedOffscreen.length,
          verdict: winDiff.verdict,
        },
        timeline: {
          samples: timeline.samples,
          spanMs: timeline.spanMs,
          oursMs: timeline.oursMs,
          verdict: timeline.verdict,
        },
        // 交互结果放在结构化字段里：Bot 需要知道「点了几下、每步返回了什么」，
        // 而不只是看一段人话。没有走 web 路线时给空数组，字段永远存在。
        actions: Array.isArray(shot.extra?.actions) ? shot.extra.actions : [],
        detail: detailText(shot.extra),
      }

      // 真抢了又没还原 —— 不许报成功
      if (verdict.stole && !verdict.restored) {
        const err = new Error(
          `captured ${outPath} but the foreground was taken and not restored (${fg.restoredBy}); `
          + 'treat this run as having disturbed the user',
        )
        err.value = value
        throw err
      }
      return value
    },
  })

  // 先看这台机器上三条路线各能不能用，省得盲试。
  ctx.tools.register({
    name: 'silent_screenshot_capabilities',
    description:
      'Report which silent_screenshot routes are usable on this machine: whether a headless '
      + 'browser was found, the Electron hook and Qt runner are present, and whether the foreground '
      + 'probe can prove a capture did not disturb the user.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['platform', 'foregroundProbe', 'web', 'electron', 'qt', 'shotsDir'],
        properties: {
          platform: { type: 'string' },
          foregroundProbe: { type: 'boolean' },
          web: { type: 'boolean' },
          browser: { type: 'string' },
          electron: { type: 'boolean' },
          qt: { type: 'boolean' },
          shotsDir: { type: 'string' },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: [
          `平台 ${v.platform}`,
          `前台探针 ${v.foregroundProbe ? '可用' : '不可用（无法自证没打扰）'}`,
          `网页 ${v.web ? `可用，浏览器 ${v.browser}` : '不可用（找不到 Chromium 内核浏览器）'}`,
          `Electron ${v.electron ? '可用' : '不可用（缺 hook）'}`,
          `Qt ${v.qt ? '可用（需目标自带抓图参数）' : '不可用'}`,
          `落盘目录 ${v.shotsDir}`,
        ].join('\n'),
      }],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => true,
    execute() {
      const browser = findBrowser()
      return {
        platform: process.platform,
        foregroundProbe: agentReady(),
        web: Boolean(browser),
        browser: browser || '',
        electron: electronReady(),
        qt: qtReady(),
        shotsDir,
      }
    },
  })
}
