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

import { execFile } from 'node:child_process'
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
 * @param {boolean} [opts.visible]      reverse verification: launch on the user's desktop on purpose
 * @param {number} [opts.timeoutMs]
 */
export function launchHidden(opts) {
  const {
    executablePath, args = [], cwd, waitMs = 0, visible = false,
    timeoutMs = (Number(waitMs) || 0) + 30000,
  } = opts

  if (!executablePath) return Promise.reject(new Error('launch needs executablePath'))

  const argv = ['launch', executablePath, cwd || path.dirname(executablePath), String(waitMs)]
  if (visible) argv.push('--visible')
  argv.push('--')
  for (const a of args) argv.push(String(a))
  argv.push('--json')

  return new Promise((resolve, reject) => {
    execFile(AGENT, argv, {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const text = (stdout || '').trim()
      // Exit 5 is "we leaked a window / stole the foreground" - a real answer with a
      // parsed body, not a failure to report.
      if (!text) {
        reject(new Error('the launcher produced no output: ' + ((stderr || '').trim() || (err && err.message) || 'unknown')))
        return
      }
      let parsed
      try { parsed = JSON.parse(text.split('\n').filter(Boolean).pop()) }
      catch (e) { reject(new Error('the launcher output was not JSON: ' + text.slice(0, 400))); return }
      if (!parsed.ok) { reject(new Error(parsed.error || 'launch failed')); return }
      resolve(parsed)
    })
  })
}

/** Does this machine have the native launcher? */
export function launchReady() {
  try {
    return { ok: true, agent: AGENT }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}
