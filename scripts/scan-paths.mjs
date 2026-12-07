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
    name: '工作目录名与本机盘符同现',
    re: new RegExp(DRIVE + SEP + '[^\\s"\'`]*' + WORK_DIR),
    why: '本机工作目录，重复覆盖第 1 条',
  },
]

const BOM = '\uFEFF'
/**
 * 返回该行里「已知且已决定保留」的片段（不是整行）。
 *
 * 这里曾经写成「命中就放行整行」，于是：
 *   envPath: H:\Qt\6.8.3; cmd: H:\Apps\...\run.ps1
 * 因为前半句是 Qt 通用示例，后半句夹带的真实路径被一起放过。
 * 那与 `includes(BOM) continue` 是同一类错误：为了放行 A，把 B 也放行了。
 * 所以豁免只剔除命中片段本身，剩下的文本照常判规则。
 */
const ALLOW_RULES = [
  // Qt 的 envPath 是 Qt 官方默认安装位置，属通用示例，且不进包
  { re: /[A-Za-z]:[\\/]+Qt[\\/][^\s"'`;]*/g, why: 'Qt 默认安装路径（通用示例）' },
  // 通用占位示例
  { re: /[A-Za-z]:[\\/]+Users[\\/]+<你的用户名>[^\s"'`;]*/g, why: '通用占位示例' },
]

/** 剔除一行里所有豁免片段，返回剩余文本。 */
function stripAllowlisted(line) {
  let rest = line
  for (const a of ALLOW_RULES) rest = rest.replace(a.re, ' ')
  return rest
}

function scanText(text, file, out) {
  // 规则与样本字面量就在这两个文件里。扫 git 历史时 file 前面还带提交号前缀，
  // 所以按「路径尾部」判断，不能要求完全相等，否则历史里的它们会被误报。
  if (file.endsWith(SELF) || file.endsWith(SELF_TESTS)) return
  // 只剥掉 BOM 字符本身，绝不能因此跳过整行——
  // 「第一行永远不扫」会让每个文件的开头变成盲区，那是比漏一个文件更坏的假阴性。
  const lines = text.replace(/^\uFEFF/, '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // 先剔除豁免片段，残余再判规则；绝不因为豁免而跳过整行
    const rest = stripAllowlisted(line)
    for (const rule of RULES) {
      if (!rule.re.test(rest)) continue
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
