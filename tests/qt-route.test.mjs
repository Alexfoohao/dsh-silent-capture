// qt 路线的真实缺陷回归测试。
//
// 下面几条都是 2026-12-07 实测踩出来的，不是假想：
//
//   1. 目标一个图都没出时，插件把出图目录里**已有的旧 png** 当成本轮结果返回了。
//      现场是目标那次构建后自身抓图坏了，插件却交回一张更早的旧网页图，
//      哈希一比对就是旧图 —— 等于凭空编造了一次成功的抓图。这比报错严重得多：
//      报错能让人去查，假图会让人以为一切正常。
//   2. `--grab-prefix` 的值不带结尾分隔符时，目标会把文件名拼到**父目录**去。
//      目标就是纯字符串拼接：传 `...\.shots` 得到 `...\.shotsmain.png`。
//      插件在 `.shots` 里找不到图，就报「目标没出图」，把责任推给了目标。
//      实测对照：同一个目标，只把参数补成 `...\.shots\` 就正常出图。
//   3. qt 路线依赖 scripts/qt.ps1，PowerShell 5.1 没有 BOM 时按 ANSI 读，
//      中文注释乱码会弄坏 Add-Type 内联 C#，整条路线起不来。
//   4. package.json 带 BOM 会让宿主 JSON 解析失败，插件变 availability:"missing"，
//      工具从会话里静默消失（重启后必现，且不报任何能指向 BOM 的错误）。
//
// 默认只跑不启任何进程的部分。真正启一个假目标来验「旧图不顶替」的端到端那条
// 需要起进程（会短暂出现窗口，虽被挪到屏幕外但仍有扰动可能），
// 因此挂在 SC_QT_E2E=1 后面，与反向验证同一个口径：必须显式开启。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require_ = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const QT_PS1 = path.join(ROOT, 'scripts', 'qt.ps1')
const PKG = path.join(ROOT, 'package.json')
const INDEX = path.join(ROOT, 'index.js')

function headBytes(file, n) {
  return [...readFileSync(file).subarray(0, n)]
}

/**
 * 把 index.js 里的三个纯函数抠出来单独跑。
 *
 * 为什么要这么绕：index.js 是 Cordis 插件入口，import 它会拉宿主依赖。
 * 而 normalizeGrabArgs 是纯字符串处理，值得被独立钉住 —— 这条 bug
 * 就是「差一个反斜杠」级别的，必须逐个写法验到。
 */
function loadNormalizer() {
  const src = readFileSync(INDEX, 'utf8')
  const grab = (re) => {
    const m = src.match(re)
    assert.ok(m, `index.js no longer defines ${re}`)
    return m[0]
  }
  const body = [
    grab(/function normalizeGrabArgs[\s\S]*?\n}\n/),
    grab(/function unquote[\s\S]*?\n}\n/),
    grab(/function ensureTrailingSep[\s\S]*?\n}\n/),
  ].join('\n')
  const fn = new Function(`${body}\nreturn { normalizeGrabArgs, ensureTrailingSep }`)
  return fn()
}

test('qt.ps1 必须带 UTF-8 BOM', () => {
  assert.equal(existsSync(QT_PS1), true, `missing ${QT_PS1}`)
  assert.deepEqual(
    headBytes(QT_PS1, 3), [0xEF, 0xBB, 0xBF],
    'qt.ps1 must start with a UTF-8 BOM: PowerShell 5.1 reads a BOM-less .ps1 as ANSI, '
    + 'the Chinese comments turn into mojibake, and that breaks the inlined C# in Add-Type',
  )
})

test('package.json 不许带 BOM，且必须能解析', () => {
  assert.notDeepEqual(
    headBytes(PKG, 3), [0xEF, 0xBB, 0xBF],
    'package.json must not start with a BOM: the host reports availability:"missing" '
    + 'and the tool silently disappears from the session',
  )
  const parsed = JSON.parse(readFileSync(PKG, 'utf8'))
  assert.equal(parsed.name, 'dsh-silent-capture')
})

// ─── 缺陷 2：抓图目录必须以分隔符结尾 ──────────────────────────────────────
test('目录型抓图参数会被补上结尾分隔符', () => {
  const { normalizeGrabArgs } = loadNormalizer()

  // 一种常见写法：抓图开关 + 目录型前缀，前缀不带结尾反斜杠
  const got = normalizeGrabArgs('--grab-preview --state idle --grab-prefix H:\\out\\.shots --grab-no-focus')
  assert.equal(
    got,
    '--grab-preview --state idle --grab-prefix H:\\out\\.shots\\ --grab-no-focus',
    'a directory prefix must end with a separator, otherwise the target concatenates '
    + 'the file name onto the parent directory',
  )
})

test('已经带分隔符的不会被重复补', () => {
  const { normalizeGrabArgs } = loadNormalizer()
  for (const raw of [
    '--grab-prefix H:\\out\\.shots\\ --grab-no-focus',
    '--grab-prefix H:/out/.shots/ --grab-no-focus',
  ]) {
    const got = normalizeGrabArgs(raw)
    assert.equal(got, raw, `already-terminated path must stay untouched: ${raw}`)
  }
})

test('等号写法与引号写法同样被处理', () => {
  const { normalizeGrabArgs } = loadNormalizer()

  assert.equal(
    normalizeGrabArgs('--grab-prefix=C:/out/.shots --x'),
    '--grab-prefix=C:/out/.shots\\ --x',
  )
  assert.equal(
    normalizeGrabArgs('--grab-prefix="C:/out/.shots" --x'),
    '--grab-prefix="C:/out/.shots\\" --x',
  )
  // 带空格的引号路径
  assert.equal(
    normalizeGrabArgs('--grab-prefix "C:/my out/.shots" --x'),
    '--grab-prefix "C:/my out/.shots\\" --x',
  )
})

test('看起来像文件前缀的不补分隔符', () => {
  const { normalizeGrabArgs } = loadNormalizer()
  const raw = '--out C:\\out\\shot- --x'
  assert.equal(
    normalizeGrabArgs(raw), raw,
    'a value ending in a filename fragment must be left alone: the caller meant a prefix',
  )
  assert.equal(normalizeGrabArgs('--out C:\\out\\shot.png --x'), '--out C:\\out\\shot.png --x')
})

test('index.js 的 qt 分支确实先规范化再传给目标', () => {
  const src = readFileSync(INDEX, 'utf8')
  const at = src.indexOf("route === 'qt'")
  assert.ok(at > 0, 'index.js must have a qt branch')
  const block = src.slice(at, at + 1200)
  const norm = block.indexOf('const grabArgs = normalizeGrabArgs(')
  const call = block.indexOf('await captureQt(')
  assert.ok(norm > 0, 'the qt branch must normalise grabArgs')
  assert.ok(call > 0, 'the qt branch must call captureQt')
  assert.ok(norm < call, 'normalisation must happen before the arguments reach the target')
  assert.match(block, /grabArgs,/, 'captureQt must receive the normalised arguments')
})

// ─── 缺陷 1：旧图不许顶替 ────────────────────────────────────────────────
test('qt.ps1 在启动目标之前记下出图目录基线', () => {
  const src = readFileSync(QT_PS1, 'utf8')
  const baselineAt = src.indexOf('$baseline')
  const startAt = src.indexOf('[System.Diagnostics.Process]::Start($psi)')
  assert.ok(baselineAt > 0, 'qt.ps1 must snapshot the output dir before the run')
  assert.ok(startAt > 0, 'qt.ps1 must start the target process')
  assert.ok(
    baselineAt < startAt,
    'the baseline must be taken before the target starts, otherwise a pre-existing png '
    + 'looks like this run\'s result',
  )
})

test('qt.ps1 收图时按基线过滤，不把旧图当本轮产出', () => {
  const src = readFileSync(QT_PS1, 'utf8')
  const at = src.lastIndexOf('$imgs = @(Get-ChildItem')
  assert.ok(at > 0, 'qt.ps1 must collect the produced images')
  const block = src.slice(at, at + 900)
  assert.match(
    block, /\$baseline\.ContainsKey/,
    'the collector must skip files that already existed before the run',
  )
  assert.match(
    block, /LastWriteTimeUtc\.Ticks/,
    'the collector must also reject files whose mtime did not advance',
  )
})

test('lib/qt.js 对产出图做时间窗二次过滤并报出丢弃数', () => {
  const src = readFileSync(path.join(ROOT, 'lib', 'qt.js'), 'utf8')
  assert.match(src, /const startedAt = Date\.now\(\)/, 'captureQt must stamp the start')
  assert.match(src, /const finishedAt = Date\.now\(\)/, 'captureQt must stamp the finish')
  assert.match(src, /freshImagesDropped/, 'captureQt must report how many stale images it dropped')
  assert.match(src, /parsed\.images = kept/, 'captureQt must install the filtered list')
  // 剥 BOM 再认 JSON 行 —— 和缺陷 4 同一类问题
  assert.match(src, /\\uFEFF/, 'captureQt must strip a BOM before matching the JSON line')
})

test('qt 路线在没有 grabArgs 时明确报错（Qt 无法通用截图）', async () => {
  const { captureQt } = await import('../lib/qt.js')
  await assert.rejects(
    () => captureQt({ executablePath: process.execPath, grabArgs: '' }),
    /needs the target to produce its own image/,
  )
})

// ─── 缺陷 5：Electron 抓完留下孤儿进程，后来自己抢前台 ────────────────────
test('electron 路线收尾必须杀整棵进程树，不能只 kill 父进程', () => {
  const src = readFileSync(path.join(ROOT, 'lib', 'electron.js'), 'utf8')

  assert.match(src, /killTree\(child\.pid\)/, 'the electron route must reap the whole tree')
  assert.match(src, /taskkill/, 'on Windows the tree must be reaped with taskkill /T')
  assert.match(src, /['"]\/T['"]/, 'taskkill must use /T to walk the parent chain')

  // 不能只剩裸 child.kill()
  assert.doesNotMatch(
    src, /try \{ child\.kill\(\) \} catch/,
    'a bare child.kill() leaves Electron GPU/renderer/utility children orphaned: '
    + 'they keep running after the capture and can steal the user\'s foreground later',
  )
})

test('qt.ps1 不许在目标写出图之前就涂透明（会把图弄淡）', () => {
  // 实测依据：同一目标同一时刻，
  //   先涂透明再抓  40,882 B  58 色
  //   不涂透明直接抓 98,060 B 141 色
  // 两者 91% 像素位置相同，差的是每个像素的亮度 —— 图是灰的，不是空的，
  // 所以「出图了」这个判据发现不了它。只能靠这条测试守着。
  const src = readFileSync(QT_PS1, 'utf8')
  // 涂透明的调用必须出现在「见到新图」那段之后，而不是无条件跟在他 windows 后面
  const dimAt = src.indexOf('$dimmedDone = $true')
  assert.ok(dimAt > 0, 'qt.ps1 必须有一个明确的「见到图才涂透明」的时刻')
  const guard = src.slice(Math.max(0, dimAt - 800), dimAt)
  assert.match(guard, /\$nowImgs\.Count -gt 0/, '涂透明必须由「本轮有新 png」触发，不能无条件执行')
})

test('qt.ps1 必须如实报出窗口可见时长，不许写成 0', () => {
  const src = readFileSync(QT_PS1, 'utf8')
  assert.match(src, /exposureMs/, 'qt.ps1 必须输出 exposureMs')
  assert.match(src, /exposureNote/, 'qt.ps1 必须用人话说明这段时长的来历')
  // 等目标写完图才藏，可见时长必然大于 0。把 17ms 写成 0 就是撒谎。
  assert.match(src, /等目标写完图才藏/, '必须写明为什么要等')
})
test('qt.ps1 的 JSON 输出必须是 UTF-8（否则中文路径被程序调用时变乱码）', () => {
  // 实测：PowerShell 5.1 默认按控制台代码页（本机 936/GBK）写 stdout。
  // 调用方是 Node 的 execFile，按 UTF-8 解码，于是「项目」被读成「��Ŀ」。
  // 拿乱码路径 statSync 必然抛错 —— 图明明在盘上，却被判成「目标没出图」。
  // 在控制台里手跑不会出现（编码链碰巧对上），只有被程序调用才暴露。
  const src = readFileSync(QT_PS1, 'utf8')
  const setAt = src.indexOf('[Console]::OutputEncoding')
  assert.ok(setAt > 0, 'qt.ps1 必须显式设 [Console]::OutputEncoding 为 UTF-8')
  const jsonAt = src.indexOf('ConvertTo-Json')
  assert.ok(jsonAt > setAt, '输出编码必须在序列化之前设好，否则那行 JSON 已经写出去了')
  assert.match(src.slice(setAt, setAt + 200), /UTF8Encoding/, '必须设成 UTF8Encoding，不是默认代码页')
})

test('qt.ps1 抢前台兜底必须真的还回去，不许只记账', () => {
  // 实测：宿主调用时报目标进程占前台 251ms。qt.ps1 自己的 40ms 轮询没抓到
  // （251ms 太短，落在采样间隙），上层的时间线（250ms 采样 + 前台事件钩子）抓到了。
  // 两层灵敏度不同，这个差距如实存在，但「抓到之后要做什么」必须写死。
  const src = readFileSync(QT_PS1, 'utf8')
  assert.match(src, /ForceForeground/, '必须真调 SetForegroundWindow 还回去')
  assert.match(src, /if \(\$stole -and -not \$restoredFg\) \{ exit 3 \}/, '还原失败必须以 exit 3 退出，不许瞒')
})
test('package.json 的 files 清单覆盖全部运行时模块', () => {
  const pkg = JSON.parse(readFileSync(PKG, 'utf8'))
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0)
  // 少一个 lib 就会在真装后报 ERR_MODULE_NOT_FOUND，这是踩过的坑
  for (const need of [
    'index.js', 'lib/png.js', 'lib/foreground.js', 'lib/evidence.js',
    'lib/web.js', 'lib/electron.js', 'lib/qt.js',
    'scripts/qt.ps1', 'scripts/electron-hook.cjs',
    'bin/silent-capture-agent.exe', 'cordis.patch.yml',
  ]) {
    assert.ok(pkg.files.includes(need), `files[] is missing ${need}`)
  }
  // 测试产物目录绝不能进包
  assert.ok(!pkg.files.includes('.shots'), '.shots must never ship')
})

// ─── 端到端：需要起进程，默认不跑 ───────────────────────────────────────────
test('目标不出图时，目录里的旧 png 不会被当成本轮结果', async (t) => {
  if (process.platform !== 'win32') return t.skip('windows only')
  if (process.env.SC_QT_E2E !== '1') {
    return t.skip('set SC_QT_E2E=1 to run (it starts a process)')
  }

  const { captureQt } = await import('../lib/qt.js')
  const dir = mkdtempSync(path.join(tmpdir(), 'sc-qt-stale-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })

  // 先放一张「旧图」，模拟上一次抓图或别的工具留下的文件
  const stale = path.join(dir, 'stale-old-shot.png')
  writeFileSync(stale, fakePng(64, 64))

  // 假目标：起个窗口、立刻关掉、什么都不产出。
  //
  // 不能用 cmd.exe：它不是窗口程序，qt.ps1 会一直轮询等它建窗直到超时，
  // 连 JSON 都不输出（实测 50s 后报 "qt route produced no result (exit 2)"）。
  const fake = path.join(dir, 'noop-target.exe')
  assert.equal(buildNoopWindowExe(fake), true, 'could not build the no-op window target')

  const res = await captureQt({
    executablePath: fake,
    grabArgs: `--grab-prefix ${dir} --grab-no-focus`,
    outDir: dir,
    tag: 'stale',
    timeoutMs: 25000,
  })

  assert.equal(res.ok, false, 'a target that produced nothing must not be reported as ok')
  assert.equal(
    (res.images || []).length, 0,
    `stale files must not be collected; got ${JSON.stringify(res.images)}`,
  )
  // 旧图必须留在原地 —— 我们只是不认它，不动用户文件
  assert.equal(existsSync(stale), true, 'stale file must be left untouched on disk')
})

/**
 * 造一个「起了窗口、立刻关掉、不产出任何图」的可执行文件。
 *
 * 用系统自带的 .NET Framework 编译器预编译成 exe —— 本机有 csc.exe，
 * 比自己拼 PE 可靠。失败返回 false 让测试直接失败。
 */
function buildNoopWindowExe(target) {
  const csc = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((p) => existsSync(p))
  if (!csc) return false

  const { execFileSync } = require_('node:child_process')
  const cs = path.join(path.dirname(target), 'noop.cs')
  writeFileSync(cs, [
    'using System;',
    'using System.Windows.Forms;',
    'public class NoopTarget {',
    '  [STAThread] public static void Main(string[] a) {',
    '    var f = new Form();',
    '    f.Text = "noop-target";',
    '    f.Shown += (s, e) => {',
    '      var t = new Timer();',
    '      t.Interval = 250;',
    '      t.Tick += (s2, e2) => { t.Stop(); f.Close(); };',
    '      t.Start();',
    '    };',
    '    Application.Run(f);',
    '  }',
    '}',
  ].join('\n'))

  try {
    execFileSync(csc, [`/out:${target}`, '/nologo', '/target:winexe', '/r:System.Windows.Forms.dll', cs], {
      stdio: 'ignore', windowsHide: true, timeout: 60000,
    })
    return existsSync(target)
  } catch { return false }
}

/** 造一张最小的合法 PNG（纯色），不需要任何图像库。 */
function fakePng(w, h) {
  const zlib = require_('node:zlib')
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 2   // 8-bit, truecolour
  const raw = Buffer.alloc(h * (1 + w * 3))
  for (let y = 0; y < h; y++) {
    const off = y * (1 + w * 3)
    raw[off] = 0
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = 200
      raw[off + 2 + x * 3] = 80
      raw[off + 3 + x * 3] = 60
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

let CRC_TABLE = null
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c
    }
  }
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

// ── 前台归属误判的回归（2026-12-14 实测踩出） ───────────────────────────────
//
// 现象：qt 抓图报「我方 electron(33676) 占了前台 1838ms」，实际上那个 electron
// 是另一个项目的常驻进程，跟这次抓图没关系。根因有两条，缺一不可：
//
//   a. qt 分支从没把目标 pid 登记进 spawnPids，anchorPids 恒为空 → 兜底成
//      process.pid（宿主里的 node 子进程）。宿主派生的每个进程都在它下面，
//      于是沿链吸收时把同宿主的别家程序全算成我方。
//   b. 兜底锚点没有收紧：拿 process.pid 当锚点还照常往上游走，必然误伤。
//
// 这两条都是静态可查的，所以放在默认跑的组里；不需要起进程。
test('qt 结果必须带出目标 pid：前台归属要靠它当锚点', () => {
  const qtJs = readFileSync(path.join(ROOT, 'lib', 'qt.js'), 'utf8')
  assert.match(qtJs, /targetPid:\s*Number\(res\.targetPid\)/,
    'lib/qt.js 必须把 qt.ps1 的 targetPid 透传出来，否则调用方拿不到本次锚点')
  assert.match(qtJs, /ourPids:\s*Array\.isArray\(res\.ourPids\)/,
    'lib/qt.js 必须透传 ourPids')

  const ps1 = readFileSync(QT_PS1, 'utf8')
  assert.match(ps1, /\$result\.ourPids\s*=\s*@\(/,
    'scripts/qt.ps1 必须输出 ourPids')
  assert.match(ps1, /\$result\.targetPid\s*=\s*\[int\]\$proc\.Id/,
    'scripts/qt.ps1 必须输出 targetPid')
})

test('qt 分支必须把目标 pid 登记进 spawnPids（锚点），不能只进 ourPids', () => {
  const src = readFileSync(INDEX, 'utf8')
  // 找 qt 分支里登记目标进程的那一段
  assert.match(src, /res\.targetPid/,
    'index.js 的 qt 分支必须读 res.targetPid')

  const qtBlock = src.slice(src.indexOf("route === 'qt'"), src.indexOf("route === 'web'") > 0 ? undefined : undefined)
  assert.match(qtBlock, /spawnPids\.push\(p\)/,
    'qt 分支必须把目标 pid 推进 spawnPids，否则锚点恒为空、必然落到兜底')

  const electronPush = src.indexOf('if (res.childPid) spawnPids.push(res.childPid)')
  assert.ok(electronPush > 0, 'electron 分支的 spawnPids 登记必须在')
})

test('兜底锚点必须收紧：process.pid 当锚点时只认直接子进程', () => {
  const src = readFileSync(INDEX, 'utf8')
  assert.match(src, /usingFallbackAnchor/,
    'index.js 必须区分「兜底锚点」与「真实锚点」')
  assert.match(src, /if \(usingFallbackAnchor && hitIdx > 1\) continue/,
    '兜底锚点下必须拒绝隔层亲缘（hitIdx > 1），否则同宿主的别家程序会被算成我方')
})