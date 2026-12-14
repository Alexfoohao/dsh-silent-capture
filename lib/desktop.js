/**
 * Look at — and drive — a program that is already running on a private desktop.
 *
 * silent_launch already puts a program somewhere the user cannot see it. The
 * missing half was getting anything back out: the process lives, but the agent
 * that started it has no way to see what it drew. silent_screenshot_targets
 * cannot help — it enumerates the *user's* desktop, and the target is not there.
 *
 * So this module wraps the agent's `look` verb, which takes a pid, works out
 * which desktop that pid's windows are on, and reads back a real frame.
 *
 * Why this works without entering that desktop (measured 2026-12-14):
 *   from the user's desktop, OpenDesktopW(name) + EnumDesktopWindows gives that
 *   desktop's windows with correct rectangles, and PrintWindow with
 *   PW_RENDERFULLCONTENT returns a real picture — 640x420, 282 distinct colours,
 *   100% non-white, title bar and text intact. The capture side never visits the
 *   desktop and never shows a window of its own.
 *
 * Two traps that cost real time, both measured, both encoded here:
 *
 *  1. The desktop handle must stay open until the capture is finished. Reusing
 *     the snapshot helper (which closes the handle in its own finally) made
 *     PrintWindow return false twice, which reads as "this surface cannot be
 *     captured" — a wrong conclusion about the target instead of about us.
 *
 *  2. The canvas must be in *logical* pixels. A DPI-aware process asking for the
 *     rectangle gets 960x630 (physical, this machine is at 150%) while
 *     PrintWindow only paints 640x420 into the top-left corner, leaving the rest
 *     blank. Measured both ways: the same probe run DPI-unaware gets 640x420 for
 *     the same window, matching what PrintWindow paints exactly.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const AGENT = process.env.DSH_SILENT_CAPTURE_AGENT || path.join(HERE, '..', 'bin', 'silent-capture-agent.exe')

/** Run one agent verb and parse its single JSON line. */
function runAgent(argv, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(AGENT, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = timeoutMs > 0 ? setTimeout(() => {
      try { child.kill() } catch {}
      settle(() => reject(new Error(`the capture agent did not answer within ${timeoutMs} ms`)))
    }, timeoutMs) : null

    function settle(fn) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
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
        if (!parsed.ok) { reject(new Error(parsed.error || 'capture failed')); return }
        resolve(parsed)
      })
      return true
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d; takeResult() })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => settle(() => reject(new Error('could not run the capture agent: ' + e.message))))
    child.on('close', () => {
      settle(() => {
        if (takeResult()) return
        const text = stdout.trim()
        if (!text) { reject(new Error('the capture agent produced no output: ' + (stderr.trim() || 'no stderr'))); return }
        reject(new Error('the capture agent output was not JSON: ' + text.slice(0, 400)))
      })
    })
  })
}

/** sha256 of a file, first 16 hex chars — same fingerprint shape the other routes report. */
function digest(file) {
  try {
    const buf = fs.readFileSync(file)
    return {
      bytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
    }
  } catch {
    return { bytes: 0, sha256: '' }
  }
}

/**
 * Capture a window belonging to a process that is already running on a private desktop.
 *
 * @param {object} opts
 * @param {number} opts.pid         the target process
 * @param {string} opts.outDir      where to write the PNG
 * @param {number} [opts.window]    a specific hwnd, when the pid owns several windows
 * @param {boolean} [opts.all]      capture every candidate instead of the largest
 * @param {number} [opts.timeoutMs]
 */
export async function lookAt(opts) {
  const { pid, outDir, window: hwnd, all = false, timeoutMs = 60000 } = opts
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) throw new Error('look needs a process id')
  if (!outDir) throw new Error('look needs an output directory')

  const argv = ['look', String(pid), outDir]
  if (Number(hwnd) > 0) argv.push('--window', String(hwnd))
  if (all) argv.push('--all')

  const res = await runAgent(argv, { timeoutMs })

  const images = (res.images || []).map((im) => {
    const d = digest(im.file)
    return {
      file: im.file,
      width: Number(im.w) || 0,
      height: Number(im.h) || 0,
      bytes: d.bytes,
      sha256: d.sha256,
      hwnd: Number(im.hwnd) || 0,
      pid: Number(im.pid) || 0,
      title: im.title || '',
      class: im.class || '',
      printFlag: Number(im.printFlag) || 0,
      // The rectangle the desktop reported, before the logical-pixel correction.
      // Kept separate so a size disagreement is visible instead of hidden.
      rectWidth: Number(im.rectW) || 0,
      rectHeight: Number(im.rectH) || 0,
    }
  })

  return {
    ok: true,
    pid: Number(res.pid) || 0,
    desktop: res.desktop || '',
    inputDesktop: res.inputDesktop || '',
    windowsOnDesktop: Number(res.windowsOnDesktop) || 0,
    candidates: Number(res.candidates) || 0,
    captured: Number(res.captured) || 0,
    images,
  }
}

/** Is the native agent present? Same shape as launchReady. */
export function desktopReady() {
  return fs.existsSync(AGENT) ? { ok: true, agent: AGENT } : { ok: false, reason: 'native agent not found: ' + AGENT }
}
