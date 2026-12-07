// 探针：验证「--inspect 连主进程 + Runtime.evaluate 调 capturePage」这条路。
// 不启动任何 fixture 应用，直接对 electron 的默认空应用执行。
import { spawn } from 'node:child_process'

const EXE = process.env.DSH_SILENT_CAPTURE_ELECTRON
if (!EXE) {
  console.error('set DSH_SILENT_CAPTURE_ELECTRON=<path to electron.exe>')
  process.exit(2)
}

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE // 有这个变量 electron.exe 会退化成普通 node

const child = spawn(EXE, ['--inspect=0', '-e', 'console.log("alive", process.versions.electron)'], {
  env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})

let err = ''
child.stderr.on('data', (d) => {
  err += d.toString()
  const m = err.match(/Debugger listening on (ws:\/\/\S+)/)
  if (m && !global.__connected) {
    global.__connected = true
    probe(m[1]).catch((e) => { console.log('PROBE FAIL', e.message); child.kill(); process.exit(1) })
  }
})
child.stdout.on('data', (d) => process.stdout.write(`[out] ${d}`))

async function probe(wsUrl) {
  console.log('inspector:', wsUrl)
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true })
    ws.addEventListener('error', () => rej(new Error('ws error')), { once: true })
  })

  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  })
  const send = (method, params) => new Promise((resolve, reject) => {
    const mid = ++id
    pending.set(mid, { resolve, reject })
    ws.send(JSON.stringify({ id: mid, method, params }))
  })

  await send('Runtime.enable', {})

  // require 在主进程的 inspector 全局上下文里可能不直接可见，先探一下
  for (const expr of [
    'typeof require',
    'typeof process !== "undefined" ? typeof process.mainModule : "no process"',
    'typeof globalThis.require',
  ]) {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
    console.log(`  ${expr}  =>  ${JSON.stringify(r.result.value)}`)
  }

  // 试试能不能拿到 electron
  const tryGet = await send('Runtime.evaluate', {
    expression: `(function(){ try { var e = require('electron'); return 'ok:' + typeof e.BrowserWindow } catch (x) { return 'err:' + x.message } })()`,
    returnByValue: true,
  })
  console.log(`  require('electron') => ${JSON.stringify(tryGet.result.value)}`)

  ws.close()
  child.kill()
  process.exit(0)
}

setTimeout(() => { console.log('TIMEOUT, stderr so far:', err.slice(-600)); child.kill(); process.exit(1) }, 25000).unref()
