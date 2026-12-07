/**
 * 扫描器的对抗样本集（表驱动）。
 *
 * 这些样本来自两轮外部复核，每一个都曾经是真实漏洞：
 *
 *   第 1 轮（14 个）—— 分隔符写法的覆盖面
 *   第 2 轮（12 个）—— 豁免正则的贪心与边界
 *
 * 每一条都注明「为什么它会漏」，这样以后有人改正则时能看懂代价。
 * 测试只断言 code（0 放行 / 1 报出），不锁死命中条数，避免规则增减时误伤。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'scan-paths.mjs')

const BS = String.fromCharCode(92)
const DRIVE = 'H' + ':'
// 本机工作目录的相对片段，构件用双反斜杠拼，单/四重的样本另行转换
const SEG = ['Apps', 'Deepseek', 'Work', 'dsh' + '-plugins']
const SHORT = SEG.join(BS + BS) // 双反斜杠形态
const SINGLE = SEG.join('/') // 单斜杠形态
const QUAD = SEG.join(BS.repeat(4)) // 四重反斜杠形态
const QT = `${DRIVE}${BS}${BS}Qt${BS}${BS}6.8.3`
const USER = 'C:/Users/<你的用户名>/x'

function runScan(files) {
  const d = mkdtempSync(join(tmpdir(), 'adv-'))
  try {
    mkdirSync(join(d, 'scripts'), { recursive: true })
    cpSync(SCRIPT, join(d, 'scripts', 'scan-paths.mjs'))
    for (const [name, body] of Object.entries(files)) {
      const p = join(d, name)
      mkdirSync(join(p, '..'), { recursive: true })
      writeFileSync(p, body, typeof body === 'string' ? 'utf8' : undefined)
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

/** [说明, 文件内容, 期望 exit code] */
const CASES = [
  // ── 第 1 轮：分隔符写法 ────────────────────────────────────────────
  ['单斜杠 + 第一行',
    `p = '${DRIVE}/${SINGLE}/x'\n`, 1],
  ['BOM + 单斜杠 + 第一行',
    '\uFEFF' + `p = '${DRIVE}/${SINGLE}/x'\n`, 1],
  ['双反斜杠',
    `p = '${DRIVE}${BS}${BS}${SHORT}${BS}${BS}x'\n`, 1],
  ['四重反斜杠',
    `p = '${DRIVE}${BS.repeat(4)}${QUAD}${BS.repeat(4)}x'\n`, 1],
  ['正斜杠形态',
    `p = '${DRIVE}/${SINGLE}/x'\n`, 1],
  ['混合斜杠',
    `p = '${DRIVE}${BS}${BS}Apps/${BS}${BS}Deepseek/x' + '${BS}${BS}Work'\n`, 1],
  ['UTF-16LE 编码的路径',
    Buffer.concat([Buffer.from('\uFEFF' + `p = '${DRIVE}${BS}${BS}${SHORT}'\n`, 'utf16le')]), 1],
  ['全小写 h:\\apps\\…',
    `p = 'h:${BS}${BS}${SHORT.toLowerCase()}'\n`, 1],
  ['末尾无换行',
    `p = '${DRIVE}${BS}${BS}${SHORT}'`, 1],
  ['裸机器名',
    `host = MBB摸鱼机器\n`, 1],
  ['裸用户名目录',
    `p = 'C:${BS}${BS}Users${BS}${BS}Administrator${BS}${BS}x'\n`, 1],
  ['品牌名',
    `app = QooTa\n`, 1],
  ['纯安装目录',
    `p = '${DRIVE}${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}resources'\n`, 1],
  ['干净文件（必须放行）',
    `p = './relative/path.js'\nnote = '普通说明'\n`, 0],

  // ── 第 2 轮：豁免正则的贪心与边界 ──────────────────────────────────
  ['逗号分隔（PATH 拼接最常见）',
    `envPath: ${QT},${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['竖线分隔',
    `envPath: ${QT}|${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['与号分隔',
    `envPath: ${QT}&&${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['括号包裹',
    `envPath: (${QT})(${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1)\n`, 1],
  ['引号分隔',
    `envPath: "${QT}" "${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1"\n`, 1],
  ['分号分隔',
    `envPath: ${QT};${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['Tab 分隔',
    `envPath: ${QT}\t${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['反斜杠续行',
    `envPath: ${QT} ${BS}\n  ${DRIVE}${BS}${BS}${SHORT}${BS}${BS}run.ps1\n`, 1],
  ['Qt 路径里藏 .. 穿越',
    `${DRIVE}${BS}${BS}Qt${BS}${BS}..${BS}${BS}..${BS}${BS}${SHORT}\n`, 1],
  ['纯 Qt 路径（必须放行）',
    `envPath: '${QT}${BS}${BS}mingw_64${BS}${BS}bin'\n`, 0],
  ['纯用户名占位（必须放行）',
    `note = '${USER}'\n`, 0],
  ['Qt 豁免同行夹带机器名',
    `a: ${QT}; b: MBB摸鱼机器\n`, 1],

  // ── 第 3 轮：豁免区间内部夹带（区间边界对了，但区间内部全放行） ──────
  // 这一轮之后豁免机制被整块删除，这些样本守着「不许再长回来」。
  ['Qt 目录下夹带机器名',
    `log = '${QT}${BS}${BS}logs${BS}${BS}MBB摸鱼机器.log'\n`, 1],
  ['Qt 目录下夹带品牌名',
    `p = '${QT}${BS}${BS}projects${BS}${BS}QooTa${BS}${BS}main.js'\n`, 1],
  ['Qt 目录下夹带本机用户名',
    `k = '${QT}${BS}${BS}Users${BS}${BS}Administrator${BS}${BS}.ssh${BS}${BS}id_rsa'\n`, 1],
  ['Qt 目录下夹带另一个品牌',
    `d = 'D:${BS}${BS}Qt${BS}${BS}6.8.3${BS}${BS}森九${BS}${BS}方案.docx'\n`, 1],
  ['Qt 目录下夹带机器名（无扩展名）',
    `h = '${QT}${BS}${BS}MBB摸鱼${BS}${BS}bin'\n`, 1],

  // ── 第 4 轮：规则本身不认 `..` 路径穿越（与豁免无关） ────────────────
  ['反斜杠路径穿越',
    `p = '${DRIVE}${BS}${BS}foo${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}secret.ini'\n`, 1],
  ['正斜杠路径穿越',
    `p = '${DRIVE}/foo/../Apps/Deepseek/secret.ini'\n`, 1],
  ['双层路径穿越',
    `p = '${DRIVE}${BS}${BS}a${BS}${BS}b${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}secret.ini'\n`, 1],

  // ── 回归守卫：规则收紧后，通用示例路径仍须放行 ──────────────────────
  ['纯 Qt 路径（收紧后仍须放行）',
    `envPath: '${QT}${BS}${BS}msvc2022_64${BS}${BS}bin'\n`, 0],
  ['纯用户名占位（收紧后仍须放行）',
    `note = '${USER}'\n`, 0],
  ['纯占位符，无盘符路径',
    `see <你的目录>/x and <TARGET>/y\n`, 0],

  // ── 第 5 轮：`.` 单点段与放宽的穿越段（复核第 6 轮 A/B） ─────────────
  // 守卫条件 `includes('..')` 把 `./` 这一整类写法跳过了折叠。
  ['单点段 ./ 正斜杠',
    `${DRIVE}/Apps/./Deepseek/secret.ini\n`, 1],
  ['单点段 .\\ 反斜杠',
    `${DRIVE}${BS}${BS}Apps${BS}${BS}.${BS}${BS}Deepseek${BS}${BS}secret.ini\n`, 1],
  ['单点段在中间',
    `${DRIVE}${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}.${BS}${BS}x${BS}${BS}y\n`, 1],
  ['穿越段上级目录含逗号',
    `${DRIVE}${BS}${BS}a,b${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x\n`, 1],
  ['穿越段上级目录含竖线',
    `${DRIVE}${BS}${BS}a|b${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x\n`, 1],
  ['穿越段上级目录含空格',
    `"${DRIVE}${BS}${BS}a b${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x"\n`, 1],

  // ── 第 6 轮：无盘符相对穿越（前两条规则都以「盘符:」开头，匹配不到） ──
  ['无盘符相对穿越（行首）',
    `..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x\n`, 1],
  ['无盘符相对穿越（引号后）',
    `p = '..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x'\n`, 1],
  ['无盘符相对穿越（等号后）',
    `root=..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek\n`, 1],

  // ── 反向守卫：收紧之后不许把文档里的占位写法当成命中 ────────────────
  // 这一条是本轮的重点。上一轮把反斜杠放进边界字符集，立刻误报文档占位示例，
  // 那等于为盖一个洞开另一个洞。
  ['文档占位写法 <盘符>:\\Qt\\..\\..\\Apps 不许误报',
    `<盘符>:${BS}${BS}Qt${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}Work${BS}${BS}...\n`, 0],
  ['存在盘符的 Qt 穿越不带占位，照常折叠后判定',
    `${QT}${BS}${BS}..${BS}${BS}..${BS}${BS}Apps${BS}${BS}Deepseek${BS}${BS}x\n`, 1],
  ['折叠不得改变不含点段的普通路径',
    `see ./docs and ../readme and a/b/c\n`, 0],
]

for (const [name, body, want] of CASES) {
  test(`对抗样本：${name}`, () => {
    const { code, out } = runScan({ 'a.txt': body })
    assert.equal(
      code, want,
      `期望 exit=${want}，实际 exit=${code}\n输入：${String(body).slice(0, 120)}\n输出：\n${out}`,
    )
  })
}
