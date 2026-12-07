/**
 * scripts/scan-paths.mjs 的自测。
 *
 * 这个文件存在的唯一理由：v0.2.0 那轮「全历史零命中」是假阴性，
 * 而假阴性的第一版修复里又踩了一次同类错误——用 `line.includes(BOM) continue`
 * 跳过整行，导致每个文件的第一行成了盲区。两次都是「扫描器本身有洞」，
 * 不是「世界上没问题」。所以扫描器必须有测试，且必须测到第一行。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

// 本文件在 tests/ 下，扫描器在 scripts/ 下
const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'scan-paths.mjs')

const BS = String.fromCharCode(92)

/** 在临时目录里放一个文件，跑扫描器，返回 { code, out }。 */
function runScan(files) {
  const d = mkdtempSync(join(tmpdir(), 'scan-test-'))
  try {
    mkdirSync(join(d, 'scripts'), { recursive: true })
    cpSync(SCRIPT, join(d, 'scripts', 'scan-paths.mjs'))
    for (const [name, body] of Object.entries(files)) {
      const p = join(d, name)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, body, 'utf8')
    }
    try {
      const out = execFileSync(process.execPath, [join(d, 'scripts', 'scan-paths.mjs')], {
        cwd: d, encoding: 'utf8', maxBuffer: 1 << 26,
      })
      return { code: 0, out }
    } catch (e) {
      return { code: e.status ?? 1, out: (e.stdout ?? '') + (e.stderr ?? '') }
    }
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
}

const DRIVE = 'H' + ':'
const REST = ['Apps', 'Deepseek', 'Work', 'dsh' + '-plugins'].join(BS + BS)
const TAIL = 'x'

test('单斜杠形态必须被扫到，而且在第一行也要扫到', () => {
  // 这是当初假阴性的原形：H:/... 单斜杠。
  // 放在第 1 行，是因为「跳过含 BOM 的行」那个 bug 正好只吃掉第一行。
  const body = `p = '${DRIVE}/${REST.replace(/\\\\/g, '/')}/${TAIL}'\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `第一行的单斜杠必须报出来，实际输出：\n${out}`)
  assert.match(out, /本机工作目录绝对路径/)
})

test('双反斜杠形态必须被扫到', () => {
  const body = `p = '${DRIVE}${BS}${BS}${REST}${BS}${BS}${TAIL}'\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `双反斜杠必须报出来，实际输出：\n${out}`)
})

test('四重反斜杠形态必须被扫到', () => {
  const body = `p = '${DRIVE}${BS.repeat(4)}${REST}${BS.repeat(4)}${TAIL}'\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `四重反斜杠必须报出来，实际输出：\n${out}`)
})

test('四种分隔符写法合在一起时，每种都要单独报出来', () => {
  const forms = [
    `${DRIVE}/${REST.replace(/\\\\/g, '/')}/${TAIL}`,
    `${DRIVE}${BS}${BS}${REST}${BS}${BS}${TAIL}`,
    `${DRIVE}${BS.repeat(4)}${REST}${BS.repeat(4)}${TAIL}`,
  ]
  const body = forms.map((f, i) => `p${i} = '${f}'`).join('\n') + '\n'
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1)
  const lines = out.split('\n').filter((l) => l.includes('a.txt:'))
  // 三种形态 × 至少一条规则命中；关键是不能有哪一种被漏掉
  assert.ok(lines.length >= 3, `三种形态都该有命中，实际：\n${out}`)
  assert.ok(lines.some((l) => l.includes(':1')), `第 1 行必须扫到，实际：\n${out}`)
})

test('机器名与品牌名必须被扫到', () => {
  // 直接写字面量：这里本来就是要让扫描器命中，不做任何拼接
  const { code, out } = runScan({ 'a.txt': 'machine = MBB摸鱼机器\nbrand = QooTa\n' })
  assert.equal(code, 1, `必须报出来，实际输出：\n${out}`)
  assert.match(out, /计算机名/)
  assert.match(out, /客户\/品牌名/)
})

test('干净文件必须放行，不许有假阳性', () => {
  const { code, out } = runScan({
    'a.txt': '这是普通说明，没有路径。\nconst p = "./relative/path.js"\n',
    'b/c.txt': 'envPath 用占位符 <你的目录>。\n',
  })
  assert.equal(code, 0, `干净内容必须放行，实际输出：\n${out}`)
  assert.match(out, /结果：干净/)
})

test('插件自身名字出现不算泄漏', () => {
  // package.json 里的仓库名、exe 名都含插件名，这不是本机信息
  const body = JSON.stringify({
    name: 'dsh-silent-capture',
    bin: ['bin/silent-capture-agent.exe'],
    repository: { url: 'https://github.com/Alexfoohao/dsh-silent-capture.git' },
  }, null, 2)
  const { code, out } = runScan({ 'package.json': body })
  assert.equal(code, 0, `插件名不该被判成泄漏，实际输出：\n${out}`)
})

test('纯 Qt 默认安装路径属通用示例，放行', () => {
  // 注意：这条只测「整行只有 Qt 路径」。豁免是按片段剔除的，
  // 同行夹带真实路径的情况另有用例守着（见下一条）。
  const body = `envPath: '${DRIVE}${BS}${BS}Qt${BS}${BS}6.8.3${BS}${BS}mingw_64${BS}${BS}bin'\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 0, `纯 Qt 默认路径是通用示例，实际输出：\n${out}`)
})

test('Qt 豁免与真实路径同行时，真实路径必须被报出', () => {
  // 这是「豁免按整行生效」那个漏洞的守门用例。
  // 前半句是 Qt 通用示例，后半句夹带本机真实路径——后半句必须报出来。
  const qt = `${DRIVE}${BS}${BS}Qt${BS}${BS}6.8.3${BS}${BS}msvc2022_64`
  const real = `${DRIVE}${BS}${BS}${REST}${BS}${BS}run.ps1`
  const body = `envPath: ${qt}; cmd: ${real}\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `Qt 豁免不得掩护同行的真实路径，实际输出：\n${out}`)
  assert.match(out, /本机工作目录绝对路径/, `必须点名是哪条规则命中，实际输出：\n${out}`)
})

test('用户名占位豁免与真实路径同行时，真实路径必须被报出', () => {
  // 同一类漏洞的第二个形态
  const placeholder = 'C:/Users/<你的用户名>/x'
  const real = `${DRIVE}${BS}${BS}${REST}${BS}${BS}a.js`
  const body = `see ${placeholder} and also ${real}\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `占位符豁免不得掩护同行的真实路径，实际输出：\n${out}`)
})

test('豁免片段被剔除后，同一行里别处的裸机器名仍要报出', () => {
  const qt = `${DRIVE}${BS}${BS}Qt${BS}${BS}6.8.3`
  const body = `a: ${qt}; b: MBB摸鱼机器\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `同一行里的机器名必须报出，实际输出：\n${out}`)
  assert.match(out, /计算机名/)
})

test('逗号/竖线/与号/括号分隔时，后面的真实路径必须被报出', () => {
  // 「剔除豁免片段」那一版的正则尾部是 [^\s"'`;]*，它不认 , | & ( )，
  // 于是 H:\Qt\6.8.3,H:\Apps\... 整段被当成 Qt 路径吃掉。
  // 而 PATH / envPath 里用这些符号拼接多个目录极其常见，不是刁钻写法。
  const qt = `${DRIVE}${BS}${BS}Qt${BS}${BS}6.8.3`
  const real = `${DRIVE}${BS}${BS}${REST}`
  const seps = [',', '|', '&&', '(', ')', ':']
  for (const sep of seps) {
    const body = `envPath: ${qt}${sep}${real}${BS}${BS}run.ps1\n`
    const { code, out } = runScan({ 'a.txt': body })
    assert.equal(code, 1, `分隔符 "${sep}" 后面的真实路径被漏掉了，实际输出：\n${out}`)
  }
})

test('路径穿越 .. 藏在豁免路径里时必须被报出', () => {
  // H:\Qt\..\..\Apps\... 名义上以 Qt 开头，实际指向本机工作目录。
  const body = `${DRIVE}${BS}${BS}Qt${BS}${BS}..${BS}${BS}..${BS}${BS}${REST}\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `路径穿越必须被报出，实际输出：\n${out}`)
})

test('大小写不敏感规则重建后仍然不敏感（h:\\apps\\... 必须被报出）', () => {
  // 守住「重建正则时丢掉 i flag」那个缺陷：全小写写法必须照样命中。
  const body = `p = 'h:${BS}${BS}${REST.toLowerCase()}'\n`
  const { code, out } = runScan({ 'a.txt': body })
  assert.equal(code, 1, `全小写写法必须被报出，实际输出：\n${out}`)
  assert.match(out, /安装目录绝对路径|工作目录名与本机盘符同现/, `实际输出：\n${out}`)
})
