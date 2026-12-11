// silent_launch çš„å®ˆé—¨æµ‹è¯•ã€‚
//
// è¿™ä¸€å¥—å®ˆçš„æ˜¯æ’ä»¶ç¬¬ä¸€ç‰ˆæ¼æ‰çš„é‚£ä¸€åŠï¼šæŠ“å›¾é‚£ä¸€åˆ»ä¸æŠ¢å‰å°ï¼Œä½† Agent æŠŠç›®æ ‡è½¯ä»¶
// åå¤èµ·èµ·æ¥æ—¶çª—å£ç…§æ ·å¼¹ã€‚æ‰€ä»¥æµ‹çš„ä¸æ˜¯ã€Œèƒ½ä¸èƒ½å‡ºå›¾ã€ï¼Œè€Œæ˜¯ã€Œå¯åŠ¨è¿™ä¸ªåŠ¨ä½œæœ‰æ²¡æœ‰
// è®©ç”¨æˆ·çœ‹è§ä¸œè¥¿ã€ã€‚
//
// çœŸçš„ä¼šèµ·è¿›ç¨‹ï¼Œæ‰€ä»¥æ¯ä¸ªç”¨ä¾‹éƒ½å¾ˆçŸ­ã€éƒ½å¸¦ waitMs ä¸Šé™ï¼Œå¹¶åœ¨ finally é‡Œç¡®è®¤æ²¡æœ‰æ®‹ç•™ã€‚

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const AGENT = path.join(ROOT, 'bin', 'silent-capture-agent.exe')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')

const { launchHidden, launchReady } = await import('file:///' + path.join(ROOT, 'lib', 'launch.js').replace(/\\/g, '/'))

const haveAgent = launchReady().ok && existsSync(AGENT) && existsSync(FIXTURE)

// ä¸€ä¸ªçª—å£ç¨‹åºä¸ç•™åœ¨å±å¹•ä¸Šçš„æœ€å¼ºåˆ¤æ®ï¼šå¯è§çª—å£é›†åˆé‡Œæ²¡æœ‰å®ƒã€‚
// åªçœ‹ before/after çš„æ•°é‡ä¸å¤Ÿ â€”â€” åˆ«çš„ç¨‹åºè‡ªå·±ä¹Ÿä¼šå¼€å…³çª—å£ã€‚
function visibleWindows() {
  try {
    const out = execFileSync(AGENT, ['top', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    return JSON.parse(out.trim().split('\n').filter(Boolean).pop())
  } catch { return null }
}

test('ç§å¯†æ¡Œé¢å¯åŠ¨ï¼šçª—å£ä¸å‡ºç°åœ¨ç”¨æˆ·å±å¹•ä¸Š', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const before = visibleWindows()
  assert.ok(before, 'éœ€è¦ agent top æ‰èƒ½åˆ¤å¯è§çª—å£')

  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['ç§å¯†æ¡Œé¢ç”¨ä¾‹'],
    waitMs: 1200,
  })

  assert.equal(r.privateDesktop, true, 'é»˜è®¤å¿…é¡»æ˜¯ç§å¯†æ¡Œé¢')
  assert.equal(r.addedOnScreen, 0, 'ç§å¯†æ¡Œé¢ä¸Šä¸è®¸æœ‰çª—å£å‡ºç°åœ¨ç”¨æˆ·å±å¹•ä¸Š')
  assert.equal(r.stoleForeground, false, 'ç§å¯†æ¡Œé¢ä¸Šä¸å¯èƒ½æŠ¢åˆ°å‰å°')
  assert.ok(r.desktop && r.desktop !== 'Default', 'æ¡Œé¢åè¦å¦‚å®æŠ¥å‡ºæ¥ï¼Œä¾¿äºäº‹åæ ¸å¯¹')
  assert.equal(r.jobObject, true, 'æ•´æ£µè¿›ç¨‹æ ‘å¿…é¡»è¿› kill-on-close jobï¼Œå¦åˆ™ä¼šç•™å­¤å„¿')

  // ç”¨ç‹¬ç«‹å¿«ç…§å¤æ ¸ï¼Œä¸ä¿¡å·¥å…·è‡ªå·±çš„è®¡æ•°
  const after = visibleWindows()
  if (after) {
    const beforeIds = new Set((before.windows || []).map((w) => w.hwnd))
    const leaked = (after.windows || []).filter((w) => !beforeIds.has(w.hwnd) && w.pid === r.pid)
    assert.equal(leaked.length, 0, 'å¿«ç…§é‡Œä¹Ÿä¸è®¸å‡ºç°æˆ‘æ–¹ pid çš„æ–°çª—å£')
  }
})

test('åå‘éªŒè¯ï¼šæ•…æ„å¯è§å¯åŠ¨å¿…é¡»è¢«æŠ“åˆ°', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // è¿™æ¡ç”¨ä¾‹å­˜åœ¨çš„æ„ä¹‰ï¼šè¯æ˜ä¸Šé¢é‚£æ¡ã€Œ0 ä¸ªçª—å£ã€ä¸æ˜¯æ°¸è¿œè¿”å› 0ã€‚
  // æ•…æ„æŠŠçª—å£æ”¾åˆ°ç”¨æˆ·æ¡Œé¢ä¸Šï¼Œæ£€æµ‹å¿…é¡»æŠ¥å‡º 1 ä¸ªã€‚
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['åå‘éªŒè¯ç”¨ä¾‹'],
    waitMs: 1500,
    visible: true,
  })

  assert.equal(r.privateDesktop, false, 'visible æ¨¡å¼èµ°çš„å¿…é¡»æ˜¯ç”¨æˆ·æ¡Œé¢')
  assert.equal(r.addedOnScreen, 1, 'æ•…æ„å¯è§å¯åŠ¨å¿…é¡»æŠ“åˆ° 1 ä¸ªçª—å£ï¼Œå¦åˆ™æ£€æµ‹æœ¬èº«ä¸å¯ä¿¡')
  assert.equal(r.addedWindows.length, 1)
  assert.equal(r.addedWindows[0].pid, r.pid, 'æŠ“åˆ°çš„å¿…é¡»æ˜¯æˆ‘ä»¬çš„è¿›ç¨‹ï¼Œä¸æ˜¯ç¢°å·§è·¯è¿‡çš„åˆ«çš„ç¨‹åº')
  assert.match(r.verdict, /æ£€æµ‹æœ‰æ•ˆ/)
})

test('å½’å› åªç®—æˆ‘æ–¹è¿›ç¨‹æ ‘ï¼šåˆ«çš„æ–°çª—å£ä¸ç®—åœ¨æˆ‘å¤´ä¸Š', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // å®æµ‹è¸©è¿‡ï¼šè·‘ç”¨ä¾‹æ—¶æœç‹—è¾“å…¥æ³•è‡ªå·±å¼¹äº†ä¸ªçª—å£ï¼Œæœ´ç´ çš„ before/after å·®åˆ†æŠŠå®ƒ
  // ç®—æˆäº†æˆ‘æ–¹æ³„æ¼ã€‚å½’å› å¿…é¡»æ²¿ ParentProcessId è¿½æº¯ï¼Œè€Œä¸æ˜¯ã€Œæ–°å‡ºç°çš„éƒ½ç®—æˆ‘çš„ã€ã€‚
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['å½’å› ç”¨ä¾‹'],
    waitMs: 1000,
  })
  for (const w of r.addedWindows) {
    assert.equal(w.pid, r.pid, `æŠ“åˆ°çš„çª—å£ pid ${w.pid} ä¸å±äºæœ¬æ¬¡å¯åŠ¨çš„ ${r.pid}`)
  }
})

test('launch å‘½ä»¤å¿…é¡»å­˜åœ¨ä¸”èƒ½è¢«è®¤å‡ºæ¥', { skip: !haveAgent && 'no native launcher here' }, () => {
  // è¿™æ¡æ˜¯å›å½’é’‰ï¼šç¬¬ä¸€ç‰ˆæ–‡æ¡£é‡Œå†™ç€ "launch ... move its window off-screen at
  // first frame"ï¼Œswitch é‡Œå´ä»æ¥æ²¡æœ‰è¿™ä¸ª case â€”â€” èƒ½åŠ›å†™åœ¨æ³¨é‡Šé‡Œã€ä»æ²¡å®ç°è¿‡ã€‚
  // æ‰€ä»¥è¿™é‡Œä¸åªè¦æ±‚ agent è·‘å¾—èµ·æ¥ï¼Œè¿˜è¦æ±‚ usage é‡Œç‚¹å launchã€‚
  let usage = ''
  try {
    execFileSync(AGENT, [], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    usage = String(e.stderr || '') + String(e.stdout || '')
  }
  assert.match(usage, /usage:/, 'æ²¡æ‹¿åˆ° usage è¯´æ˜ agent æœ¬èº«è·‘ä¸èµ·æ¥')
  assert.match(usage, /\blaunch\b/, 'usage é‡Œæ²¡æœ‰ launchï¼šæ–‡æ¡£å†™äº†èƒ½åŠ›ã€å‘½ä»¤æ²¡å®ç°ï¼Œæ­£æ˜¯è¦é˜²çš„é‚£ç§å‡åŠŸèƒ½')

  const launchUsage = (() => {
    try {
      return execFileSync(AGENT, ['launch'], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return String(e.stderr || '') + String(e.stdout || '')
    }
  })()
  assert.match(launchUsage, /launch <exe>/, 'launch è‡ªå·±çš„ç”¨æ³•è¦æ‰“å‡ºæ¥ï¼Œè¯´æ˜è¿™ä¸ª case çœŸçš„è¿›å»äº†')
})

// ---- keepAlive ------------------------------------------------------------
//
// ÊØµÄÊÇ 2026-12-11 ´ó·ÊÓãÊµ²â³öÀ´µÄÄÇ¸öÕæÈ±Ïİ£ºµ÷ÓÃ·µ»Ø¼´É±¡£
// Ô­ÊµÏÖÎŞÌõ¼ş CloseAll£¬job ´ø JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE£¬
// ¹Ø¾ä±ú¾ÍµØÖÕÖ¹Õû¿ÃÊ÷¡£Êµ²â£ºÃ¿ 200ms ÂäÅÌµÄÌ½ÕëÔÚ waitMs=0/1500/3000
// Èıµµ¶¼Ç¡ºÃÍ£ÔÚ waitMs ¡ª¡ª ¡¸ÏÈÆğ dev server ÔÙ×¥Í¼¡¹¸ù±¾²»¿ÉÄÜ³ÉÁ¢¡£
//
// µÚ¶ş¸ö¿ÓÊÇĞŞ keepAlive Ê±×²³öÀ´µÄ£ºÄ¿±ê¼Ì³ĞÁË stdout ¹ÜµÀ£¬Node µÈ²»µ½ EOF¡£
// Êµ²âÇëÇó 500ms µÄµ÷ÓÃÍÏµ½ 6162ms ²Å·µ»Ø£¬ÄÇÊ± 6 ÃëµÄÄ¿±êÒÑ¾­×Ô¼ºÍËÁË£¬
// ÓÚÊÇ¡¸¸ÕÆğ³É¹¦µÄ½ø³Ì¡¹±»±¨³É stillRunning:false¡£ËùÒÔÕâÌõÓÃÀıÍ¬Ê±¿¨Ê±³¤¡£

test('keepAlive£ºµ÷ÓÃ·µ»ØºóÄ¿±êÈÔÔÚÔËĞĞ£¬ÇÒµ÷ÓÃ²»±»¹ÜµÀÍÏ×¡', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const log = path.join(os.tmpdir(), `sc-keepalive-${process.pid}-${Date.now()}.log`)
  const child = path.join(os.tmpdir(), `sc-keepalive-${process.pid}-${Date.now()}.mjs`)
  const logLit = JSON.stringify(log)

  // ×Ó½ø³ÌÃ¿ 150ms ¼ÇÒ»´ÎĞÄÌø£¬2.5 Ãëºó×Ô¼ºÍË³ö¡£
  fs.writeFileSync(child, [
    "import fs from 'node:fs'",
    'let n = 0',
    `const t = setInterval(() => { n++; fs.appendFileSync(${logLit}, 'tick ' + n + '\\n') }, 150)`,
    `setTimeout(() => { clearInterval(t); fs.appendFileSync(${logLit}, 'END ' + n + '\\n') }, 2500)`,
  ].join('\n'), 'utf8')

  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

  try {
    // Ö»Òª 300ms£¬Ä¿±ê»á»î 2.5s£ºµ÷ÓÃ±ØĞëºÜ¿ì»ØÀ´£¬Ä¿±ê±ØĞë»¹ÔÚĞ´¡£
    const t0 = Date.now()
    const r = await launchHidden({
      executablePath: process.execPath,
      args: [child],
      waitMs: 300,
      keepAlive: true,
    })
    const callMs = Date.now() - t0

    assert.equal(r.keepAlive, true, '·µ»ØÌåÒªËµÇåÕâ´ÎÊÇ keepAlive')
    assert.equal(r.privateDesktop, true, 'keepAlive Ò²±ØĞëÊÇË½ÃÜ×ÀÃæ')
    assert.equal(r.addedOnScreen, 0, 'keepAlive Ò²²»ĞíÓĞ´°¿Ú½øÓÃ»§ÆÁÄ»')
    assert.equal(r.stoleForeground, false, 'keepAlive Ò²²»ĞíÇÀÇ°Ì¨')

    // Ê±³¤ÊØÃÅ£ºÄ¿±ê»î 2.5s£¬Èô¹ÜµÀÃ»¶Ï¿ª£¬ÕâÀï»áµÈÂú 2.5s¡£
    assert.ok(callMs < 1800, `µ÷ÓÃ±»ÍÏ×¡ÁË ${callMs}ms ¡ª¡ª Ä¿±êÈÔÕ¼×Å stdout ¹ÜµÀ£¬µ÷ÓÃ·½»áÒÔÎªËüÒÑ¾­ËÀÁË`)

    assert.equal(r.stillRunning, true, 'keepAlive ÆğµÄÄ¿±êÔÚµ÷ÓÃ·µ»ØÊ±Ó¦ÈÔÔÚÔËĞĞ')
    assert.equal(r.timedOut, false, 'keepAlive ÏÂ waitMs µ½µã²»ÊÇ³¬Ê±')

    const atReturn = lines().length
    await sleep(900)
    const later = lines().length
    assert.ok(later > atReturn, `·µ»ØºóÓÖ¹ıÁË 900ms£¬ĞÄÌøÃ»ÓĞÔö¼Ó£¨${atReturn} -> ${later}£©£º½ø³ÌÆäÊµÒÑ±»ÖÕÖ¹`)
  } finally {
    try { fs.unlinkSync(child) } catch {}
    try { fs.unlinkSync(log) } catch {}
  }
})

test('keepAlive ¹Ø±ÕÊ±£ºÄ¿±êËæµ÷ÓÃ½áÊø£¬²»Áô¹Â¶ù', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // Ä¬ÈÏĞĞÎª²»ÄÜ±» keepAlive µÄ¸Ä¶¯´øÆ«£º²»´« keepAlive ¾ÍÊÇ¡¸ÓÃÍê¼´Í£¡¹¡£
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['Ä¬ÈÏ¼´Í£ÓÃÀı'],
    waitMs: 600,
  })
  assert.equal(r.keepAlive, false)
  assert.equal(r.stillRunning, false, 'Ã»ÓĞ keepAlive Ê±²»¸ÃÉù³ÆÄ¿±ê»¹»î×Å')
  assert.equal(r.addedOnScreen, 0)
})

// ---- already-running ÊØÎÀ ------------------------------------------------
//
// Ë½ÃÜ×ÀÃæ²ØµÃ×¡¡¸ĞÂÆğµÄÄÇ¸ö¡¹£¬²Ø²»×¡¡¸ÒÑ¾­ÔÚÅÜµÄÄÇ¸ö¡¹£ºµ¥ÀıÓ¦ÓÃÊÕµ½µÚ¶ş´Î
// Æô¶¯»áÈ¥ restore + show + focus ÓÃ»§ÊÖÀïÄÇ·İ£¬´°¿ÚÖ±½Ó¶¥µ½ÓÃ»§ÃæÇ°¡£
// ÕâÊÇÎ¨Ò»ÄÜÈÆ¹ıË½ÃÜ×ÀÃæÍµÇ°Ì¨µÄÂ·¾¶£¬ËùÒÔ±ØĞëÔÚ spawn Ö®Ç°¾ÍÀ¹¡£

test('already-running ÊØÎÀÄÜÈÏ³öÍ¬¾µÏñÃû½ø³Ì', async () => {
  const { runningByName } = await import('file:///' + path.join(ROOT, 'lib', 'launch.js').replace(/\\/g, '/'))

  // ¸ºÀı£º²»´æÔÚµÄ³ÌĞò±ØĞë»Ø¿ÕÊı×é£¬·ñÔòÊØÎÀ»áÀ¹×¡Ò»ÇĞ
  assert.deepEqual(runningByName('C:/definitely/not/here-xyzzy.exe'), [],
    '²»´æÔÚµÄ³ÌĞò²»¸Ã±»ÅĞ³É¡¸ÒÑÔÚÔËĞĞ¡¹£¬·ñÔòÕâ¸öÊØÎÀ»á°ÑËùÓĞÆô¶¯¶¼¾Üµô')

  // ÕıÀı£º±¾½ø³Ì×Ô¼ºÒ»¶¨ÔÚÔËĞĞ
  const self = runningByName(process.execPath)
  assert.ok(self.length > 0, 'ÈÏ²»³öÕıÔÚÔËĞĞµÄ node£ºÊØÎÀµÈÓÚÃ»×°')
  assert.ok(self.some((p) => p.pid === process.pid), 'ÖÁÉÙÒªÈÏ³öµ±Ç°½ø³Ì×Ô¼ºµÄ pid')
})

// ---- Ë½ÃÜ×ÀÃæµÄ´°¿Ú¿É¼ûĞÔ£¨P0-2 ¶ÏÁ´£©--------------------------------------
//
// silent_launch °ÑÄ¿±ê·ÅÔÚË½ÃÜ×ÀÃæ£¬µ«Ã¶¾Ù´°¿ÚÒ»Ö±ÓÃ EnumWindows£¬ÄÇÖ»×ßµ÷ÓÃ
// Ïß³Ì×Ô¼ºËùÔÚ×ÀÃæ ¡ª¡ª ÓÚÊÇ¡¸Æğ ¡ú ÕÒ ¡ú ×¥¡¹¶ÏÔÚÖĞ¼ä£ºÄ¿±êÃ÷Ã÷ÔÚÅÜ£¬targets
// È´Ò»¸ö´°¿Ú¶¼¿´²»µ½¡£Õâ±ßÊØµÄÊÇ²¹ÉÏ EnumDesktopWindows Ö®ºóÄÇ°ë±ß¡£
//
// Êµ²â£¨2026-12-11£©£º
//   °´×ÀÃæÃûÃ¶¾Ù ¡ú ok=true count=3£¬ÆäÖĞÎÒ·½Ö÷´° 960x630 title="ÆğÕÒ×¥Á´Â·"
//   ÓÃ»§×ÀÃæ     ¡ú count=40£¬ÆäÖĞÎÒ·½ pid µÄ 0 ¸ö
//   ½ø³ÌÍË³öºó   ¡ú available=false£¨×ÀÃæËæ´´½¨ÕßÏûÊ§£©

test('°´×ÀÃæÃûÄÜÃ¶¾Ùµ½Ë½ÃÜ×ÀÃæÉÏµÄ´°¿Ú£¬ÇÒÓÃ»§×ÀÃæÉÏÃ»ÓĞËü', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const ev = await import('file:///' + path.join(ROOT, 'lib', 'evidence.js').replace(/\\/g, '/'))
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['×ÀÃæ¿É¼ûĞÔÓÃÀı'],
    waitMs: 1800,
    keepAlive: true,
  })
  try {
    await sleep(250)

    const priv = ev.snapshotWindows(r.desktop)
    assert.equal(priv.available, true, `Ë½ÃÜ×ÀÃæ ${r.desktop} Ó¦¸Ã´òµÃ¿ª£¬·ñÔòÕâ¸ö¹¦ÄÜµÈÓÚÃ»×ö`)
    const mine = (priv.windows || []).filter((w) => w.pid === r.pid)
    assert.ok(mine.length > 0, 'Ë½ÃÜ×ÀÃæÉÏÕÒ²»µ½ÎÒ·½´°¿Ú£ºÆğ ¡ú ÕÒ ÕâÌõÁ´ÓÖ¶ÏÁË')

    // ÓÃ»§×ÀÃæ±ØĞëÃ»ÓĞËü ¡ª¡ª ÕâÁ½ÌõÒªÍ¬Ê±³ÉÁ¢²ÅËã¡¸¿´µÃ¼û×Ô¼º¡¢¿´²»¼ûÓÃ»§¡¹
    const def = ev.snapshotWindows()
    const leaked = (def.windows || []).filter((w) => w.pid === r.pid)
    assert.equal(leaked.length, 0, 'ÎÒ·½´°¿Ú³öÏÖÔÚÓÃ»§×ÀÃæÉÏ£¬ÕâÊÇĞ¹Â©')
  } finally {
    try { process.kill(r.pid) } catch {}
    await sleep(400)
  }

  // ×ÀÃæËæ´´½¨ÕßÒ»ÆğÏûÊ§£º½ø³ÌÃ»ÁË»¹´òµÃ¿ª£¬ËµÃ÷ÓĞ²ĞÁô×ÀÃæ
  const gone = ev.snapshotWindows(r.desktop)
  assert.equal(gone.available, false, '½ø³ÌÍË³öºóË½ÃÜ×ÀÃæÓ¦µ±ÏûÊ§')
})

test('²»´æÔÚµÄ×ÀÃæÃû£ºÈçÊµ±¨´ò²»¿ª£¬²»Ëµ³É¡¸Ã»ÓĞ´°¿Ú¡¹', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const ev = await import('file:///' + path.join(ROOT, 'lib', 'evidence.js').replace(/\\/g, '/'))
  const bad = ev.snapshotWindows('NoSuchDesktopDefinitely_xyzzy')
  assert.equal(bad.available, false, '´ò²»¿ªµÄ×ÀÃæ²»ÄÜ±¨³É available=true')
  assert.ok(bad.error && bad.error.length > 0, '±ØĞë¸ø³öÔ­Òò£¬·ñÔòµ÷ÓÃ·½·Ö²»Çå¡¸¿Õ¡¹ºÍ¡¸¿´²»ÁË¡¹')
})
