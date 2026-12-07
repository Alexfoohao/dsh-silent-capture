#!/usr/bin/env node
/**
 * 发布前敏感内容扫描器。
 *
 * 存在理由：v0.2.0 那轮我报过「全历史零命中」，是假阴性。根因不是漏看文件，
 * 是扫描正则写成了 `{2,4}` 量词，把最常见的「单斜杠」写法整个漏掉了。
 * 源码里同一个路径有三种形态：
 *
 *   1. 正斜杠          H:/dir/sub
 *   2. 双反斜杠        H:\\dir\\sub      （JS 字面量里的转义）
 *   3. 四重反斜杠      H:\\\\dir\\\\sub  （源码里双写字符串的样子）
 *
 * 所以分隔符一律用 `[\\/]+`：一个或多个反斜杠或正斜杠，一网打尽。
 * 任何形如 `{2,4}` 的写法不许再出现在检查里。
 *
 * 用法：
 *   node scripts/scan-paths.mjs                     扫工作区
 *   node scripts/scan-paths.mjs --history           再扫全部 git 历史
 *   node scripts/scan-paths.mjs --pkg <a.tgz> ...   扫包（可给多个）
 *   node scripts/scan-paths.mjs --all --pkg x.tgz   全都扫
 *
 * 退出码：0 干净；1 有命中。
 *
 * 注意：本文件刻意用片段拼出正则，全文不出现任何完整的真实路径字面量，
 * 否则扫描器自己就会成为唯一的命中项。
 */

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join, relative, basename } from 'node:path'
import { tmpdir } from 'node:os'

// ── 用片段拼装，避免本文件自身含完整路径字面量 ───────────────────────────
const SEP = '[' + '\\\\' + '/]+' // 正则语义：[\/]+ 即一个或多个 / 或 \
const DRIVE = 'H' + ':'
const PROJECT_DIR = 'silent' + '-capture'
const WORK_DIR = 'dsh' + '-plugins'
const INSTALL_ROOT = 'Deep' + 'seek'

/**
 * 命中即失败的模式。每条都给出人话说明，命中时一起打印。
 * 分隔符全部走 SEP，不允许写字面量斜杠组合。
 */
const RULES = [
  {
    name: '本机工作目录绝对路径',
    re: new RegExp(DRIVE + SEP + 'Apps' + SEP + 'Deep' + 'seek' + SEP + 'Work' + SEP + WORK_DIR),
    why: '开发机上的仓库位置，不该出现在公开产物里',
  },
  {
    name: '安装目录绝对路径',
    re: new RegExp(DRIVE + SEP + 'Apps' + SEP + INSTALL_ROOT, 'i'),
    why: 'DSH 安装位置，属本机环境细节',
  },
  {
    name: '用户目录绝对路径',
    re: new RegExp('Users' + SEP + 'Administrator', 'i'),
    why: '本机用户名',
  },
  {
    name: '计算机名',
    re: /MBB摸鱼|MBB摸魚/,
    why: '机器名，sidecar 里已改成哈希，正文不该再有',
  },
  {
    name: '客户/品牌名',
    re: /QooTa|Protocket|森九|益适优|NICEGROW/i,
    why: '其他项目名，与本插件无关',
  },
  {
    // 插件自己的名字出现是正常的（仓库名、包名、exe 名都叫这个）。
    // 只有「本机目录名 + 盘符」才是问题——那条已由第 1 条规则覆盖。
    // 中间的字符类排除 , | & ( ) 等分隔符，避免跨过拼接符吃到下一个路径。
    name: '工作目录名与本机盘符同现',
    re: new RegExp(DRIVE + SEP + '[^\\s"\'`;,|&()]*' + WORK_DIR),
    why: '本机工作目录，重复覆盖第 1 条',
  },
  {
    // 复核第 6 轮 C：无盘符的相对穿越，前两条规则都以「盘符:」开头，匹配不到。
    //   `..\..\Apps\Deepseek\x`  → 从某个深层目录上溯两级就是本机安装根
    //
    // **边界字符集刻意不含反斜杠**，这是关键：
    //   - 行首 / 空格 / 引号 / 括号 / 逗号 / 等号之后出现 `..\..\Apps\Deepseek` → 报
    //   - `<盘符>:\Qt\..\..\Apps\Deepseek` 前面是 `\` → 不报
    // 后者是文档里的占位示例，报了就是误报。把反斜杠放进边界，等于为盖一个洞开另一个洞——
    // 上一轮复核正是这么撞上来的。
    name: '相对穿越指向本机安装根',
    re: new RegExp('(?:^|[\\s"\'`(=,;\\[\\]{}])' + '(?:\\.\\.' + SEP + ')+' + 'Apps' + SEP + INSTALL_ROOT, 'i'),
    why: '相对路径上溯到本机安装根，等价于绝对路径',
  },
]

const BOM = '\uFEFF'

/**
 * 这里原本有一套「豁免」机制：先算出 Qt 官方默认安装路径、`Users/<你的用户名>`
 * 这类通用示例的区间，规则命中若被这些区间完全覆盖就放行。
 *
 * 它已经被整块删掉。原因是它为一个**不存在的问题**服务：
 * 现行六条规则里没有任何一条会命中纯 Qt 路径或纯占位符——
 * 规则都要求具体的目录段（工作目录名、`Apps` + 安装根、`Users` + 具体用户名）。
 * 实跑验证：只含 `Qt` 路径与占位符的文件，命中 0 处。
 *
 * 而它带来的代价是五层漏洞，每一层病因相同——**放行判断的作用范围比它应有的更大**：
 *   1. 命中就放行整行      → 同行后面的真实路径一起放过
 *   2. 剔除豁免片段        → 尾部 `[^\s"'`;]*` 吃到逗号/竖线/与号/括号为止，
 *                            `H:\Qt\6.8.3,H:\Apps\...` 整段被当 Qt 路径
 *   3. 区间判定            → 边界对了，但区间**内部**的机器名/品牌名/用户名一并放行
 *   4. 只豁免路径类规则    → 仍是治标，下一层还会来
 *   5. （本可预见的）第六层
 *
 * 结论：豁免不该存在。规则要么不匹配，要么匹配了就是真问题。
 * 通用示例路径靠「规则足够具体」自然放行，不靠白名单开洞。
 * 现在谁想加豁免，先证明有哪条规则会误报——大概率没有。
 */

/**
 * 折叠路径里的 `.` 与 `..` 段，让「语义等价但写法不同」的路径回到字面形态。
 *
 * 复核挖出的三层绕过，方向都是同一个——**路径语义没变，只是写法绕了一圈**：
 *
 *   第 5 轮：`..` 穿越
 *     `<盘符>:\foo\..\Apps\Deepseek\secret.ini`     → 语义就是 `<盘符>:\Apps\Deepseek\secret.ini`
 *     `<盘符>:/foo/../Apps/Deepseek/secret.ini`
 *
 *   第 6 轮 A：`.` 单点段（守卫条件 `includes('..')` 把它整类跳过了）
 *     `<盘符>:/Apps/./Deepseek/secret.ini`
 *     `<盘符>:\Apps\.\Deepseek\secret.ini`
 *
 *   第 6 轮 B：穿越段的上级目录含逗号/竖线/空格
 *     `<盘符>:\a,b\..\..\Apps\Deepseek\x`
 *     `<盘符>:\a|b\..\..\Apps\Deepseek\x`
 *     `<盘符>:\a b\..\..\Apps\Deepseek\x`
 *
 * 所以扫两份文本：「原样」和「折叠后」，任一份命中就报。
 * 只折叠 `.` / `..` 这一定式，不做完整路径规范化——规范化会顺手抹掉别的证据。
 */
// 分隔符一律用 [\\/]+ —— 源码里同一个路径可能是单斜杠、双反斜杠（JS 转义）、
// 四重反斜杠（双写字符串）。写成单字符 [\\/] 就会重复当初 {2,4} 那个假阴性根因。
//
// 中间段字符类只排除引号、反引号、分号：
//   - 引号/反引号是字符串边界，跨过去就是把两段文本粘一起
//   - 分号是语句边界，同理
// 逗号、竖线、空格、括号都**允许**——它们是合法的目录名字符，
// 早先排除它们导致「上级目录名带这些字符」的穿越段整段不参与折叠（复核第 6 轮 B）。
// 折叠只会在原文确有 `.`/`..` 段时生效，且结果必须落在 `盘符:` 之后，不会凭空造命中。
const FOLD_RE = /([A-Za-z]:[\\/]+)(?:[^\\/"'`;]+[\\/]+)+\.\.[\\/]+/g
// 折到底之后可能剩下 `盘符:\..\`，它的父目录就是盘符根，语义等同 `盘符:\`。
// 少了这一条，`<盘符>:\a\b\..\..\Apps\Deepseek` 第一次折成 `<盘符>:\..\Apps\Deepseek` 就停住了。
const FOLD_ROOT_RE = /([A-Za-z]:[\\/]+)\.\.[\\/]+/g
// `.` 单点段：任意位置的 `.` 目录段整段删掉（它不改变路径语义）。
// 用前瞻吃分隔符，避免把两侧的分隔符一起删掉导致路径粘连。
const FOLD_DOT1_RE = /[\\/]+\.(?=[\\/]+|$)/g

function foldDots(s) {
  // 守卫必须看单个 `.`，不能只看 `..`——只看 `..` 会让 `./` 这一整类写法绕过折叠。
  if (!s.includes('.')) return s
  let out = s
  // 反复折叠直到稳定；深度设上限，避免病态输入把循环卡住
  for (let k = 0; k < 8; k++) {
    const next = out
      .replace(FOLD_RE, '$1')
      .replace(FOLD_ROOT_RE, '$1')
      .replace(FOLD_DOT1_RE, '')
    if (next === out) break
    out = next
  }
  return out
}

function scanText(text, file, out) {
  // 规则与样本字面量就在这两个文件里。扫 git 历史时 file 前面还带提交号前缀，
  // 所以按「路径尾部」判断，不能要求完全相等，否则历史里的它们会被误报。
  if (SELF_FILES.some((s) => file.endsWith(s))) return
  // 只剥掉 BOM 字符本身，绝不能因此跳过整行——
  // 「第一行永远不扫」会让每个文件的开头变成盲区，那是比漏一个文件更坏的假阴性。
  const lines = text.replace(/^\uFEFF/, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const folded = foldDots(line)
    // 原文与折叠 .. 后的文本都扫。只扫原文会漏 `<盘符>:\foo\..\Apps\Deepseek`，
    // 只扫折叠版会漏被折叠动作意外改掉的其它证据。两份取并集。
    const variants = folded !== line ? [line, folded] : [line]
    for (const rule of RULES) {
      // 重建正则时必须保留原 flags 里的 i，否则大小写不敏感的规则会被悄悄改成敏感，
      // 全小写写法立刻漏掉。（示例路径在样本里，本行刻意不写完整字面量。）
      const re = new RegExp(rule.re.source, rule.re.flags.includes('i') ? 'gi' : 'g')
      let hit = false
      for (const text2 of variants) {
        re.lastIndex = 0
        let m
        while ((m = re.exec(text2)) !== null) {
          if (m[0].length === 0) { re.lastIndex++; continue }
          hit = true
          break
        }
        if (hit) break
      }
      if (!hit) continue
      out.push({ file, line: i + 1, rule: rule.name, why: rule.why, text: line.trim().slice(0, 140) })
    }
  }
}

function walkDir(root, out, skip) {
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        walk(p)
        continue
      }
      let buf
      try {
        buf = readFileSync(p)
      } catch {
        continue
      }
      // 二进制文件也扫，按 latin1 读能抓到窄字符；宽字符（UTF-16LE）单独处理
      scanText(buf.toString('utf8'), relative(root, p).replace(/\\/g, '/'), out)
      if (buf.includes(0)) {
        scanText(buf.toString('utf16le'), relative(root, p).replace(/\\/g, '/') + ' (utf16)', out)
        scanText(buf.toString('latin1'), relative(root, p).replace(/\\/g, '/') + ' (latin1)', out)
      }
    }
  }
  walk(root)
}

function report(title, hits) {
  if (!hits.length) {
    console.log(`  ${title}: 干净（0 处）`)
    return true
  }
  console.log(`  ${title}: ${hits.length} 处命中`)
  for (const h of hits) {
    console.log(`    ${h.file}:${h.line}  [${h.rule}]`)
    console.log(`      ${h.text}`)
    console.log(`      → ${h.why}`)
  }
  return false
}

const args = process.argv.slice(2)
const wantAll = args.includes('--all')
const wantHistory = wantAll || args.includes('--history')
const pkgPaths = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--pkg' && args[i + 1]) pkgPaths.push(args[++i])
}
const here = process.cwd()

// 扫描器自己必须存放规则字面量，否则没法定义规则。跳过它。
// 扫描器的自测文件同理：里面必须写出「应该被命中的样本」，否则测不出抓得住。
const SELF = 'scripts/scan-paths.mjs'
const SELF_TESTS = 'tests/scan-paths.test.mjs'
const SELF_ADVERSARIAL = 'tests/scan-paths-adversarial.test.mjs'
const SELF_FILES = [SELF, SELF_TESTS, SELF_ADVERSARIAL]

let clean = true

console.log('扫描规则（分隔符统一用 [\\\\/]+，覆盖单/双/四重斜杠）：')
for (const r of RULES) console.log(`  - ${r.name}`)
console.log('')

// 1) 工作区
{
  const hits = []
  walkDir(here, hits, new Set(['.git', 'node_modules', '.runs', '.shots', '.site-shots']))
  clean = report('工作区', hits) && clean
}

// 2) git 历史
if (wantHistory) {
  const hits = []
  let commits = []
  try {
    commits = execFileSync('git', ['rev-list', '--all'], { cwd: here, encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  } catch {
    console.log('  历史: 不是 git 仓库，跳过')
  }
  for (const c of commits) {
    let files = []
    try {
      files = execFileSync('git', ['ls-tree', '-r', '--name-only', c], { cwd: here, encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    } catch {
      continue
    }
    for (const f of files) {
      let text
      try {
        text = execFileSync('git', ['show', `${c}:${f}`], { cwd: here, encoding: 'utf8', maxBuffer: 1 << 27 })
      } catch {
        continue
      }
      scanText(text, `${c.slice(0, 8)} ${f}`, hits)
    }
  }
  if (commits.length) clean = report(`git 历史（${commits.length} 个提交）`, hits) && clean
}

// 3) 包
for (const pkg of pkgPaths) {
  const hits = []
  const d = mkdtempSync(join(tmpdir(), 'scan-'))
  try {
    execFileSync('tar', ['-xzf', pkg, '-C', d], { stdio: 'pipe' })
    walkDir(d, hits, new Set())
    const n = readdirSync(d, { recursive: true }).length
    clean = report(`包 ${basename(pkg)}`, hits) && clean
  } catch (e) {
    console.log(`  包 ${basename(pkg)}: 解包失败 ${e.message}`)
    clean = false
  } finally {
    rmSync(d, { recursive: true, force: true })
  }
}

console.log('')
console.log(clean ? '结果：干净' : '结果：有命中，不许发布')
process.exit(clean ? 0 : 1)
