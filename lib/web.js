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

// ---------------------------------------------------------------------------
// 交互层 —— 全都发生在无头浏览器里，不碰桌面。
//
// 为什么值得做：Bot 做界面验收时最常问的不是「这页长什么样」，而是「点一下这个
// 按钮之后长什么样」。以前只能拍打开那一刻，再往后的界面拍不到，Bot 就只能让
// 人自己点。这里把 CDP 的输入域接上，点、输入、按键、滚动都在渲染进程内完成 ——
// 比 UIA/坐标点击安全得多：无头实例根本没有可见窗口，也就无从抢前台。
// ---------------------------------------------------------------------------

/** 在页面里定位一个元素并取它的视口坐标与尺寸。找不到就抛错，交给调用方决定。 */
async function elementBox(cdp, sessionId, selector) {
  const expr = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({ ok: false, error: 'not found' });
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return JSON.stringify({ ok: false, error: 'zero size' });
    return JSON.stringify({ ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2,
                            w: r.width, h: r.height, left: r.left, top: r.top });
  })()`
  const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)
  let box
  try { box = JSON.parse(res.result.value) } catch { box = { ok: false, error: 'unreadable result' } }
  if (!box.ok) throw new Error(`selector ${selector}: ${box.error}`)
  return box
}

/**
 * 点一个元素 —— 走 CDP Input.dispatchMouseEvent，产生真实的 mousePressed/Released，
 * 页面上的 React/Vue 事件处理器会正常触发（直接 el.click() 有时绕不过去）。
 */
async function clickSelector(cdp, sessionId, selector) {
  const box = await elementBox(cdp, sessionId, selector)
  const base = { x: box.x, y: box.y, button: 'left', clickCount: 1 }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base }, sessionId)
  return { click: selector, at: `${Math.round(box.x)},${Math.round(box.y)}` }
}

/** 输入文本。先聚焦元素，再 insertText —— 比逐字敲快且对 IME 友好。 */
async function typeInto(cdp, sessionId, selector, text, clear = false) {
  await clickSelector(cdp, sessionId, selector)
  if (clear) {
    // 全选后覆盖，比逐字退格稳
    await cdp.send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false; el.select && el.select(); return true; })()`,
      returnByValue: true,
    }, sessionId)
  }
  await cdp.send('Input.insertText', { text }, sessionId)
  const got = await cdp.send('Runtime.evaluate', {
    expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)});
      return el ? (el.value !== undefined ? el.value : (el.textContent || '')) : null; })()`,
    returnByValue: true,
  }, sessionId)
  return { type: selector, chars: text.length, value: String(got.result.value ?? '') }
}

/** 等元素出现且可见（有非零尺寸）。超时就抛错，不静默放过。 */
async function waitForSelectorVisible(cdp, sessionId, selector, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const expr = `(() => { const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; })()`
  while (Date.now() < deadline) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: expr, returnByValue: true,
    }, sessionId)
    if (res.result.value === true) return { waitForSelector: selector, ok: true }
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`timeout after ${timeoutMs}ms waiting for ${selector} to be visible`)
}

/** 滚到某处。selector 就把它滚到视野中间，否则按关键字处理。 */
async function scrollTo(cdp, sessionId, target) {
  const expr = target === 'bottom'
    ? 'window.scrollTo(0, document.body.scrollHeight); "bottom"'
    : target === 'top'
      ? 'window.scrollTo(0, 0); "top"'
      : `(() => { const el = document.querySelector(${JSON.stringify(target)});
          if (!el) return "missing"; el.scrollIntoView({ block: 'center' }); return "selector"; })()`
  const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId)
  return { scrollTo: target, result: String(res.result.value) }
}

/**
 * 滚一遍整页触发懒加载，再回到顶部。
 *
 * 为什么必须分步：一次性 scrollTo(bottom) 只触发最后一屏的懒加载，中间那些
 * IntersectionObserver 根本没进过视野。所以按视口高度一屏一屏往下走。
 */
async function scrollThroughPage(cdp, sessionId, height) {
  const step = Math.max(200, Math.floor(height * 0.8))
  const expr = `new Promise((resolve) => {
    let y = 0;
    const h = document.body.scrollHeight;
    const timer = setInterval(() => {
      y += ${step};
      window.scrollTo(0, y);
      if (y >= document.body.scrollHeight || y > h + ${step} * 3) {
        clearInterval(timer);
        resolve(document.body.scrollHeight);
      }
    }, 60);
  })`
  const res = await cdp.send('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true,
  }, sessionId)
  const finalHeight = Number(res.result.value) || 0
  await cdp.send('Runtime.evaluate', { expression: 'window.scrollTo(0,0)', returnByValue: true }, sessionId)
  await new Promise((r) => setTimeout(r, 250))
  return { scrolled: true, height: finalHeight }
}

/** 把仿真设置铺到页面/网络层。全部在渲染进程内生效，无窗口依赖。 */
async function applyEmulation(cdp, sessionId, emu, width, height, deviceScaleFactor) {
  const done = []
  if (!emu) return done

  if (emu.colorScheme) {
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: emu.colorScheme }],
    }, sessionId)
    done.push(`colorScheme=${emu.colorScheme}`)
  }
  if (emu.locale) {
    await cdp.send('Emulation.setLocaleOverride', { locale: emu.locale }, sessionId)
    done.push(`locale=${emu.locale}`)
  }
  if (emu.timezone) {
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: emu.timezone }, sessionId)
    done.push(`timezone=${emu.timezone}`)
  }
  if (emu.mobile) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor, mobile: true,
      screenWidth: width, screenHeight: height,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    }, sessionId)
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId)
    // 真机仿真必须连 UA 一起换，否则页面按桌面 UA 走服务端分流，手机版布局根本不会出现。
    // 只在调用方没显式指定时补默认值。
    if (!emu.userAgent) {
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
          + '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
      }, sessionId)
      done.push('mobileUA')
    }
    done.push('mobile=true')
  }
  if (emu.userAgent) {
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: emu.userAgent }, sessionId)
    done.push('userAgent')
  }
  if (emu.headers && Object.keys(emu.headers).length) {
    await cdp.send('Network.enable', {}, sessionId)
    await cdp.send('Network.setExtraHTTPHeaders', { headers: emu.headers }, sessionId)
    done.push(`headers=${Object.keys(emu.headers).length}`)
  }
  if (Array.isArray(emu.cookies) && emu.cookies.length) {
    // cookie 得先有 origin 才能落；导航后设会丢首帧，所以走 Network.setCookies
    await cdp.send('Network.enable', {}, sessionId)
    await cdp.send('Network.setCookies', {
      cookies: emu.cookies.map((c) => ({ ...c, url: c.url || undefined })),
    }, sessionId)
    done.push(`cookies=${emu.cookies.length}`)
  }
  return done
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
 * @param {Array} [opts.actions] 截图前的交互动作序列
 * @param {string} [opts.clipSelector] 只拍这个元素
 * @param {string} [opts.waitForSelector] 拍前等这个元素可见
 * @param {object} [opts.emulation] 页面级仿真（配色/语言/时区/UA/header/cookie/mobile）
 * @param {boolean} [opts.scrollToBottom] 先滚到底触发懒加载
 * @param {number} [opts.textLimit] 页面正文最多取多少字（默认 4000；120 字对 Agent 判断没用）
 * @returns {Promise<{buffer: Buffer, pages: object[], browser: string, waitedMs: number,
 *                    actionsRun: object[]}>}
 */
export async function captureWeb(opts) {
  const {
    url, width = 1440, height = 900, deviceScaleFactor = 1, waitMs = 800,
    navTimeoutMs = 30000, browserPath, fullPage = false,
    actions = null, clipSelector = null, waitForSelector = null,
    emulation = null, scrollToBottom = false, textLimit = 4000,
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

    // 仿真要赶在导航之前铺好：UA / header / cookie 在首帧就得生效，
    // 否则拍到的还是默认环境下的页面。
    const emulationApplied = await applyEmulation(
      cdp, sessionId, emulation, width, height, deviceScaleFactor,
    )

    const nav = await cdp.send('Page.navigate', { url }, sessionId)
    if (nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`)

    // 等 load 事件；SPA 常把内容放到 load 之后，所以再给 waitMs 让他们画完。
    await cdp.once('Page.loadEventFired', navTimeoutMs).catch(() => { /* 有的页面不发 load，靠下面的等待兜底 */ })
    await new Promise((r) => setTimeout(r, waitMs))

    // 先滚一遍触发懒加载，再拍 —— 顺序不能反，否则整页图里下半截是骨架屏
    let scrollInfo = null
    if (scrollToBottom) {
      scrollInfo = await scrollThroughPage(cdp, sessionId, height)
    }

    // 动作序列：一步一步做，每步结果都记下来，出问题能定位到是哪一步
    const actionsRun = []
    if (Array.isArray(actions) && actions.length) {
      for (let i = 0; i < actions.length; i++) {
        const step = actions[i] || {}
        const label = Object.keys(step)[0] || `step${i}`
        try {
          if (step.click) {
            actionsRun.push(await clickSelector(cdp, sessionId, step.click))
          } else if (step.type) {
            const { selector, text, clear } = step.type
            if (!selector || text === undefined) throw new Error('type needs selector and text')
            actionsRun.push(await typeInto(cdp, sessionId, selector, text, Boolean(clear)))
          } else if (step.press) {
            const key = step.press
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyDown', key, windowsVirtualKeyCode: 0,
            }, sessionId)
            await cdp.send('Input.dispatchKeyEvent', {
              type: 'keyUp', key, windowsVirtualKeyCode: 0,
            }, sessionId)
            actionsRun.push({ press: key })
          } else if (step.waitForSelector) {
            actionsRun.push(await waitForSelectorVisible(cdp, sessionId, step.waitForSelector, navTimeoutMs))
          } else if (step.waitMs) {
            await new Promise((r) => setTimeout(r, Number(step.waitMs)))
            actionsRun.push({ waitMs: Number(step.waitMs) })
          } else if (step.scrollTo) {
            const targets = Array.isArray(step.scrollTo) ? step.scrollTo : [step.scrollTo]
            for (const t of targets) actionsRun.push(await scrollTo(cdp, sessionId, t))
          } else if (step.evaluate) {
            const r = await cdp.send('Runtime.evaluate', {
              expression: step.evaluate, returnByValue: true, awaitPromise: true,
            }, sessionId)
            actionsRun.push({ evaluate: step.evaluate.slice(0, 60), value: String(r.result?.value ?? '').slice(0, 200) })
          } else {
            actionsRun.push({ skipped: label, reason: 'unrecognised action' })
          }
        } catch (e) {
          actionsRun.push({ failed: label, error: String(e.message || e) })
          throw new Error(`action ${i + 1} (${label}) failed: ${e.message || e}`)
        }
      }
      // 动作之后给页面一点时间响应
      await new Promise((r) => setTimeout(r, Math.min(600, waitMs)))
    }

    // waitForSelector 必须放在动作之后：它描述的是「动作做完后应该出现什么」。
    // 放在动作之前会等一个还没被创建的元素，必然超时（实测踩过）。
    if (waitForSelector) {
      await waitForSelectorVisible(cdp, sessionId, waitForSelector, navTimeoutMs)
    }

    const dom = await cdp.send('Runtime.evaluate', {
      expression: `JSON.stringify({title: document.title, w: innerWidth, h: innerHeight,
        text: (document.body && document.body.innerText || '').slice(0, ${textLimit}).replace(/\\s+/g, ' ')})`,
      returnByValue: true,
    }, sessionId)
    let page = { title: '', w: width, h: height, text: '' }
    try { page = JSON.parse(dom.result.value) } catch { /* 页面可能已经把 document 换掉 */ }

    const shotParams = { format: 'png', captureBeyondViewport: false }

    // 元素截图优先：只拍这一块，比整页图更适合给 Bot 看细节
    if (clipSelector) {
      const box = await elementBox(cdp, sessionId, clipSelector)
      const scroll = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({x: scrollX, y: scrollY})', returnByValue: true,
      }, sessionId)
      let scrollPos = { x: 0, y: 0 }
      try { scrollPos = JSON.parse(scroll.result.value) } catch { /* 用 0 */ }
      shotParams.clip = {
        x: Math.max(0, box.left + scrollPos.x),
        y: Math.max(0, box.top + scrollPos.y),
        width: Math.ceil(box.w),
        height: Math.ceil(box.h),
        scale: 1,
      }
      shotParams.captureBeyondViewport = true
    } else if (fullPage) {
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
      actionsRun,
      emulationApplied,
      scrollInfo,
      clipped: clipSelector || null,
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
