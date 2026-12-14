/**
 * dsh-silent-capture —— 不抢前台也能拍到真实渲染画面。
 *
 * 三条路线，各自用最干净的那一种姿态：
 *
 *   网页 / 本地 HTTP 服务   无头 Chromium + CDP 截图   —— 一个窗口都不开
 *   Electron 应用           hidden 窗口 + capturePage —— 不显示、不进任务栏
 *   Qt / 原生窗口           就地置透明 + 应用自带抓图 —— 唯一可行的一条
 *
 * 为什么 Qt 要特殊对待：Qt 的 grabToImage 要求窗口「真实可见」，hidden 和
 * QT_QPA_PLATFORM=offscreen 两条更干净的路都不出图；PrintWindow 在 D3D 渲染的
 * Qt 窗口上拿不到内容。所以窗口只能真建出来，然后一出现就设成
 * 全透明 + 鼠标穿透 + 不接受激活（WS_EX_LAYERED/TRANSPARENT/NOACTIVATE）。
 *
 * 早先的做法是挪到 x=-20000 屏幕外。用户 2026-12-10 定下硬规：任何工具唤起的
 * 窗口只许出现在屏幕 1，不允许负数 x —— 挪出屏幕不再合规，改成留在原地但看不见。
 * NOACTIVATE 是真正止住抢前台的那一位：只做透明时实测 4/8 抢前台，加上它后 0/18。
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
import { samplePng, judgeEmpty } from './lib/png-sample.js'
import { readForeground, judgeForeground, agentReady, foregroundReport, ancestorChain } from './lib/foreground.js'
import {
  snapshotWindows, diffWindows, startWatcher, judgeTimeline, writeSidecar, evidenceReady,
  redactForegroundSample, readScreens,
} from './lib/evidence.js'
import { captureWeb, findBrowser } from './lib/web.js'
import { captureElectron, findElectron, electronReady, runningInstances } from './lib/electron.js'
import { captureQt, qtReady } from './lib/qt.js'
import { launchHidden, launchReady, runningByName } from './lib/launch.js'
import {
  lookAt,
  desktopReady,
  startSession,
  runOnDesktop,
  stopSession,
  listSessions,
} from './lib/desktop.js'
import { pickTargets } from './lib/targets.js'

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
 * 组装逻辑住在 lib/foreground.js（foregroundReport），这样它能被单独测试钉住。
 */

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
    if (w.bounds) {
      lines.push(`窗口位置 ${w.bounds.width}x${w.bounds.height}@${w.bounds.x},${w.bounds.y}`)
    }
    if (w.visibleBeforeShot !== undefined) {
      lines.push(`抓图前窗口 visible=${w.visibleBeforeShot}`)
    }
    if (w.moved) {
      const list = Array.isArray(w.moved) ? w.moved : [w.moved]
      const layered = w.hideMode === 'layered'
      // 措辞跟着做法走：layered 是「留在原地变透明」，根本不是挪。
      // 写「挪出屏幕」会让读者以为窗口被移走了，与实际相反。
      lines.push(layered
        ? `就地对 ${list.length} 个窗口置透明（未移动、未出屏幕）：${list.map((m) => `${m.cls || '?'} ${m.from}`).join('; ')}`
        : `挪出屏幕 ${list.length} 个窗口：${list.map((m) => `${m.cls || '?'} ${m.from} -> ${m.to}`).join('; ')}`)
      if (w.restoredMove) {
        lines.push(layered ? '外观已还原（扩展样式与 alpha 回到原值）' : '位置已还原')
      } else {
        // 假阴性风险：目标抓完图就自杀时窗口已关闭，本来就没有外观要还原。
        // 不能报成「还原失败」，也不能含糊成 true。
        lines.push('外观还原：目标窗口在还原前已关闭，无外观需要还原')
      }
    }
  }
  // Electron 姿态账本：拦了几次应用想显示窗口的请求、实际按下去几次、挪走几次。
  // 「我说我没弹窗」必须能被核对，所以这几个数无条件透出。
  if (extra.hide) {
    const h = extra.hide
    lines.push(
      `窗口姿态 ${h.mode}：应用请求显示 ${h.blocked} 次，按下 ${h.hid} 次，挪走 ${h.moved} 次`
      + (h.unblocked ? `，未拦截 ${h.unblocked} 次` : ''),
    )
    if (Array.isArray(h.windows) && h.windows.length) {
      lines.push(`  分窗 ${h.windows.map((x) => `#${x.id} blocked=${x.blocked} hid=${x.hid} moved=${x.moved}${x.why ? ` (${x.why})` : ''}`).join('; ')}`)
    }
  }
  if (extra.capturePath) lines.push(`抓图路径 ${extra.capturePath}`)
  if (Array.isArray(extra.captureAttempts) && extra.captureAttempts.length) {
    lines.push(`抓图尝试 ${extra.captureAttempts.map((a) => (a.ok ? `✓ ${a.name} ${a.bytes}B` : `✗ ${a.name} ${a.error}`)).join(' | ')}`)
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
  if (value.blank && value.blank.empty) {
    lines.push(`⚠ 这张图是空的：${value.blank.reasons.join('；')}（抓了 ${value.blank.attempts} 次）`)
  } else if (value.blank && value.blank.recovered) {
    lines.push(`第 1 次抓到空图，重试后拿到有内容的画面（共 ${value.blank.attempts} 次）`)
  }
  if (value.png.evidence) lines.push(`证据：${value.png.evidence}`)
  if (value.text && value.text.read) {
    if (value.text.chars > 0) {
      lines.push(`窗口文字（${value.text.source}）${value.text.chars} 字：`)
      lines.push(value.text.content)
    } else {
      lines.push(`窗口文字：没读到${value.text.error ? `（${value.text.error}）` : ''}`)
    }
  }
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
    hideMode: {
      type: 'string',
      enum: ['opacity', 'offscreen', 'hide', 'none'],
      description: 'electron: how the plugin keeps the target window out of sight. '
        + 'opacity (default) sets window opacity to 0 — the only posture measured to produce '
        + 'a real capturePage image without putting a visible window on screen. offscreen moves '
        + 'the window past the desktop edge, but Chromium then treats it as not visible and '
        + 'capturePage returns an empty buffer. hide gives no display surface at all and also '
        + 'returns an empty buffer on current Electron. none leaves the window fully visible and '
        + 'exists only for reverse verification — it will disturb the user.',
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
    readText: {
      type: 'boolean',
      description: 'Also return the window text: the page body for web, the renderer DOM text for '
        + 'electron, the accessibility tree for qt/native. Off by default — the text can contain the '
        + 'user\'s own data (form values, messages, document contents, file paths), and a capture only '
        + 'asked for a picture. Turn it on when you need to know what the window says, not just how it looks.',
    },
    textLimit: {
      type: 'integer',
      description: 'readText: cap on how many characters to return. Default 4000.',
    },
    retryOnBlank: {
      type: 'boolean',
      description: 'Retry once with a longer wait when the first capture comes back blank (all white, '
        + 'or a single flat colour). On by default: a blank frame is the most common way a capture '
        + 'silently fails without erroring. Pass false to get exactly one attempt.',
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
    text: {
      type: 'object',
      additionalProperties: false,
      required: ['read', 'chars', 'content'],
      properties: {
        read: { type: 'boolean', description: 'Whether text reading was requested and attempted.' },
        chars: { type: 'integer' },
        content: { type: 'string', description: 'The window text, or empty when not read or unavailable.' },
        source: { type: 'string', description: 'Where the text came from: page DOM, renderer DOM, or accessibility tree.' },
        error: { type: 'string', description: 'Why the text could not be read, when it could not.' },
      },
    },
    blank: {
      type: 'object',
      additionalProperties: false,
      required: ['empty', 'attempts', 'reasons'],
      properties: {
        empty: { type: 'boolean', description: 'True when the final image still looks blank after any retry.' },
        attempts: { type: 'integer', description: 'How many captures were taken (2 means one retry ran).' },
        reasons: {
          type: 'array',
          items: { type: 'string' },
          description: 'Which signals flagged the frame as blank, e.g. "1 distinct colours".',
        },
        distinctColors: { type: 'integer' },
        dominantPercent: { type: 'number', description: 'Share of the frame taken by its single most common colour.' },
        whitePercent: { type: 'number', description: 'Share of the frame that is white.' },
        recovered: { type: 'boolean', description: 'True when the retry produced a non-blank frame.' },
      },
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
      + 'could not prove it left the foreground alone.\n'
      + 'silent_screenshot_targets lists what is on screen and which route each window needs — use it '
      + 'when you cannot name the target precisely. silent_screenshot_capabilities says which routes work '
      + 'here.\n'
      + 'silent_launch starts a program on a private desktop where the user cannot see it, and '
      + 'silent_desktop_look captures what that program drew — right after launching it, this is how you '
      + 'see the result. silent_screenshot_targets cannot do that: it enumerates the user\'s desktop and '
      + 'the target is not there.\n'
      + 'That desktop belongs to one call and cannot be addressed again. When the job takes several '
      + 'steps — start a server, run something against it, capture the result, collect it all as a '
      + 'unit — use silent_desktop_start to get a named desktop, silent_desktop_run to add each program '
      + 'to it, silent_desktop_look to see any of them, and silent_desktop_stop to collect the whole '
      + 'tree. silent_desktop_list shows what is still up. Read stillRunning from run: false means the '
      + 'program died at once and the session is broken, so start a new one rather than retrying. '
      + 'Always stop a session when done — it otherwise holds a desktop and a holder process.\n'
      + 'Two limits worth knowing before you reach for the electron route: an app that is already running '
      + 'cannot be captured (a single-instance app answers a second launch by restoring its own window to '
      + 'the front, and the capture still comes back empty), so capture its pages over the web route or '
      + 'close it first; and the qt route only works for a target that can write its own image from its '
      + 'own switches.\n'
      + 'readText is off by default and worth leaving off unless you need the words: the window text can '
      + 'carry the user\'s own data (file names, paths, messages, form values), and a capture only asked '
      + 'for a picture. Pass readText: true when the question is what a window says rather than how it '
      + 'looks. Where the text comes from depends on the route: page DOM for web, renderer DOM for electron, '
      + 'the accessibility tree for qt and native. Qt/QML apps draw their text instead of exposing it, so '
      + 'expect control names from them rather than body text.\n'
      + 'Every result also says whether the image came back blank (all white, or one flat colour) — that is '
      + 'the one failure mode that returns a valid PNG of the wrong content. A blank frame is retried once '
      + 'automatically with a longer wait; blank.empty on the result means it was still blank after that, so '
      + 'do not reason about a blank image as if it were the window. Pass retryOnBlank: false only when you '
      + 'want a single attempt.',
  })

  // 启动这条路线是插件第一版漏掉的那一半。抓图那一刻再干净，也管不到
  // 「Agent 把软件反复起起来、窗口是它自己弹的」。所以这条单独讲清楚。
  ctx.systemPrompt.section({
    name: 'tool:silent_launch',
    order: (ctx.systemPrompt.getSectionOrder?.('TOOL_WEB_FETCH') ?? 100) + 1,
    text: 'silent_launch starts a program where the user cannot see it. Its windows go on a private '
      + 'Windows desktop: never drawn, never in the taskbar or Alt-Tab, and structurally unable to take '
      + 'the foreground, because the foreground belongs to a different desktop.\n'
      + 'Use it for every GUI program you start while the user is at this machine — building or '
      + 'smoke-testing an app, opening a preview, running a target you are about to screenshot. Starting '
      + 'such a program any other way puts a real window in front of the user; that is the one thing '
      + 'this whole plugin exists to prevent, and launching is where most of it happens.\n'
      + 'The process tree is placed in a kill-on-close job, so nothing is left orphaned: without '
      + 'keepAlive the target stops when the call returns, and with keepAlive a detached holder '
      + 'keeps it alive until it exits on its own, then releases the job and the private desktop. '
      + 'Set keepAlive when you will use the program beyond this one call — a dev server you then '
      + 'screenshot, an app you then interact with — and read stillRunning on the result, because a '
      + 'short-lived target can finish by itself first. A keepAlive target gets no console, so '
      + 'anything it reports has to be read from a file it writes.\n'
      + 'Every result reports what the user actually experienced: windowsBefore/windowsAfter, how many '
      + 'new windows of ours appeared on their screen, the foreground process before and after, and a '
      + 'verdict sentence. Read that rather than assuming: addedOnScreen > 0 means a window leaked into '
      + 'view, and stoleForeground means our process tree took the foreground.\n'
      + 'visible: true is for reverse verification only — it deliberately launches on the user\'s own '
      + 'desktop to prove the self-check catches a real window. Never use it otherwise.',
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
      // 我方进程集合。必须包含**抓图时拉起的子进程**（Electron 主进程 pid 之类），
      // 否则前台自检永远归因不到我方 —— 明明弹了窗，结论却写「没打扰」。
      // 子进程 pid 只有抓图后才拿得到，所以这里是可变集合，抓完立刻补登。
      const ourPids = [process.pid]
      // 记录每一项是怎么进来的，报错时能说清归因依据，不必猜。
      const ourPidWhy = new Map([[process.pid, '本进程']])

      // 证据层：抓图前拍一次全窗口快照 + 起一个全程时间线采样器。
      // 两者都在抓图之外只读，不会自己产生窗口或抢前台。
      //
      // 屏幕几何也要现读：判「窗口有没有跑到屏幕 2」必须知道每块屏在哪，
      // 写死 x <= -10000 会漏掉整块副屏（本机副屏在 -2560~0）。
      const screens = readScreens()
      const winBefore = snapshotWindows()
      const watcher = startWatcher({ intervalMs: args.watchIntervalMs ?? 250 })
      const watchStarted = Date.now()

      let shot
      // 空帧探测结果要在 try 之外可见：它属于「这次抓图的结果」，不是临时变量。
      let blankInfo = null
      // 本次抓图真正创建的子进程（Electron 主进程 / Qt 目标），由各路线分支写入。
      // 前台归属追溯以它为锚点：锚点之上是宿主 DSH 与用户自己的程序，
      // 拿宿主当锚点会把用户开的终端也算成我方，产生假警报。
      const spawnPids = []
      try {
        // 空帧重试：抓图最容易骗人的失败不是报错，是「成功返回一张白图」。
        // 页面还没渲染完、窗口刚建出来还没画、Electron 某姿态给了空显示面，
        // 都会得到尺寸正常、内容全白或近乎纯色的图。字节数不为 0，看大小判不出来。
        //
        // 只重试一次，且重试前把等待拉长（让它自己长完），姿态也换成更稳的：
        //   web      → 多等 waitMs，再来一次
        //   electron → 姿态退回默认 opacity(0)（offscreen/hide 的坑实测过）
        //   qt       → 无姿态可换，只能拉长等目标出图的时间
        // 重试仍空就如实报空，不假装成功。
        const wantRetry = args.retryOnBlank !== false
        const maxTries = wantRetry ? 2 : 1

        for (let attempt = 1; attempt <= maxTries; attempt++) {
          const isRetry = attempt > 1
          const slowFactor = isRetry ? 2 : 1

          if (route === 'web') {
            const t0 = Date.now()
            const res = await captureWeb({
              url: args.url,
              width: args.width ?? 1440,
              height: args.height ?? 900,
              waitMs: (args.waitMs ?? 800) * slowFactor,
              fullPage: Boolean(args.fullPage),
              deviceScaleFactor: args.deviceScaleFactor ?? 1,
              browserPath: args.browserPath,
              actions: args.actions,
              clipSelector: args.clipSelector,
              waitForSelector: args.waitForSelector,
              emulation: args.emulation,
              scrollToBottom: args.scrollToBottom,
              textLimit: args.readText ? (Number(args.textLimit) || 4000) : 0,
            })
            shot = {
              buffer: res.buffer,
              ms: Date.now() - t0,
              extra: {
                page: { title: res.page.title, viewport: `${res.page.w}x${res.page.h}`, text: res.page.text },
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
            // ★ 先拦住「目标已在运行」这种情况 ★
            // 实测（.runs/fixture-singleton）：单例锁下再启动会立刻退出，而已运行实例
            // 收到 second-instance 后会把窗口 restore+show+focus —— 用户正在用的窗口
            // 被顶到前台，抓图还拿不到图。这是最坏结果，必须在 spawn 之前就拒绝。
            // 用 electron.exe 当壳时无法按镜像名区分（同一个壳跑不同应用），跳过检查，
            // 由调用方自己保证 appArgs 指向的是新实例。
            const running = runningInstances(exe)
            if (running.length > 0) {
              // 只报事实，不把 9 个子进程 pid 全倒给模型看 —— 那些是 GPU/renderer，
              // 对判断没帮助，只会把错误信息淹掉。
              throw new Error(
                `${path.basename(exe)} is already running (${running.length} process${running.length > 1 ? 'es' : ''}). `
                + 'Capturing it would start a second instance, and a single-instance app answers that '
                + 'by restoring and focusing its existing window — the user\'s window would jump to the front '
                + 'and the capture would still come back empty. Use the web route for its pages, or close it first.',
              )
            }
            const t0 = Date.now()
            const res = await captureElectron({
              executablePath: exe,
              appArgs: args.appArgs ?? [],
              cwd: args.cwd,
              waitMs: (args.waitMs ?? 20000) * slowFactor,
              // 重试时不再用 offscreen/hide：实测这两者在「显示面没建立」时
              // 会静默给出空 buffer，而 opacity(0) 是唯一稳定出图的姿态。
              hideMode: isRetry ? 'opacity' : args.hideMode,
              wantText: Boolean(args.readText),
              textLimit: Number(args.textLimit) || 4000,
            })
            // 主进程 pid 登记进我方集合 —— 少了这一步，它抢了前台也归不到我头上
            if (res.childPid && !ourPids.includes(res.childPid)) {
              ourPids.push(res.childPid)
              ourPidWhy.set(res.childPid, `${route} 主进程`)
            }
            if (res.childPid) spawnPids.push(res.childPid)
            shot = {
              buffer: res.buffer,
              ms: Date.now() - t0,
              extra: {
                page: { title: res.title, url: res.url, text: res.text, textError: res.textError },
                window: res.windowState,
                hide: res.hide,
                capturePath: res.capturePath,
                captureAttempts: res.captureAttempts,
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
              timeoutMs: (args.timeoutMs ?? 60000) * slowFactor,
              wantText: Boolean(args.readText),
              textLimit: Number(args.textLimit) || 4000,
            })
            if (!res.images || res.images.length === 0) {
              throw new Error(
                `qt route produced no image (target exit ${res.exitCode})${res.stderr ? `\n${res.stderr}` : ''}`,
              )
            }
            const latest = res.images.reduce((a, b) => ((b.mtimeMs || 0) >= (a.mtimeMs || 0) ? b : a))
            // Qt 目标也是我方进程树的一根：目标进程 pid 必须登记，否则前台自检
            // 拿不到本次的锚点，只能退回「以本进程为锚点」，把宿主里别的会话
            // 派生的进程全算成我方 —— 实测报过「我方 electron(33676) 占了前台
            // 1838ms」，那个 electron 其实是另一个项目的常驻进程。
            for (const p of [Number(res.targetPid) || 0, ...(res.ourPids || [])]) {
              if (!p) continue
              if (!ourPids.includes(p)) {
                ourPids.push(p)
                ourPidWhy.set(p, 'qt 目标进程')
              }
              if (!spawnPids.includes(p)) spawnPids.push(p)
            }
            shot = {
              buffer: readFileSync(latest.file),
              ms: Date.now() - t0,
              extra: {
                window: {
                  moved: res.moved,
                  restoredMove: res.restoredMove,
                  hideMode: res.hideMode,
                  addedOnScreen: res.addedOnScreen,
                  screen: res.screen,
                },
                registry: res.registry,
                targetExit: res.exitCode,
                samples: res.samples,
                windowText: res.windowText,
                notes: res.notes ?? [],
              },
            }
          } else {
            throw new Error(`unknown route: ${route}`)
          }

          // 每抓一次都判一次空。判空本身不解码整张图，只按步长采样，
          // 耗时在毫秒级，不会把一次抓图拖长到用户能感觉到的程度。
          const stats = samplePng(shot.buffer)
          const verdictEmpty = judgeEmpty(stats)
          blankInfo = { attempt, empty: verdictEmpty.empty, reasons: verdictEmpty.reasons, stats }
          shot.extra = { ...(shot.extra || {}), blank: blankInfo }
          if (!verdictEmpty.empty) break
          // 还有下一轮就继续；最后一轮仍空，就带着这个结论往下走（不吞掉）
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

      // 补全我方进程集合：光有主进程 pid 不够。
      //
      // Electron 真正拿到前台的往往是 renderer / GPU 子进程，不是主进程本身；
      // Qt 的目标程序也不是我们的子进程，只能靠窗口归属反查。
      // 做法：把抓图期间出现过的窗口 pid 全过一遍，谁的祖先链里有我方 pid，
      // 就把它也计为我方 —— 这样「子孙抢前台」才追得出来。
      // 追溯用 agent 的 chain（走 ParentProcessId），比只比进程名可靠。
      //
      // 但追溯必须有个能停下来的地方。本进程（process.pid）在宿主里就是 DSH
      // 主进程，它的子孙包含用户自己开的终端、编辑器、别的工具。若拿它当锚点
      // 无限制上溯，用户开个终端就会被判成「我方抢了前台」——假警报比漏报更坏，
      // 会让人不再信这个自检。所以：
      //   1. 锚点优先用「本次抓图真正创建的子进程」（electron 主进程 / Qt 目标），
      //      它们才是这一轮我方的根；拿不到才退回本进程。
      //   2. 吸收祖先时只收到锚点为止，锚点之上的宿主祖先一律不收。
      //
      // 兜底锚点必须区别对待：process.pid 是宿主里的 node 子进程，宿主派生的
      // 每一个进程（别的会话、别的 Bot、别的插件）都会在它下面。拿它当锚点
      // 再沿链吸收，等于把所有同宿主的东西都算成我方。实测就出过这个假警报：
      // qt 抓图报「我方 electron(33676) 占了前台 1838ms」，那个 electron 是
      // 另一个项目的常驻进程，跟这次抓图毫无关系。
      //
      // 所以：靠兜底锚点时只吸收它的**直接子进程**（chain 上紧邻的那一层），
      // 不往上再爬。真有自己起的进程时锚点是它们，兜底根本不启用。
      const anchorPids = spawnPids.filter((p) => p > 0 && ourPids.includes(p))
      const usingFallbackAnchor = anchorPids.length === 0
      // 没有任何自己创建的进程（web 路线不建窗口）时，才用本进程兜底
      if (usingFallbackAnchor) anchorPids.push(process.pid)

      const seenPids = new Set()
      for (const w of [...winBefore.windows, ...winAfter.windows]) {
        const p = Number(w.pid)
        if (p > 0) seenPids.add(p)
      }
      for (const s of watcher.samples) {
        const p = Number(s.fgPid)
        if (p > 0) seenPids.add(p)
        if (s.chain && Array.isArray(s.chain)) for (const c of s.chain) if (Number(c) > 0) seenPids.add(Number(c))
      }
      for (const p of seenPids) {
        if (ourPids.includes(p)) continue
        try {
          const chain = ancestorChain(p)
          // 从自己往上找第一个命中锚点的位置
          const hitIdx = chain.findIndex((c) => anchorPids.includes(c))
          if (hitIdx < 0) continue
          // 兜底锚点只认直接子进程：中间还隔着别的 pid，说明它是宿主另起的
          // 一条枝，不是这一轮抓图带出来的。
          if (usingFallbackAnchor && hitIdx > 1) continue
          const anchor = chain[hitIdx]
          ourPids.push(p)
          ourPidWhy.set(p, `沿进程树追溯到 ${anchor}`)
          // 只收 p 到锚点之间这一段：抢前台的可能是中间那层，
          // 但锚点之上的宿主祖先不是这一轮起的，收进来就是假警报。
          for (let i = 0; i < hitIdx; i++) {
            const c = chain[i]
            if (c > 0 && !ourPids.includes(c)) {
              ourPids.push(c)
              ourPidWhy.set(c, `在 ${p} 到 ${anchor} 之间`)
            }
          }
        } catch {
          // 读不到链就拿不到归因，不因此中断抓图结论
        }
      }

      const winDiff = diffWindows(winBefore, winAfter, {
        isOurs: (pid) => pid > 0 && ourPids.includes(pid),
        primary: screens.primary,
        monitors: screens.monitors,
        // 坐标空间跟着结果走：结论里要写清是「物理像素/DPI感知」还是逻辑像素，
        // 否则看报告的人没法判断这个判定是不是又拿错了尺。
        space: screens.space,
      })
      const timeline = judgeTimeline(watcher.samples, ourPids)
      const watchMs = Date.now() - watchStarted

      const outPath = args.out
        ? path.resolve(args.out)
        : path.join(shotsDir, `${route}-${stamp()}.png`)
      mkdirSync(path.dirname(outPath), { recursive: true })
      writeFileSync(outPath, shot.buffer)

      const png = describePng(shot.buffer, outPath)

      // 综合判定：三类证据里任何一条指向「打扰」，都不算干净
      const ourWindowsOnScreen = winDiff.addedOnScreen.filter((w) => w.ours)
      const disturbed = (verdict.stole && !verdict.restored)
        || ourWindowsOnScreen.length > 0
        || timeline.oursSeen.length > 0
      // sidecar 里不落前台窗口标题：那常是用户的文件名 / 私信 / 文档名。
      // 判定只需要 pid、进程名、归属链，标题一个都用不到。
      const evidencePath = writeSidecar(outPath, {
        route,
        png: { ...png, elapsedMs: shot.ms },
        foreground: {
          before: redactForegroundSample(before),
          after: redactForegroundSample(after),
          verdict,
          ourPids,
        },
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

      // 文字回读：默认不读（见 readText 参数的说明）。
      // 三条路线各有各的来源，但对外只有一个形状：
      //   web      → 页面 DOM 的 innerText（无头渲染进程里取，碰不到用户桌面）
      //   electron → 渲染进程 DOM（hook 里 executeJavaScript）
      //   qt/native→ UI Automation 无障碍树（原生助手 text 子命令）
      const textInfo = { read: false, chars: 0, content: '', source: '', error: '' }
      if (args.readText) {
        textInfo.read = true
        const limit = Math.max(100, Math.min(20000, Number(args.textLimit) || 4000))
        if (route === 'web') {
          textInfo.source = 'page DOM'
          textInfo.content = String(shot.extra?.page?.text || '')
          if (!textInfo.content) textInfo.error = 'the page had no readable body text'
        } else if (route === 'electron') {
          textInfo.source = 'renderer DOM'
          textInfo.content = String(shot.extra?.page?.text || '')
          if (shot.extra?.page?.textError) textInfo.error = String(shot.extra.page.textError)
          else if (!textInfo.content) textInfo.error = 'the renderer returned no text'
        } else if (route === 'qt') {
          // Qt 路线换了进程，抓完图目标已退出，窗口不在了。
          // 只能在出图那一刻顺手读 —— 由 captureQt 的采样记录带回来。
          textInfo.source = 'accessibility tree'
          const sampled = shot.extra?.windowText
          if (sampled && sampled.text) textInfo.content = String(sampled.text).slice(0, limit)
          else if (sampled && sampled.error) textInfo.error = String(sampled.error)
          else textInfo.error = 'the qt target was gone before its text could be read'
        }
        textInfo.content = textInfo.content.slice(0, limit)
        textInfo.chars = textInfo.content.length
      }

      const value = {
        ok: true,
        route,
        png: { ...png, elapsedMs: shot.ms, evidence: evidencePath },
        blank: {
          empty: Boolean(blankInfo?.empty),
          attempts: Number(blankInfo?.attempt) || 1,
          reasons: Array.isArray(blankInfo?.reasons) ? blankInfo.reasons : [],
          distinctColors: blankInfo?.stats?.distinctColors ?? 0,
          dominantPercent: Math.round((blankInfo?.stats?.dominantRatio ?? 0) * 1000) / 10,
          whitePercent: Math.round((1 - (blankInfo?.stats?.nonWhiteRatio ?? 1)) * 1000) / 10,
          recovered: Boolean(blankInfo && !blankInfo.empty && blankInfo.attempt > 1),
        },
        text: {
          read: textInfo.read,
          chars: textInfo.chars,
          content: textInfo.content,
          ...(textInfo.source ? { source: textInfo.source } : {}),
          ...(textInfo.error ? { error: textInfo.error } : {}),
        },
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

      // 真抢了又没还原 —— 不许报成功。
      // 另外两种「我方的窗口 / 进程真的出现在用户眼前」也必须报失败：
      // 只把它记进 disturbed 字段而返回成功，等于让调用方以为这次干净。
      // 插件的第一职责是「不打扰」，那就不能把证据摆在眼前还宣布成功。
      if (verdict.stole && !verdict.restored) {
        const err = new Error(
          `captured ${outPath} but the foreground was taken and not restored (${fg.restoredBy}); `
          + 'treat this run as having disturbed the user',
        )
        err.value = value
        throw err
      }
      if (ourWindowsOnScreen.length > 0) {
        const list = ourWindowsOnScreen.slice(0, 5).map((w) => `${w.class || '?'} ${w.rect}`).join(', ')
        const err = new Error(
          `captured ${outPath} but ${ourWindowsOnScreen.length} of our own window(s) appeared inside `
          + `the screen: ${list}; the user could see them, so this run disturbed the user`,
        )
        err.value = value
        throw err
      }
      if (timeline.oursSeen.length > 0) {
        const who = timeline.oursSeen.map((p) => `${p.name || '?'}(${p.pid})`).join('; ')
        const err = new Error(
          `captured ${outPath} but our own process held the foreground for about ${timeline.oursMs}ms `
          + `(${who}); the user was interrupted, so this run disturbed the user`,
        )
        err.value = value
        throw err
      }
      return value
    },
  })

  // 让 Agent 自己发现「有什么可抓」，而不是让人告诉它 exe 路径和参数。
  ctx.tools.register({
    name: 'silent_screenshot_targets',
    description:
      'List the windows on this machine that silent_screenshot could capture, with the route each one '
      + 'needs and whether it is capturable right now. Use this before capturing something you cannot '
      + 'name precisely: it turns "capture that app" into a concrete route plus arguments. '
      + 'Windows an app is currently running cannot be captured on the electron route (a single-instance '
      + 'app would restore its own window to the front), and this list says so instead of letting you try.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        filter: {
          type: 'string',
          description: 'Only keep targets whose title, process name or path contains this (case-insensitive).',
        },
        route: {
          type: 'string',
          enum: ['web', 'electron', 'qt', 'native'],
          description: 'Only keep targets whose inferred route is this one.',
        },
        includeMinimized: {
          type: 'boolean',
          description: 'Also list minimized windows. Default false — they have no drawable frame.',
        },
        desktop: {
          type: 'string',
          description: 'Look at this Windows desktop by name instead of the user\'s own. Use the '
            + '`desktop` field that silent_launch returned: a target started on its private desktop is '
            + 'invisible to the normal listing, so this is how you find the window you just launched. '
            + 'Measured: the launched window is found here and does not appear in the default listing.',
        },
        limit: {
          type: 'integer',
          description: 'Cap on how many targets to return. Default 20.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'kept', 'capturable', 'targets'],
        properties: {
          total: { type: 'integer' },
          kept: { type: 'integer' },
          capturable: { type: 'integer' },
          targets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'proc', 'pid', 'size', 'route', 'capturable', 'why'],
              properties: {
                title: { type: 'string' },
                proc: { type: 'string' },
                pid: { type: 'integer' },
                path: { type: 'string' },
                size: { type: 'string' },
                route: { type: 'string' },
                capturable: { type: 'boolean' },
                why: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_a, v) => {
        // render 可能被宿主用空值探测（load 测试就这么干），不能让展示层把工具拖崩
        const value = v || {}
        const targets = Array.isArray(value.targets) ? value.targets : []
        const lines = [
          `共 ${value.total ?? 0} 个可见窗口，筛出 ${value.kept ?? 0} 个目标，其中现在就能抓的 ${value.capturable ?? 0} 个`,
        ]
        if (targets.length === 0) {
          lines.push('（没有匹配的窗口）')
        }
        for (const t of targets) {
          lines.push('')
          lines.push(`${t.capturable ? '✓' : '·'} [${t.route}] ${t.proc}(${t.pid}) ${t.size}`)
          lines.push(`  ${t.title}`)
          if (t.path) lines.push(`  路径 ${t.path}`)
          lines.push(`  ${t.why}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 25000,
    isConcurrencySafe: () => true,
    execute(args = {}) {
      const snap = snapshotWindows(args.desktop ? String(args.desktop) : null)
      if (!snap || !Array.isArray(snap.windows)) {
        throw new Error('could not enumerate windows on this machine')
      }
      if (snap.available === false) {
        // 指名桌面却打不开时，必须说清是「桌面不在」还是「枚举失败」，
        // 否则调用方会以为那个私密桌面上真的什么都没有。
        throw new Error(
          args.desktop
            ? `could not read desktop "${args.desktop}": ${snap.error || 'unknown'}. `
              + 'A private desktop only exists while the process that created it is alive.'
            : `could not enumerate windows: ${snap.error || 'unknown'}`,
        )
      }
      let targets = pickTargets(snap.windows, {
        includeMinimized: Boolean(args.includeMinimized),
      })
      if (args.filter) {
        const f = String(args.filter).toLowerCase()
        targets = targets.filter((t) => (
          t.title.toLowerCase().includes(f)
          || t.proc.toLowerCase().includes(f)
          || t.path.toLowerCase().includes(f)
        ))
      }
      if (args.route) {
        targets = targets.filter((t) => t.route === args.route)
      }
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 20))
      const kept = targets.length
      targets = targets.slice(0, limit)
      const capturable = targets.filter((t) => t.usable).length
      return {
        total: Number(snap.count) || snap.windows.length,
        kept,
        capturable,
        targets: targets.map((t) => ({
          title: t.title,
          proc: t.proc,
          pid: Number(t.pid) || 0,
          path: t.path || '',
          size: `${t.width}x${t.height}`,
          route: t.route,
          capturable: t.usable,
          why: t.reason,
        })),
      }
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
        required: ['platform', 'foregroundProbe', 'web', 'electron', 'qt', 'launch', 'shotsDir'],
        properties: {
          platform: { type: 'string' },
          foregroundProbe: { type: 'boolean' },
          web: { type: 'boolean' },
          browser: { type: 'string' },
          electron: { type: 'boolean' },
          qt: { type: 'boolean' },
          launch: { type: 'boolean' },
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
          `静默启动 ${v.launch ? '可用（私密桌面，窗口不会出现在屏幕上）' : '不可用（缺原生启动器）'}`,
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
        launch: launchReady().ok,
        shotsDir,
      }
    },
  })

  // 启动一个程序，但它永远不出现在用户屏幕上。
  //
  // 这条工具存在的原因，是插件第一版漏掉的那一半：Agent 在开发、验证某个软件时
  // 会反复把它起起来，窗口是那个程序自己弹的，抓图那一刻再干净也管不到启动。
  // 实测（同一台机器、同一个可见窗口程序）：
  //   普通启动            桌面可见窗口 39 → 40，多出我方标题的窗口
  //   走这条工具启动       桌面可见窗口 39 → 39，前台不动
  // 真实 Qt 程序在这张私密桌面上照样跑完并写出 98,283 B 的图。
  ctx.tools.register({
    name: 'silent_launch',
    description:
      'Start a program where the user cannot see it, then report what the user experienced. '
      + 'The program runs on a private Windows desktop, so its windows are never drawn, never enter '
      + 'the taskbar or Alt-Tab, and cannot take the foreground. The whole process tree is placed in '
      + 'a kill-on-close job so nothing is orphaned. Use this instead of launching a GUI program any '
      + 'other way when the user is at the machine: for building, smoke-testing, or screenshotting an '
      + 'app under development, this is the only launch that cannot pop a window in front of them.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['executablePath'],
      properties: {
        executablePath: {
          type: 'string',
          description: 'Absolute path of the program to start.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command-line arguments for the program. Pass them as separate strings; '
            + 'quoting is handled for you.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory. Defaults to the folder containing the executable.',
        },
        waitMs: {
          type: 'integer',
          description: 'How long to watch before reporting, in ms. Default 0 (start and return '
            + 'immediately). What happens next depends on keepAlive: with keepAlive the target '
            + 'keeps running afterwards; without it, this call stops the target when it returns.',
        },
        keepAlive: {
          type: 'boolean',
          description: 'Leave the target running after the call returns. Default true — a launch '
            + 'that dies the moment the call returns is useless for the thing launches are for: '
            + 'start a dev server, then screenshot it; start an app, then interact with it. '
            + 'A detached holder keeps the private desktop and the job alive and releases both when '
            + 'the target exits, so nothing leaks. Set false when you only want the program to run '
            + 'for this one call and then be cleaned up. '
            + 'Check stillRunning on the result: a short-lived target can finish on its own first. '
            + 'While it runs, the target has no console: its stdout and stderr go nowhere, so read '
            + 'anything it reports from a file it writes instead.',
        },
        visible: {
          type: 'boolean',
          description: 'Reverse verification only: launch on the user\'s own desktop on purpose, so '
            + 'the self-check can be seen catching a real window. This WILL show a window. Default false.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'pid', 'desktop', 'privateDesktop', 'addedOnScreen', 'stoleForeground', 'verdict'],
        properties: {
          ok: { type: 'boolean' },
          pid: { type: 'integer' },
          exe: { type: 'string' },
          desktop: { type: 'string' },
          privateDesktop: { type: 'boolean' },
          jobObject: { type: 'boolean' },
          timedOut: { type: 'boolean' },
          exitCode: { type: 'integer' },
          elapsedMs: { type: 'integer' },
          peakProcesses: { type: 'integer' },
          windowsBefore: { type: 'integer' },
          windowsAfter: { type: 'integer' },
          addedOnScreen: { type: 'integer' },
          addedWindows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                hwnd: { type: 'integer' },
                pid: { type: 'integer' },
                title: { type: 'string' },
                class: { type: 'string' },
              },
            },
          },
          fgBeforePid: { type: 'integer' },
          fgBeforeName: { type: 'string' },
          fgAfterPid: { type: 'integer' },
          fgAfterName: { type: 'string' },
          stoleForeground: { type: 'boolean' },
          stillRunning: { type: 'boolean' },
          keepAlive: { type: 'boolean' },
          verdict: { type: 'string' },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        return [{
          type: 'text',
          text: [
            value.privateDesktop
              ? `已在私密桌面 ${value.desktop} 上启动 pid ${value.pid}`
              : `反向验证：在用户桌面启动 pid ${value.pid}`,
            `用户桌面窗口 ${value.windowsBefore} → ${value.windowsAfter}，我方新增 ${value.addedOnScreen} 个`,
            `前台 ${value.fgBeforeName}(${value.fgBeforePid}) → ${value.fgAfterName}(${value.fgAfterPid})`,
            value.keepAlive
              ? (value.stillRunning ? '进程仍在运行（keepAlive）' : '进程已自行退出（keepAlive 已释放其桌面与作业）')
              : '进程已随本次调用结束',
            value.verdict,
          ].join('\n'),
        }]
      },
    },
    timeoutMs: 300000,
    isConcurrencySafe: () => true,
    presentCall(args) {
      return { title: '静默启动', detail: args.executablePath || '' }
    },
    presentResult(_args, value) {
      return {
        title: value?.privateDesktop ? '静默启动 · 私密桌面' : '静默启动',
        detail: value?.verdict || '',
      }
    },
    async execute(args) {
      // Refuse to start a second copy of something already running.
      //
      // The private desktop hides a new instance, but a single-instance app answers a
      // second launch by restoring and focusing the copy the user already has — so the
      // guard has to run before we spawn anything. Same reasoning as the Electron
      // capture route, and measured there: the existing window jumps to the front.
      // visible:true is the deliberate reverse-verification path, so it is exempt.
      if (!args.visible) {
        const already = runningByName(args.executablePath)
        if (already.length > 0) {
          throw new Error(
            `${path.basename(args.executablePath)} is already running `
            + `(pid ${already.map((p) => p.pid).join(', ')}). Launching a second copy would not stay `
            + 'on the private desktop: a single-instance app answers a second launch by restoring and '
            + 'focusing the one you already have, which puts its window in front of the user. '
            + 'Use the copy that is already running, close it first, or capture it instead of launching it.',
          )
        }
      }

      const res = await launchHidden({
        executablePath: args.executablePath,
        args: args.args || [],
        cwd: args.cwd,
        waitMs: args.waitMs ?? 0,
        // Default true: a launch that dies when the call returns cannot do the one thing
        // launches exist for. Callers that want a one-shot run pass keepAlive: false
        // explicitly, which is a clearer statement of intent than relying on a default.
        keepAlive: args.keepAlive === undefined ? true : Boolean(args.keepAlive),
        visible: Boolean(args.visible),
      })
      return {
        ok: true,
        pid: Number(res.pid) || 0,
        exe: res.exe || '',
        desktop: res.desktop || '',
        privateDesktop: Boolean(res.privateDesktop),
        jobObject: Boolean(res.jobObject),
        timedOut: Boolean(res.timedOut),
        exitCode: Number(res.exitCode) || 0,
        elapsedMs: Number(res.elapsedMs) || 0,
        peakProcesses: Number(res.peakProcesses) || 0,
        windowsBefore: Number(res.windowsBefore) || 0,
        windowsAfter: Number(res.windowsAfter) || 0,
        addedOnScreen: Number(res.addedOnScreen) || 0,
        addedWindows: (res.addedWindows || []).map((w) => ({
          hwnd: Number(w.hwnd) || 0,
          pid: Number(w.pid) || 0,
          title: w.title || '',
          class: w.class || '',
        })),
        fgBeforePid: Number(res.fgBeforePid) || 0,
        fgBeforeName: res.fgBeforeName || '',
        fgAfterPid: Number(res.fgAfterPid) || 0,
        fgAfterName: res.fgAfterName || '',
        stoleForeground: Boolean(res.stoleForeground),
        stillRunning: Boolean(res.stillRunning),
        keepAlive: Boolean(res.keepAlive),
        verdict: res.verdict || '',
      }
    },
  })

  // 看「已经跑在私密桌面上的东西」现在长什么样。
  //
  // 这条工具补的是 silent_launch 的另一半：程序藏起来了，但启动它的 Agent 拿不回
  // 任何画面 —— silent_screenshot_targets 枚举的是用户桌面，目标根本不在那里。
  // 实测（2026-12-14）：从用户桌面 OpenDesktopW 打开私密桌面后，EnumDesktopWindows
  // 给出正确矩形，PrintWindow(PW_RENDERFULLCONTENT) 抓出真实画面（640x420、282 色、
  // 非白 100%、标题栏与文字齐全），抓图方一个窗口都不用开。
  ctx.tools.register({
    name: 'silent_desktop_look',
    description:
      'Capture what a process running on a private desktop is showing right now, without bringing '
      + 'anything to the foreground. Use it right after silent_launch: the program is hidden, and this '
      + 'is how you see what it drew. silent_screenshot_targets cannot do this — it enumerates the '
      + "user's desktop and the target is not there. "
      + 'Returns the PNG path, its pixel size, byte count and a SHA-256 prefix, plus which desktop the '
      + 'target was found on. By default it captures the largest window of the process tree; pass '
      + 'window to pick one, or all to get every candidate. '
      + 'Note that the pixel size can legitimately be smaller than the window rectangle: the canvas is '
      + 'in logical pixels because that is what Windows paints into it, so at 150% scaling a 960x630 '
      + 'window yields a 640x420 image. Both numbers are reported.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['pid', 'outDir'],
      properties: {
        pid: {
          type: 'integer',
          description: 'The process to look at — normally the pid silent_launch returned.',
        },
        outDir: {
          type: 'string',
          description: 'Directory to write the PNG into. Created if missing.',
        },
        window: {
          type: 'integer',
          description: 'A specific window handle, when the process owns several. Omit for the largest.',
        },
        all: {
          type: 'boolean',
          description: 'Capture every candidate window instead of only the largest. Default false.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'pid', 'desktop', 'captured', 'images'],
        properties: {
          ok: { type: 'boolean' },
          pid: { type: 'integer' },
          desktop: { type: 'string' },
          inputDesktop: { type: 'string' },
          windowsOnDesktop: { type: 'integer' },
          candidates: { type: 'integer' },
          captured: { type: 'integer' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                bytes: { type: 'integer' },
                sha256: { type: 'string' },
                hwnd: { type: 'integer' },
                pid: { type: 'integer' },
                title: { type: 'string' },
                class: { type: 'string' },
                printFlag: { type: 'integer' },
                rectWidth: { type: 'integer' },
                rectHeight: { type: 'integer' },
              },
            },
          },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        const lines = [`pid ${value.pid} 在私密桌面 ${value.desktop} 上，抓到 ${value.captured} 张`]
        for (const im of value.images || []) {
          lines.push(`  ${im.width}x${im.height}  ${im.bytes} B  sha256 ${im.sha256}…`)
          lines.push(`  ${im.title || im.class || '(无标题)'}`)
          lines.push(`  ${im.file}`)
          if (im.rectWidth && im.rectWidth !== im.width) {
            lines.push(`  窗口矩形 ${im.rectWidth}x${im.rectHeight}，画布取逻辑像素 ${im.width}x${im.height}（150% 缩放口径）`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    presentCall(args) {
      return { title: '静默抓取 · 私密桌面', detail: `pid ${args.pid}` }
    },
    presentResult(_args, value) {
      const first = (value?.images || [])[0]
      return {
        title: first ? `私密桌面截图 ${first.width}x${first.height}` : '私密桌面截图',
        detail: value?.desktop || '',
      }
    },
    async execute(args) {
      const ready = desktopReady()
      if (!ready.ok) throw new Error(ready.reason)
      const outDir = args.outDir || path.join(process.cwd(), '.shots')
      mkdirSync(outDir, { recursive: true })
      const res = await lookAt({
        pid: args.pid,
        outDir,
        window: args.window,
        all: Boolean(args.all),
      })
      return {
        ok: true,
        pid: res.pid,
        desktop: res.desktop,
        inputDesktop: res.inputDesktop,
        windowsOnDesktop: res.windowsOnDesktop,
        candidates: res.candidates,
        captured: res.captured,
        images: res.images,
      }
    },
  })

  // -------------------------------------------------------------------------
  // 一个活过多轮调用的桌面。
  //
  // launch 是「一次调用一张桌面」：目标与调用同生共死，看一眼单次运行画了什么
  // 够用，但做不了分几步的事 —— 起服务、跑东西打它、看结果、整批收掉。那张
  // 桌面没有名字，按定义就再也寻址不到。
  //
  // start / run / stop / list 把它翻过来：桌面有名字，holder 进程握着句柄，
  // 作业也有名字，于是后一次调用能把另一个程序塞进同一棵树里。
  // -------------------------------------------------------------------------
  ctx.tools.register({
    name: 'silent_desktop_start',
    description:
      'Create a private desktop that stays alive across several tool calls, so a multi-step job can '
      + 'run where the user cannot see it. '
      + 'Use it when one desktop is not enough: start a dev server, then run something against it, then '
      + 'capture the result, then collect everything as a unit. silent_launch cannot do this — its '
      + 'desktop belongs to that one call and cannot be addressed again. '
      + 'Returns the desktop name to pass to silent_desktop_run and silent_desktop_stop. '
      + 'Every call reports the foreground self-check: our own windows that appeared on the user\'s '
      + 'screen (must be 0) and whether the foreground process changed (it must not). '
      + 'Always call silent_desktop_stop when done, otherwise the desktop and its holder process stay '
      + 'until they hit the 24-hour ceiling. silent_desktop_list shows what is still up.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        label: {
          type: 'string',
          description: 'A short name for this session, echoed back by silent_desktop_list. Optional.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'desktop', 'desktopReady', 'selfCheck'],
        properties: {
          ok: { type: 'boolean' },
          desktop: { type: 'string' },
          jobName: { type: 'string' },
          holderPid: { type: 'integer' },
          label: { type: 'string' },
          desktopReady: { type: 'boolean' },
          desktopsBefore: { type: 'integer' },
          desktopsAfter: { type: 'integer' },
          selfCheck: { type: 'object', additionalProperties: true },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        const sc = value.selfCheck || {}
        return [{
          type: 'text',
          text: [
            `私密桌面 ${value.desktop} 就绪（holder pid ${value.holderPid}）`,
            `桌面总数 ${value.desktopsBefore} → ${value.desktopsAfter}`,
            `用户桌面新增我方窗口 ${sc.addedOnScreen} 个，前台 ${sc.fgBeforeName}(${sc.fgBeforePid}) → ${sc.fgAfterName}(${sc.fgAfterPid})`,
            sc.verdict || '',
            '',
            '用完记得 silent_desktop_stop。',
          ].join('\n'),
        }]
      },
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    presentCall(args) {
      return { title: '静默抓取 · 建会话桌面', detail: args.label || '' }
    },
    presentResult(_args, value) {
      return { title: '会话桌面已就绪', detail: value?.desktop || '' }
    },
    async execute(args) {
      const ready = desktopReady()
      if (!ready.ok) throw new Error(ready.reason)
      return startSession({ label: args.label || '' })
    },
  })

  ctx.tools.register({
    name: 'silent_desktop_run',
    description:
      'Start a program on a private desktop created by silent_desktop_start, and leave it running. '
      + 'The program goes into the same job tree as everything else on that desktop, so '
      + 'silent_desktop_stop collects all of it at once. '
      + 'Read stillRunning before using the pid: false means the program died immediately — the '
      + 'desktop or its holder is gone, so start a new session instead of retrying. '
      + 'jobWarning, when not empty, means the process is up but is not tracked by the job; stop will '
      + 'then have to find it by its window. '
      + 'Capture what it draws with silent_desktop_look.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['desktop', 'exe'],
      properties: {
        desktop: {
          type: 'string',
          description: 'The desktop name silent_desktop_start returned.',
        },
        exe: {
          type: 'string',
          description: 'Full path to the executable to start.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command-line arguments for the program.',
        },
        workDir: {
          type: 'string',
          description: 'Working directory. Defaults to the folder holding the executable.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'pid', 'desktop', 'stillRunning', 'selfCheck'],
        properties: {
          ok: { type: 'boolean' },
          pid: { type: 'integer' },
          desktop: { type: 'string' },
          jobName: { type: 'string' },
          commandLine: { type: 'string' },
          jobWarning: { type: 'string' },
          stillRunning: { type: 'boolean' },
          addedWindows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                hwnd: { type: 'integer' },
                pid: { type: 'integer' },
                proc: { type: 'string' },
                title: { type: 'string' },
              },
            },
          },
          selfCheck: { type: 'object', additionalProperties: true },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        const sc = value.selfCheck || {}
        const lines = [
          `pid ${value.pid} 在私密桌面 ${value.desktop} 上，stillRunning=${value.stillRunning}`,
          `用户桌面新增我方窗口 ${sc.addedOnScreen} 个，前台 ${sc.fgBeforeName}(${sc.fgBeforePid}) → ${sc.fgAfterName}(${sc.fgAfterPid})`,
          sc.verdict || '',
        ]
        if (value.jobWarning) lines.push(`⚠ ${value.jobWarning}`)
        if (!value.stillRunning) lines.push('⚠ 目标已退出：桌面或 holder 可能已经不在，重新 start 一个会话，别重试。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    presentCall(args) {
      return { title: '静默抓取 · 会话桌面运行', detail: path.basename(String(args.exe || '')) }
    },
    presentResult(_args, value) {
      return { title: `会话进程 pid ${value?.pid ?? ''}`, detail: value?.desktop || '' }
    },
    async execute(args) {
      const ready = desktopReady()
      if (!ready.ok) throw new Error(ready.reason)
      return runOnDesktop({
        desktop: args.desktop,
        exe: args.exe,
        args: Array.isArray(args.args) ? args.args : [],
        workDir: args.workDir || '',
      })
    },
  })

  ctx.tools.register({
    name: 'silent_desktop_stop',
    description:
      'Tear down a private desktop created by silent_desktop_start: kill the whole job tree, then any '
      + 'window still left on that desktop, then the desktop itself. '
      + 'Trust desktopGone, not the intent: the desktop is re-enumerated after the teardown, so false '
      + 'means something is still holding it and it will show up in silent_desktop_list. '
      + 'Safe to call on a desktop that is already gone.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['desktop'],
      properties: {
        desktop: {
          type: 'string',
          description: 'The desktop name to tear down.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'desktop', 'desktopGone'],
        properties: {
          ok: { type: 'boolean' },
          desktop: { type: 'string' },
          jobName: { type: 'string' },
          jobTerminated: { type: 'boolean' },
          jobProcessesKilled: { type: 'integer' },
          extraPidsKilled: { type: 'integer' },
          extraPids: { type: 'array', items: { type: 'integer' } },
          desktopGone: { type: 'boolean' },
          note: { type: 'string' },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        return [{
          type: 'text',
          text: [
            `桌面 ${value.desktop} 已收：作业树杀 ${value.jobProcessesKilled} 个，按窗口补刀 ${value.extraPidsKilled} 个`,
            `桌面消失 = ${value.desktopGone}`,
            value.note || '',
          ].join('\n'),
        }]
      },
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    presentCall(args) {
      return { title: '静默抓取 · 收会话桌面', detail: args.desktop || '' }
    },
    presentResult(_args, value) {
      return { title: value?.desktopGone ? '桌面已销毁' : '桌面仍在', detail: value?.desktop || '' }
    },
    async execute(args) {
      const ready = desktopReady()
      if (!ready.ok) throw new Error(ready.reason)
      return stopSession({ desktop: args.desktop })
    },
  })

  ctx.tools.register({
    name: 'silent_desktop_list',
    description:
      'List the private desktop sessions that exist right now, with whether each one is actually '
      + 'alive. '
      + 'Use it when a session might have outlived its use, or before starting a new one: leftover '
      + 'sessions hold a desktop and a holder process until stopped. '
      + 'Read jobProcesses carefully: -1 means the job object itself is gone (a broken session), '
      + 'which is not the same as 0, a live job with nothing in it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'sessions', 'alive', 'desktops'],
        properties: {
          ok: { type: 'boolean' },
          sessions: { type: 'integer' },
          alive: { type: 'integer' },
          root: { type: 'string' },
          desktops: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                desktop: { type: 'string' },
                label: { type: 'string' },
                jobName: { type: 'string' },
                holderPid: { type: 'integer' },
                holderAlive: { type: 'boolean' },
                desktopExists: { type: 'boolean' },
                jobProcesses: { type: 'integer' },
                createdUtc: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_a, v) => {
        const value = v || {}
        if (!value.sessions) return [{ type: 'text', text: '没有会话桌面。' }]
        const lines = [`${value.sessions} 个会话，${value.alive} 个还活着`]
        for (const d of value.desktops || []) {
          const procs = d.jobProcesses === -1 ? '作业已不存在（坏会话）' : `${d.jobProcesses} 个进程`
          lines.push(`  ${d.label || '(无标签)'}  ${d.desktop}`)
          lines.push(`    holder ${d.holderPid} alive=${d.holderAlive} desktopExists=${d.desktopExists} ${procs}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    presentCall() {
      return { title: '静默抓取 · 会话列表' }
    },
    presentResult(_args, value) {
      return { title: `${value?.sessions ?? 0} 个会话桌面`, detail: `${value?.alive ?? 0} 个活着` }
    },
    async execute() {
      const ready = desktopReady()
      if (!ready.ok) throw new Error(ready.reason)
      return listSessions({})
    },
  })
}
