/**
 * Launch a program where the user cannot see it.
 *
 * The plugin already captured windows without stealing the foreground, but it
 * never managed starting anything. That was the gap: an agent developing or
 * verifying an application starts it repeatedly, and each of those launches put
 * a real window on screen. The capture step was silent; the launch step was not,
 * and nothing was measuring it.
 *
 * What this does, and why it is not just "hide the window afterwards":
 *
 *   CreateProcess with STARTUPINFO.lpDesktop pointing at a desktop this run
 *   created. Windows only composites the input desktop, so a window on any other
 *   desktop is never drawn, never enters the taskbar, never appears in Alt-Tab,
 *   and cannot take the foreground even in principle - the foreground belongs to
 *   a different desktop. There is no race to lose and no frame to catch.
 *
 *   The child is assigned to a kill-on-close job object. Electron and Qt fork
 *   helpers; killing the launcher alone leaves orphans, and an orphaned GPU
 *   process is exactly what pops up later and steals the foreground. The job
 *   takes the whole tree down when this run ends.
 *
 * Measured on the target machine, same window program both ways:
 *   normal launch     desktop window count 39 -> 40, one new window titled by us
 *   this launch       desktop window count 39 -> 39, no new window, foreground unchanged
 * and a real Qt application still rendered and saved its own PNG at
 * 98,283 bytes while running on the private desktop.
 */

import { spawn, execFileSync } from 'node:child_process'
import path from 'node:path'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const AGENT = process.env.DSH_SILENT_CAPTURE_AGENT || path.join(HERE, '..', 'bin', 'silent-capture-agent.exe')

/**
 * Run the native launcher.
 *
 * @param {object} opts
 * @param {string} opts.executablePath  absolute path of the program to start
 * @param {string[]} [opts.args]        its arguments
 * @param {string} [opts.cwd]           working directory (defaults to the exe's folder)
 * @param {number} [opts.waitMs]        how long to let it run before reporting (0 = do not wait)
 * @param {boolean} [opts.keepAlive]    leave the target running after this call returns
 * @param {boolean} [opts.visible]      reverse verification: launch on the user's desktop on purpose
 * @param {string} [opts.envPath]       extra PATH entries, ';'-separated (the target inherits them)
 * @param {number} [opts.timeoutMs]
 */
export function launchHidden(opts) {
  const {
    executablePath, args = [], cwd, waitMs = 0, keepAlive = false, visible = false,
    envPath, timeoutMs = (Number(waitMs) || 0) + 30000,
  } = opts

  if (!executablePath) return Promise.reject(new Error('launch needs executablePath'))

  const argv = ['launch', executablePath, cwd || path.dirname(executablePath), String(waitMs)]
  if (visible) argv.push('--visible')
  if (keepAlive) argv.push('--keep-alive')
  // --json 必须留在 `--` 之前。
  //
  // 它在 `--` 之后会被当成**目标程序**的参数转发过去：cmd /c 收到一个多余的
  // `--json` 就报错退出 1，文件不落盘，而返回体照样是完整 JSON（那是 agent
  // 自己的输出）。实测踩过一次：三条 `cmd /c echo > file` 全部 exit=1、
  // 文件不存在，而直接手工调 agent 把 --json 写在 `--` 前就正常落盘。
  argv.push('--json')
  argv.push('--')
  for (const a of args) argv.push(String(a))

  return new Promise((resolve, reject) => {
    // Resolve on the result line, not on the agent's exit.
    //
    // Measured problem this solves: a keepAlive launch asked for 500 ms answered at
    // 753 ms - correct and complete - but the 'close' event that a normal execFile
    // waits for did not fire until 4133 ms, when the 4 s target exited. The target
    // inherits the pipe write end, so EOF only comes when the target dies. Waiting for
    // it makes "start it, keep working" impossible again, just in a friendlier way.
    //
    // The agent writes exactly one JSON line and then exits, so the first complete line
    // is the answer. Anything after it is not ours to wait for.
    // envPath exists because the target inherits this process's environment, so
    // prepending a DLL folder here reaches the target without going through cmd.
    //
    // Why that matters: cmd.exe has its own quoting rules and does NOT understand the
    // \" escaping that CommandLineToArgvW callers use. A target launched as
    // ['/c', 'echo x > "C:\dir\file.txt"'] arrives at cmd as
    //   /c "echo x > \"C:\dir\file.txt\""
    // and cmd fails on the backslash-quote. Measured: every cmd /c command chain came
    // back exitCode=1 with nothing written. So do not route through cmd for the sake of
    // PATH - extend PATH here instead.
    const spawnEnv = envPath
      ? { ...process.env, PATH: String(envPath) + ';' + (process.env.PATH || '') }
      : process.env

    const child = spawn(AGENT, argv, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: spawnEnv,
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { child.kill() } catch {}
      settle(() => reject(new Error(`the launcher did not return within ${timeoutMs} ms`)))
    }, timeoutMs) : null

    function settle(fn) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      // Detach so a straggling pipe from the target cannot keep listeners alive.
      try { child.stdout.destroy() } catch {}
      try { child.stderr.destroy() } catch {}
      try { child.unref() } catch {}
      fn()
    }

    function takeResult() {
      const line = stdout.split('\n').map((s) => s.trim()).filter(Boolean).pop()
      if (!line) return false
      let parsed
      try { parsed = JSON.parse(line) } catch { return false }
      settle(() => {
        if (!parsed.ok) { reject(new Error(parsed.error || 'launch failed')); return }
        resolve(parsed)
      })
      return true
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d; takeResult() })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr += d })

    child.on('error', (e) => {
      settle(() => reject(new Error('could not run the launcher: ' + e.message)))
    })

    child.on('close', () => {
      // Reached without a parsable result: report why rather than hang.
      settle(() => {
        if (takeResult()) return
        const text = stdout.trim()
        if (!text) {
          reject(new Error('the launcher produced no output: ' + (stderr.trim() || 'no stderr')))
          return
        }
        reject(new Error('the launcher output was not JSON: ' + text.slice(0, 400)))
      })
    })
  })
}

/**
 * Is a process with this image name already running?
 *
 * The private desktop makes a *new* instance invisible, but it cannot stop an
 * already-running instance from answering the way single-instance apps do: the
 * second instance signals the first, and the first does restore + show + focus —
 * bringing a window to the user's face. That is the one path around the private
 * desktop, and it is not hypothetical: it is exactly why the Electron capture
 * route refuses to start a second instance.
 *
 * Returns [] when nothing matches. Only the image name is compared, because a path
 * check would miss the common case of the same app started from a different
 * working directory.
 */
export function runningByName(executablePath) {
  const base = path.basename(String(executablePath || '')).replace(/\.exe$/i, '')
  if (!base) return []
  try {
    // tasklist is present on every supported Windows and needs no native helper.
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8', windowsHide: true, timeout: 10000,
    })
    const hits = []
    for (const row of out.split(/\r?\n/)) {
      const cols = row.match(/"([^"]*)"/g)
      if (!cols || cols.length < 2) continue
      const name = cols[0].replace(/"/g, '')
      const pid = Number(cols[1].replace(/"/g, ''))
      if (name.replace(/\.exe$/i, '').toLowerCase() === base.toLowerCase() && pid > 0) {
        hits.push({ pid, name })
      }
    }
    return hits
  } catch {
    return []
  }
}

/** Does this machine have the native launcher? */
export function launchReady() {
  try {
    return { ok: true, agent: AGENT }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}
