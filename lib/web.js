/**
 * CDP 最小客户端 —— 够拍一张图，不多一行。
 *
 * 为什么不用 playwright：插件要能装在任何一台跑 DSH 的机器上。playwright 自带一份
 * 浏览器（几百 MB）+ 原生依赖，装插件不该顺带装浏览器。这里直接用系统已有的
 * Chromium 内核浏览器（Edge / Chrome），走 CDP：
 *
 *   --headless=new --remote-debugging-port=0   起一个无窗口实例
 *   /json/version                             拿 webSocketDebuggerUrl
 *   Target.createTarget + attachToTarget      开页面、拿 sessionId
 *   Page.navigate / Page.captureScreenshot    加载、截图
 *
 * 关键点：headless=new 的 RenderWidget 是真的在跑，字体、Canvas、WebGL 都能出
 * 真图 —— 这是它和 offscreen 的区别。一个窗口都不开，也就没有「抢前台」这回事。
 *
 * 端口用 0 让系统分配：并发跑多个截图不会撞端口，也不占固定端口。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 系统里能用的 Chromium 内核浏览器，按偏好排序。 */
export function findBrowser() {
  if (process.platform !== 'win32') return null
  const candidates = [
    process.env.DSH_SILENT_CAPTURE_BROWSER,
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

/** 极简 CDP 会话：一个 WebSocket，命令按 id 配对。 */
class Cdp {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    this.events = new Map()
    ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ''}`))
        else p.resolve(msg.result)
        return
      }
      if (msg.method) {
        const listeners = this.events.get(msg.method)
        if (listeners) for (const fn of listeners) { try { fn(msg.params, msg.sessionId) } catch { /* 观察者自己的错不该毁掉会话 */ } }
      }
    })
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try { this.ws.send(JSON.stringify(payload)) } catch (e) { this.pending.delete(id); reject(e) }
    })
  }

  once(method, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const list = this.events.get(method) || []
      let timer = null
      const fn = (params) => {
        if (timer) clearTimeout(timer)
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
        resolve(params)
      }
      list.push(fn)
      this.events.set(method, list)
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const i = list.indexOf(fn)
          if (i >= 0) list.splice(i, 1)
          reject(new Error(`timeout waiting for ${method}`))
        }, timeoutMs)
        timer.unref?.()
      }
    })
  }

  close() { try { this.ws.close() } catch { /* 已经关了 */ } }
}

async function connect(wsUrl, timeoutMs = 15000) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout connecting to ${wsUrl}`)), timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error(`websocket error: ${e.message || 'unknown'}`)) }, { once: true })
  })
  return new Cdp(ws)
}

/**
 * 起一个无头浏览器，拍一张图，关掉。
 *
 * @param {object} opts
 * @param {string} opts.url 要拍的地址
 * @param {number} [opts.width] 视口宽（默认 1440）
 * @param {number} [opts.height] 视口高（默认 900）
 * @param {number} [opts.deviceScaleFactor] 缩放（默认 1；高分屏等价用 1.5）
 * @param {number} [opts.waitMs] 加载后额外等待（默认 800，让字体/动画落定）
 * @param {number} [opts.navTimeoutMs] 导航超时（默认 30000）
 * @param {string} [opts.browserPath] 指定浏览器；不传就自动找
 * @param {boolean} [opts.fullPage] 整页截图（默认 false，只拍视口）
 * @returns {Promise<{buffer: Buffer, pages: object[], browser: string, waitedMs: number}>}
 */
export async function captureWeb(opts) {
  const {
    url, width = 1440, height = 900, deviceScaleFactor = 1, waitMs = 800,
    navTimeoutMs = 30000, browserPath, fullPage = false,
  } = opts

  if (!/^(https?|file|data|about):/i.test(url)) {
    throw new Error(`refusing to navigate to ${url}: only http(s), file, data and about are accepted`)
  }

  const exe = browserPath || findBrowser()
  if (!exe) throw new Error('no Chromium-based browser found (install Chrome or Edge, or set DSH_SILENT_CAPTURE_BROWSER)')

  const userDataDir = path.join(os.tmpdir(), `dsh-silent-capture-${process.pid}-${Date.now()}`)
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--hide-scrollbars',
    '--mute-audio',
    `--window-size=${width},${height}`,
    'about:blank',
  ]

  // detached:false + windowsHide:true：不给它建控制台窗口，不抢前台。
  const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString() })
  child.stdout.on('data', () => { /* 浏览器会往 stdout 打调试地址，忽略 */ })

  let cdp = null
  const logs = []
  try {
    // DevTools 的监听地址打在 stderr 上：「DevTools listening on ws://127.0.0.1:PORT/devtools/browser/...」
    const browserWs = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`browser did not expose DevTools within 20s\n${stderr.slice(-800)}`)), 20000)
      const scan = () => {
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); resolve(m[1]) }
      }
      child.stderr.on('data', scan)
      child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`browser exited with ${code}\n${stderr.slice(-800)}`)) })
      scan()
    })

    cdp = await connect(browserWs)

    // 新开一个干净的 target，而不是复用 about:blank —— 复用会让视口继承启动参数，
    // 后面改 emulate 又要把尺寸算一遍，容易错。
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })

    const on = (method, fn) => {
      const list = cdp.events.get(method) || []
      list.push(fn)
      cdp.events.set(method, list)
    }
    on('Runtime.consoleAPICalled', (p) => {
      if (logs.length < 20) logs.push(`${p.type}: ${(p.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ')}`)
    })
    on('Log.entryAdded', (p) => { if (logs.length < 20) logs.push(`${p.entry.level}: ${p.entry.text}`) })

    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Runtime.enable', {}, sessionId)
    await cdp.send('Log.enable', {}, sessionId)

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor, mobile: false,
    }, sessionId)

    const nav = await cdp.send('Page.navigate', { url }, sessionId)
    if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`)

    // 等 load 事件；SPA 常把内容放到 load 之后，所以再给 waitMs 让他们画完。
    await cdp.once('Page.loadEventFired', navTimeoutMs).catch(() => { /* 有的页面不发 load，靠下面的等待兜底 */ })
    await new Promise((r) => setTimeout(r, waitMs))

    const dom = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({title: document.title, w: innerWidth, h: innerHeight,
        text: (document.body && document.body.innerText || '').slice(0, 120).replace(/\\s+/g, ' ')})`,
      returnByValue: true,
    }, sessionId)
    let page = { title: '', w: width, h: height, text: '' }
    try { page = JSON.parse(dom.result.value) } catch { /* 页面可能已经把 document 换掉 */ }

    const shotParams = { format: 'png', captureBeyondViewport: false }
    if (fullPage) {
      const metrics = await cdp.send('Page.getLayoutMetrics', {}, sessionId)
      const size = metrics.cssContentSize || metrics.contentSize
      if (size && size.width > 0 && size.height > 0) {
        shotParams.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 }
        shotParams.captureBeyondViewport = true
      }
    }

    const shot = await cdp.send('Page.captureScreenshot', shotParams, sessionId)
    const buffer = Buffer.from(shot.data, 'base64')

    return {
      buffer,
      page,
      browser: path.basename(exe),
      waitedMs: waitMs,
      logs,
    }
  } finally {
    if (cdp) cdp.close()
    try { child.kill() } catch { /* 已经退了 */ }
    // 无头实例的临时 profile 目录：不等它自己清，删掉免得攒垃圾。
    try {
      const fsp = await import('node:fs/promises')
      await fsp.rm(userDataDir, { recursive: true, force: true, maxRetries: 3 })
    } catch { /* 浏览器可能还握着文件，下次再说 */ }
  }
}
