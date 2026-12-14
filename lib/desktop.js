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

// ---------------------------------------------------------------------------
// Sessions: one desktop that outlives a single call.
//
// launch is "one call, one desktop": the target lives and dies with it. That is
// enough to see what a single program draws, and not enough to build anything
// that takes several steps — start a server, then run something against it, then
// look at the result, then collect everything as a unit.
//
// start / run / stop / list turn that around. The desktop gets a name, a holder
// process keeps its handle open, and the job object gets a name too so a later
// call can put another program into the same tree. A per-call desktop cannot be
// addressed again by definition; a named one can.
//
// Everything here is a thin pass-through to the agent's own verbs. The point of
// keeping it thin: the native side already has to report the foreground
// self-check on every call, and re-deriving that in JS would give two answers
// that can disagree.
// ---------------------------------------------------------------------------

/** Create a desktop that stays alive until stopSession. */
export async function startSession(opts = {}) {
  const { label = '', timeoutMs = 60000 } = opts
  const argv = ['start']
  if (label) argv.push(String(label))
  const res = await runAgent(argv, { timeoutMs })
  return {
    ok: true,
    desktop: res.desktop || '',
    jobName: res.jobName || '',
    holderPid: Number(res.holderPid) || 0,
    label: res.label || '',
    // Proof the handover actually happened: our own handle is closed by the time
    // this returns, so a live desktop can only be the holder's doing.
    desktopReady: Boolean(res.desktopReady),
    desktopsBefore: Number(res.desktopsBefore) || 0,
    desktopsAfter: Number(res.desktopsAfter) || 0,
    selfCheck: selfCheckOf(res),
  }
}

/**
 * Put another program on an existing session desktop, inside the same job tree.
 *
 * `stillRunning` is the field worth reading: a program that dies the moment this
 * returns means the job lost its last handle, and nothing will work afterwards.
 */
export async function runOnDesktop(opts = {}) {
  const { desktop, exe, args = [], workDir = '', timeoutMs = 60000 } = opts
  if (!desktop) throw new Error('run needs a desktop name from startSession')
  if (!exe) throw new Error('run needs an executable path')

  const argv = ['run', String(desktop), String(exe), workDir || require_workdir_default(exe)]
  if (args.length) { argv.push('--'); for (const a of args) argv.push(String(a)) }
  const res = await runAgent(argv, { timeoutMs })

  return {
    ok: true,
    pid: Number(res.pid) || 0,
    desktop: res.desktop || '',
    jobName: res.jobName || '',
    commandLine: res.commandLine || '',
    // Empty means the process really is inside the job. Anything else is a
    // warning that stop will have to find it by window instead — reported, not
    // swallowed.
    jobWarning: res.jobWarning || '',
    stillRunning: Boolean(res.stillRunning),
    addedWindows: (res.addedWindows || []).map((w) => ({
      hwnd: Number(w.hwnd) || 0,
      pid: Number(w.pid) || 0,
      proc: w.proc || '',
      title: w.title || '',
    })),
    selfCheck: selfCheckOf(res),
  }
}

/** Tear a session down: job tree, then any window left on that desktop, then the desktop itself. */
export async function stopSession(opts = {}) {
  const { desktop, timeoutMs = 60000 } = opts
  if (!desktop) throw new Error('stop needs a desktop name')
  const res = await runAgent(['stop', String(desktop)], { timeoutMs })
  return {
    ok: true,
    desktop: res.desktop || '',
    jobName: res.jobName || '',
    jobTerminated: Boolean(res.jobTerminated),
    jobProcessesKilled: Number(res.jobProcessesKilled) || 0,
    extraPidsKilled: Number(res.extraPidsKilled) || 0,
    extraPids: (res.extraPids || []).map(Number),
    // The one field to trust: the desktop was re-enumerated after the teardown,
    // not assumed gone because we asked it to go.
    desktopGone: Boolean(res.desktopGone),
    note: res.note || '',
  }
}

/** What sessions exist right now, and whether each one is actually still up. */
export async function listSessions(opts = {}) {
  const { timeoutMs = 30000 } = opts
  const res = await runAgent(['list'], { timeoutMs })
  return {
    ok: true,
    sessions: Number(res.sessions) || 0,
    alive: Number(res.alive) || 0,
    root: res.root || '',
    desktops: (res.desktops || []).map((d) => ({
      desktop: d.desktop || '',
      label: d.label || '',
      jobName: d.jobName || '',
      holderPid: Number(d.holderPid) || 0,
      holderAlive: Boolean(d.holderAlive),
      desktopExists: Boolean(d.desktopExists),
      // -1 means the job object itself is gone, which is not the same as "no
      // processes in it" (0). Conflating them hides a dead session.
      jobProcesses: Number.isFinite(d.jobProcesses) ? Number(d.jobProcesses) : -1,
      createdUtc: d.createdUtc || '',
    })),
  }
}

/**
 * A program with no workdir of its own: use its own folder.
 *
 * Passing "" to CreateProcess means "inherit mine", which silently runs the
 * target somewhere unexpected — a relative-path bug that only shows up later.
 */
function require_workdir_default(exe) {
  try { return path.dirname(exe) } catch { return '' }
}

/**
 * The foreground self-check every call reports, pulled out in one shape.
 *
 * Kept identical across launch and run so a caller can compare two runs without
 * remembering which verb reports which field name.
 */
function selfCheckOf(res) {
  return {
    windowsBefore: Number(res.windowsBefore) || 0,
    windowsAfter: Number(res.windowsAfter) || 0,
    // Our own windows that appeared on the user's screen. Must be 0: the whole
    // point is that nothing of ours lands there.
    addedOnScreen: Number(res.addedOnScreen) || 0,
    fgBeforePid: Number(res.fgBeforePid) || 0,
    fgBeforeName: res.fgBeforeName || '',
    fgAfterPid: Number(res.fgAfterPid) || 0,
    fgAfterName: res.fgAfterName || '',
    stoleForeground: Boolean(res.stoleForeground),
    inputDesktop: res.inputDesktop || '',
    verdict: res.verdict || '',
  }
}
