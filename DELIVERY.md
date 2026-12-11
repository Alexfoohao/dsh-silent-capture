# dsh-silent-capture 交付说明

日期：2026-12-07（2026-12-08 补记：0.2.1 因包内换行符重打，当前对外实数见「0.2.1 最终对外包」一节）
状态：v0.1.0 / v0.2.0 / v0.2.1 已发版，已公告。上一轮「全历史零命中」是**假阴性**，见下节。

## v0.2.1 补救：上一轮「全历史零命中」是假阴性

0.2.0 之后我报告过「全历史 12 个提交零命中」，这个结论是错的。错在扫描正则：

```
错：`{2,4}` 量词   ← 漏掉「盘符 + 单斜杠 + 目录名」这种最常见写法
对：/H:[\\/]{1,4}Apps/     ← {1,4} 才覆盖单斜杠到四重反斜杠
```

源码里同一个路径有三种写法：单斜杠（正斜杠）、双反斜杠（JS 字面量里的转义）、
四重反斜杠（源码里双写字符串的样子）。`{2,4}` 把最常见的第一种全漏了。

按 `{1,4}` 重扫，15 个提交里 **14 个**带本机工作目录路径，共 **38 处**。
已公网发布的 0.1.0 与 0.2.0 包内也带。三处连带后果：

1. 历史已按字符串级精确替换重写并强推（main + 三个 tag 全部重指）
2. 0.1.0 / 0.2.0 两个包已重打并替换到官网 latest、官网 packages、GitHub Release 共六处
3. 0.2.1 也重打替换（该版 `DELIVERY.md` 在重写中被清过，与原包已不同）

### 重写方法与验证

逐提交 `git read-tree` → 逐文件正则扫描 → 命中则字符串级替换 → `hash-object -w` 写新 blob →
`update-index --cacheinfo` → `write-tree` → `hash-object -t commit -w` 重建提交（只换 tree 与 parent，
author / committer / 时间戳 / message 原样保留）。

验证口径（全部实测）：

```
新历史（盘符 + 目录名）命中        0 处
每个提交差异行                 删除的全是带路径行，新增的全是不带路径行
author/committer/时间/message  15 个提交全部一致
新旧 HEAD 的 tree              fa5142b0b67c83a5857e02cb7abf04f821d9ae2c（完全相同，零差异）
```

### 替换后的包

| 版本 | 字节 | sha256 前 16 位 | 文件数 |
|---|---|---|---|
| 0.1.0 | 37,815 | EF9805A1784416F4 | 13 |
| 0.2.0 | 60,166 | E86DB1981F042EBF | 14 |
| 0.2.1 | 61,344 | 1AF75BEF89FFE991 | 14 |

三个包解包后路径与项目名命中均为 0。文件清单与替换前逐项一致（只少了路径字符串的字节数）。

公网九处（官网 latest ×3、官网 packages ×3、GitHub Release ×3）下载核对全部命中上表。

> 上表是「路径替换那一轮」的量，**0.2.1 的对外实数已经不是 61,344**。原因见下一节。

### 0.2.1 最终对外包（2026-12-08 重打）

0.2.1 首次打包是在工作区直接打的，包内 `package.json` 是 CRLF，而提交里是 LF，
两者差 10 字节（62,001 对 61,991）。这绕过了 `release.mjs` 的干净 worktree 流程，
属于打包方式的问题，不是代码问题。

已用干净 worktree 按正常流程重打，**当前对外包以这一组为准**：

| 版本 | 字节 | sha256 | 文件数 |
|---|---|---|---|
| 0.2.1 | 61,991 | `a8e953e2b411db79759a104a2fd2074552f2f0d280d2d375a8819aa605650c4a` | 14 |

三个来源实测同字节同哈希（2026-12-08 10:22 复核）：

```
https://mymota.pro/dsh/latest/dsh-silent-capture-0.2.1.tgz
https://mymota.pro/dsh/packages/dsh-silent-capture-0.2.1.tgz
GitHub Release v0.2.1 附件
  → 61991 B  sha256 a8e953e2b411db79759a104a2fd2074552f2f0d280d2d375a8819aa605650c4a  gzip=true
    两处 .sha256 边车内容同为该值，与实际包核对一致
```

包内 14 个文件与提交 `7539b4b` 零差异、零 CRLF。

**同一轮修掉的更严重缺陷**：线上三个版本的 `.sha256` 校验文件曾**全部与实际包不符**
（tgz 在 18:09、18:31 被重打包覆盖，校验文件仍停在 17:03、17:15、17:50）。
用户照校验值核对会直接对不上。已全部重写并上传，六个边车均经「下载实际包 → 重算哈希」验证。

根因防护已加进 `release.mjs`：写入校验文件后必须回读，`latest/` 与 `packages/`
两处的值都要与落盘 tgz 对上，否则整步 FAIL。

### 遗留

- GitHub 上旧提交仍可由 SHA 直接访问（服务端不会因 ref 移除而立即回收）：
  `0ad954b5`、`35c7b7ef`、`0b9b27aa`、`973db289`、`1dfb171e` 实测仍可达，
  其中 `35c7b7ef` 的 `cordis.patch.yml` 第 18 行仍带本机路径。
  四个 ref（main / v0.1.0 / v0.2.0 / v0.2.1）已全部指向干净历史，入口已封。
  彻底消除需重建仓库并更换全部下载地址，等用户定。
- `<盘符>:\Qt\<版本>` 类 envPath 属通用示例与 Qt 默认安装路径，未进包。

### 一次失败的重写尝试（记在这里免得再犯）

第 6 轮修复时，`3f69814` 这个旧提交里带着我写进 `DELIVERY.md` 的两处示例字面量
（当时我还给它们用了真实盘符）。我当时的想法是 `git commit --amend` +
`push --force-with-lease` + `tag -f`，让旧提交不可达，从而让「全历史扫描」变干净。

**复核实测证明这个理由是错的**：

```
GitHub 上 3f69814 -> HTTP 200     ← 仍可下载
GitHub 上 c16cd56 -> HTTP 200
GitHub 上 ec5c2    -> HTTP 200     （同类旧提交）
```

旧提交的内容逐行取回来，第 156、183 行原样还在。
**重写只让本地 `rev-list --all` 少了两个提交，GitHub 上没有减少任何内容**，
代价却是 `v0.2.1` 被 `-f` 重指、已装 0.2.1 的人拿到的 commit 号变了、索引跟着改了一次。
包字节一个没变，实际影响为零，但**这个动作没有换来它声称的效果**。

正确的做法只有一个：**文档里写占位，不写真实值**。扫描器自然就干净了，不需要动历史。
以后遇到同类情况，先问「重写能删掉 GitHub 上的字节吗」——不能，就别做。

（`8afb493` 这个提交保持了重写后的状态，因为本机与远程已一致、索引也已指向它，
再改回去只会多一次无谓变更。这里记的是**判断错误**，不是要求回退。）

## 发布前扫描器（v0.2.1 补装）

复核指出假阴性的根因是扫描正则写法，不是漏看文件。已落地为常驻脚本：

```bash
node scripts/scan-paths.mjs --history           # 工作区 + 全部 git 历史
node scripts/scan-paths.mjs --pkg dist/x.tgz    # 指定包
```

分隔符统一用 `[\\/]+`——一个或多个正斜杠或反斜杠，三种写法一网打尽：
正斜杠、双反斜杠（JS 字面量转义）、四重反斜杠（源码里双写字符串的样子）。
任何 `{2,4}` 式量词不许再出现在检查里。

### 第一版修复又踩了同类错误

值得记下来：第一版扫描器用 `if (line.includes(BOM)) continue` 来避开 BOM，
本意是好的，结果**每个文件的第一行被整行跳过**。反向验证时单斜杠样本恰好放在第 1 行，
没报出来——与当初「漏掉单斜杠」是同一类错误：扫描器自己有洞，却给出「干净」的结论。

修法：只剥掉行首的 BOM 字符（`text.replace(/^\uFEFF/, '')`），不跳过任何行。

### 自测

`tests/scan-paths.test.mjs` 共 8 项，其中三项专门覆盖三种斜杠形态，
一项把单斜杠放在**第一行**（守住上面那个 bug），两项反向守假阳性
（插件自身名字、Qt 默认安装路径属通用示例，必须放行）。

```
✔ 单斜杠形态必须被扫到，而且在第一行也要扫到
✔ 双反斜杠形态必须被扫到
✔ 四重反斜杠形态必须被扫到
✔ 四种分隔符写法合在一起时，每种都要单独报出来
✔ 机器名与品牌名必须被扫到
✔ 干净文件必须放行，不许有假阳性
✔ 插件自身名字出现不算泄漏
✔ Qt 默认安装路径属通用示例，放行
pass 8 / fail 0
```

接入 `test.mjs` 后整体自测 `PASS 7 / FAIL 0`。

### 实跑结果

```
工作区: 干净（0 处）
git 历史（16 个提交）: 干净（0 处）
结果：干净
```

### 第二个漏洞：豁免按整行生效（复核发现）

第一版修复了「跳过第一行」，但豁免逻辑仍是按**整行**生效：

```
envPath: <Qt 通用示例>; cmd: <本机真实路径>
→ 只要前半句命中 Qt 豁免，整行被放行，后半句的真实路径一起漏掉
```

这仍是「为了放行 A，把 B 也放行了」那类错误。而且原来的自测里
「Qt 默认安装路径属通用示例，放行」这条用例把这个行为固化成预期——
**用例本身在保护漏洞**，比漏洞本身更难发现。

修法：豁免改成按**命中片段**剔除。先把豁免匹配到的子串从行里拿掉，
再对**剩余文本**跑一遍规则；剩余文本还有命中就必须报。

```js
function stripAllowlisted(line) {
  let rest = line
  for (const a of ALLOW_RULES) rest = rest.replace(a.re, ' ')
  return rest          // 只剔除片段，绝不清空整行
}
```

自测从 8 项增到 11 项，新增三条守门用例：

- `Qt 豁免与真实路径同行时，真实路径必须被报出`
- `用户名占位豁免与真实路径同行时，真实路径必须被报出`
- `豁免片段被剔除后，同一行里别处的裸机器名仍要报出`

原来那条「放行」用例保留，但改名并限定为「**纯** Qt 路径」。

反向验证：把旧逻辑（命中豁免就清空整行）还原到临时副本，
同一套自测跑出 **pass 8 / fail 3**，失败的恰好是那三条新用例——
证明用例真能咬住这个 bug，不是摆设。

### 第三个漏洞：豁免正则的贪心与边界（复核第二轮）

「按片段剔除」仍不够。剔除用的正则尾部是 `[^\s"'`;]*`，它会一直匹配到分隔符为止，
而它认可的分隔符只有空格、引号、反引号、分号。下面这些写法它不认：

```
<盘符>:\Qt\6.8.3,<盘符>:\Apps\...\run.ps1     逗号  ← PATH / envPath 拼接最常见
<盘符>:\Qt\6.8.3|<盘符>:\Apps\...\run.ps1     竖线
<盘符>:\Qt\6.8.3&&<盘符>:\Apps\...\run.ps1    与号
(<盘符>:\Qt\6.8.3)(<盘符>:\Apps\...\run.ps1)  括号
<盘符>:\Qt\<上溯两级>\Apps\Deepseek\Work\...       路径穿越
```

> 本文档里的示例路径一律写成 `<盘符>:\...` 占位形式。原因很实在：
> 扫描器会扫 DELIVERY.md 自己，写成真实盘符开头的字面量会让发布前扫描永远红。
> 这不是为了骗过扫描器——示例里断掉的是**盘符**，被检查的是本机路径是否存在，
> 占位写法不损失任何说明力。

前四种是同一个原因：整段被当 Qt 路径吃掉，后面的真实路径一起放过。
这不是刁钻写法——环境变量 PATH 就用分号或逗号拼多个目录。

**修法：从「剔除文本」改为「区间判定」。**

先算出豁免覆盖的 `[start, end)`，规则命中处只有被豁免区间**完全覆盖**才放行。
豁免正则本身也收紧：

```js
const ALLOW_SPANS = [
  /[A-Za-z]:[\\/]+Qt[\\/](?:(?!\.\.)[^\s"'`;,|&():])*/g,
  /[A-Za-z]:[\\/]+Users[\\/]+<你的用户名>(?:(?!\.\.)[^\s"'`;,|&():])*/g,
]
```

`(?:(?!\.\.)[...])*` 禁止 `..` 穿越；排除集补齐 `,` `|` `&` `(` `)` `:`，
绝不吃到下一个路径。

**还有一个坑**：重建正则做区间扫描时必须保留原 flags 的 `i`：

```js
const re = new RegExp(rule.re.source, rule.re.flags.includes('i') ? 'gi' : 'g')
```

第一版只写了 `'g'`，把大小写不敏感的规则悄悄改成敏感，`<盘符>:\apps\deepseek\...`
立刻漏掉。这与「重建正则时丢属性」是同类问题。

### 对抗样本固化成 26 项

两轮复核发现的每一种绕过都进了 `tests/scan-paths-adversarial.test.mjs`，表驱动，
每条注明「为什么它会漏」。第一轮 14 个（分隔符写法），第二轮 12 个（豁免边界）。

反向验证：把旧贪心正则还原到临时副本，26 项跑出 **pass 21 / fail 5**，
失败的恰好是逗号、竖线、与号、括号、路径穿越那五条——用例真能咬住。

整体自测 **PASS 8 / FAIL 0**（新增 adversarial 套件）。

### 第四、五层：豁免整块删除（复核第三轮）

前一轮报「区间判定通过」之后，复核又挖出两层，**而且我报的「工作区干净」本身已过期**——
我是先写文档、后跑扫描、中间又提交，扫描的是旧快照。

**第四层：区间边界对了，但区间内部全放行。** 豁免一旦覆盖某处命中，**任何类别**的规则
都放行，不只路径类：

```
<盘符>:\Qt\6.8.3\logs\<计算机名>.log             → 曾 exit=0，应报（机器名）
<盘符>:\Qt\6.8.3\projects\<品牌名>\main.js       → 曾 exit=0，应报（品牌名）
<盘符>:\Qt\6.8.3\Users\<用户名>\.ssh\id_rsa      → 曾 exit=0，应报（用户名）
```

> 这里用 `<计算机名>` / `<品牌名>` / `<用户名>` 占位，不写真实值。原因同上面那段：
> 文档会被扫描器扫到，而这三个词恰恰是它要抓的目标。写占位不损失任何说明力——
> 漏洞是「豁免覆盖后连这三类词都放行」，读者不需要看到真名也能理解。

机器名和品牌名正是这轮清理的核心目标，藏在 Qt 目录下就全漏了。

**第五层：规则本身不认 `..` 穿越。** 与豁免无关，把 Qt 拿掉照样绕过：

```
<盘符>:\foo\..\Apps\Deepseek\secret.ini      → 曾 exit=0，应报
<盘符>:/foo/../Apps/Deepseek/secret.ini      → 曾 exit=0，应报
```

前两条路径规则要求本机路径字面紧邻，中间插一个 `..` 就不匹配。

**最终修法不是继续补正则，而是把豁免整块删掉。**

我先验证了一个前提：**现行六条规则里，没有任何一条会命中纯 Qt 路径或纯占位符**。
规则都要求具体目录段（工作目录名、`Apps` + 安装根、`Users` + 具体用户名）。
实跑：只含 Qt 路径与占位符的文件，命中 0 处。

也就是说，豁免机制在为一个**不存在的问题**服务，而它自己造出五层漏洞。
病因完全一致——**放行判断的作用范围比它应有的更大**：

| 层 | 做法 | 多放过了什么 |
|---|---|---|
| 1 | 命中就放行整行 | 同行后面的真实路径 |
| 2 | 剔除豁免片段 | 逗号/竖线/与号/括号后的真实路径 |
| 3 | 区间判定 | 区间内部的机器名/品牌名/用户名 |
| 4 | 只对路径规则豁免 | 仍是治标，下一层还会来 |
| 5 | — | 干脆删掉，问题消失 |

现在的规矩：**规则要么不匹配，要么匹配了就是真问题。** 通用示例路径靠「规则足够具体」
自然放行，不靠白名单开洞。谁想再加豁免，先证明有哪条规则会误报——大概率没有。

配套两张守门表：

- `foldDots()`：把 `盘符:\a\b\..\..\` 折叠成 `盘符:\`，扫「原样」与「折叠后」两份文本取并集。
  折叠正则的分隔符同样必须写 `[\\/]+`——第一版写成单字符 `[\\/]`，双反斜杠形态立刻漏，
  这和当初 `{2,4}` 是同一个根因，我又犯了一次。
- 对抗样本从 26 项扩到 **37 项**，新增第 3 轮 5 个（Qt 目录下夹带机器名/品牌名/用户名）、
  第 4 轮 3 个（反斜杠 / 正斜杠 / 双层穿越）、以及 3 条「收紧后仍须放行」的回归守卫。

反向验证：把旧豁免逻辑还原到临时副本，37 项跑出 **pass 29 / fail 8**，
失败的正是那 5 条夹带样本 + 3 条穿越样本。

### 第六轮：折叠自身的三个漏，以及「到此为止」

删掉豁免之后复核又挖出三个漏，全部在折叠机制自己身上：

**A. `.\` / `./` 不折。** 守卫条件写的是 `if (!s.includes('..')) return s`——
路径里只有单个 `.` 时整行原样返回，`FOLD_DOT1_RE` 根本没机会跑。

```
<盘符>:/Apps/./Deepseek/secret.ini    → 曾 exit=0
<盘符>:\Apps\.\Deepseek\secret.ini    → 曾 exit=0
```

**B. 穿越段的上级目录含逗号/竖线/空格时不折。** `FOLD_RE` 的中间段排除了
`, | 空格 ( )`，这些字符在目录名里是合法的，于是整段不参与折叠。

```
<盘符>:\a,b\<上溯两级>\Apps\Deepseek\x     → 曾 exit=0
```

**C. 无盘符相对穿越。** `<上溯两级>\Apps\Deepseek\x` 前面没有盘符，前两条规则要求
以 `盘符:` 开头，匹配不到。

修法：守卫放宽到 `includes('.')`；新增 `FOLD_DOT1_RE` 删整段 `.`；
`FOLD_RE` 中间段只排除引号/反引号/分号（它们是字符串与语句边界，跨过去会把两段文本粘一起）；
新增第 7 条规则抓无盘符相对穿越。

**第 7 条规则的边界字符集刻意不含反斜杠**，这是本轮最容易踩死的点：

```
行首 / 空格 / 引号 / 括号 / 逗号 / 等号之后出现 <上溯两级>\Apps\Deepseek  → 报
<盘符>:\Qt\<上溯两级>\Apps\Deepseek                                       → 不报
```

后者是文档里的占位示例。把反斜杠放进边界，确实能抓到更多写法，
但会立刻误报文档占位——**那就是为盖一个洞开另一个洞**，复核上一轮正是这么撞上来的。

### 覆盖范围（写清楚，不再靠加规则）

本扫描器**覆盖**：

| 形态 | 说明 |
|---|---|
| 三种斜杠写法 | 单斜杠 `H:/`、双反斜杠 `H:\\`、四重反斜杠 `H:\\\\` |
| `.` 单点段 | 任意位置，折叠后判定 |
| `..` 穿越 | 含上级目录名带逗号/竖线/空格的情况，含双层与盘符根 |
| 无盘符相对穿越 | `<上溯两级>\Apps\Deepseek`，要求前面是边界字符 |
| 大小写 | 规则自带 `i`，全小写写法同样命中 |
| 编码 | UTF-8、UTF-16LE（宽字符）、latin1（窄字符） |
| BOM | 只剥 BOM 字符，第一行照扫 |

**不覆盖**（已定为契约边界，不再往里加规则）：

| 写法 | 例子 | 为什么不覆盖 |
|---|---|---|
| 8.3 短名 | `H:\Apps\DEEPSE~1\secret.ini` | 需要实时查询该机文件系统才能还原，扫描器是静态文本工具 |
| 环境变量展开 | `%HOMEDRIVE%\Apps\Deepseek\x` | 同上，需要知道运行时的环境 |
| UNC 路径 | `\\server\share\Apps\Deepseek\x` | 目标主机未必是本机，语义不同 |

**不加规则的理由不是懒，是加了会更糟**：复核实测过一条与盘符无关的签名规则
（`(?:Apps|DEEPSE~1)[\\/]+(?:Deepseek|DEEPSE~1)[\\/]+`），三种写法都能抓，
但它会把文档里的占位示例也报出来，真实仓库立刻 4 处命中。
**这就是第六层的生成方式**：加一条规则 → 误报一处文档 → 给文档开一个洞 → 洞又漏掉真实路径。

而且这三种写法真要藏，任何人都能用 `String.fromCharCode` 拼出来绕过。
**扫描器是发布前的粗筛，不是防线**；它的价值在于「常见的脱敏失误不会溜过去」，
不在于穷举所有等价写法。

### 反向守卫：占位写法不许误报

对抗样本 37 → **49 项**，新增 12 条：6 条正斜杠/反斜杠/单点/逗号/竖线/空格，
3 条无盘符相对穿越，3 条**反向守卫**（文档占位 `<盘符>:\Qt\..\..\Apps` 不许误报、
真实盘符穿越照常报、折叠不得改变不含点段的普通路径）。

**关于「报干净」的手法，也改了**：以前是先写结论再写文件，中间还提交，
扫描的是旧快照。现在规矩是——**所有文件写完之后才跑扫描，报干净必须同时附
`git rev-parse --short HEAD` 与当时的 `git status --porcelain`**。

整体自测 **PASS 8 / FAIL 0**；`tests/scan-paths.test.mjs` 14 项、
`tests/scan-paths-adversarial.test.mjs` 49 项全过。

## README 标注版本指引

`README.md` 新增「装哪个版本」一节：**新装用 0.2.1**，0.1.0 是早期版本
（缺三重叠证据、sidecar 落窗口标题与绝对路径、原生助手不含前台事件钩子），
留在索引里只为让已装 0.1.0 的用户能正常更新。

按复核意见：**0.1.0 不下架**（索引已指向干净提交，下架只会让早期用户装不上），
**不重建仓库**（五个旧 commit 靠 SHA 仍可达是事实，但带出去的是工作目录路径，
没有密钥、没有隐私主体、没有项目名，重建要作废全部下载地址，不值）。

## v0.2.1 脱敏补丁（七处残留）

0.2.0 发布后做了第二轮外部复核，查出七处没清干净的残留。前六处是复核指出的，
第七处是自查时发现的。

### 1. `cordis.patch.yml` 注释里留着本机绝对路径

第 18 行有个注释掉的示例，写的是打包那台机器上的真实路径：

```yaml
# shotsDir: <你的目录>/silent-shots
```

这一行会跟着包进到每个使用者的插件目录里。改成占位符示例。

### 2. 索引里 0.1.0 指向的提交带着项目名

`site/index.json` 原本把 0.1.0 的来源写成 `35c7b7e`。那个提交是历史重写之前的，
其 `index.js` 里有一行把目标应用名当作说明写进了注释。历史重写后本地已无此对象，
但 GitHub 上按 SHA 仍可直接访问。

真正的 0.1.0 干净包是从 tag `v0.1.0` = `0b9b27a` 打出的（哈希已比对一致）。
索引已改指 `0b9b27a`。

**遗留说明**：改索引只是撤掉一个入口，`35c7b7e` 在 GitHub 上按 SHA 仍可达。
要彻底消除只能重建仓库并更换全部下载地址，这一步等用户定。

### 3. 安装副本与源码仓不一致

本机安装副本缺 `scripts/interactive-fixture.mjs`，且三个开发脚本是旧版，
带项目名与本机盘符，共 6 处。自测因此 5 通过 1 失败。

已整体同步。同步后源码仓与安装副本都是 **PASS 6 / FAIL 0**。开发脚本不进包，
对外无影响，但「本机实测通过」这个说法必须建立在同步后的副本上。

### 4. 文档里的 exe 尺寸过期

README 与 DELIVERY 都写 14336 B，实际（加前台事件钩子后）是 16384 B。已对齐。

### 5. 证据文件记录计算机名

`writeSidecar` 直接把 `process.env.COMPUTERNAME` 写进 sidecar 的 `host` 字段。
sidecar 只落在本机，但 Bot 一旦整份贴出来就连机器名一起贴出去。

改为 `machineTag()`：把机器名做 sha256 取前 12 位。既保留「能区分是不是同一台
机器」这个用途，又读不出原名。字段名从 `host` 改成 `machine`。

实证（真实 `COMPUTERNAME` 存在的前提下）：

```
COMPUTERNAME 存在: true
sidecar 里出现机器名次数: 0
有 host 字段: false
machine 字段: 76c93f632976
machineTag() 一致: true
```

### 6. 索引条目、包内文件数与文档数字的连带更新

版本号 0.2.0 → 0.2.1；索引加 0.2.1 条目。

### 6b. sidecar 里的 `png.file` 带着完整本机路径（自查发现）

同一类问题：`png.file` 原本写绝对路径，其中必含用户名。收窄成文件名——
sidecar 与 PNG 同目录同名，拿到文件名就能找到，复核够用。新增 `redactPath()`，
18 项 evidence 用例覆盖（含「不许出现落盘目录的绝对路径」这条断言）。

### 7. `tests/load.test.mjs` 把本机 DSH 安装路径写死在公开仓库里（自查发现）

原第 36 行：

```js
const { assertSupportedJsonSchema } = await import(
  'file:///<安装目录>/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
)
```

这行把打包那台机器的 DSH 安装目录结构跟着公开仓库一起发了出去。

改成四级查找，都不写死路径：

1. 环境变量 `DSH_TOOLS_ENTRY` 指到具体文件
2. 按包名 `import('@deepseek-ai/dsh-tools')`
3. 沿 `DSH_INSTALL_DIR` 的祖先逐层找（它指的是 `@deepseek-ai/dsh` 包本身，
   兄弟包 `dsh-tools` 在上层 `node_modules` 里）
4. 从 node 可执行文件逐层往上翻

四条都不中就用内置等价检查兜底，并打印要怎么指路。三种情况实测：

```
A) 自动探测        → 宿主校验器  …/dsh-tools/lib/index.js        exit=0
B) 去掉 DSH_INSTALL_DIR → 未找到，用内置等价检查兜底            exit=0
C) 显式指到不存在路径   → 未找到，用内置等价检查兜底            exit=0
```

并加了一条守卫：测试文件自身不许出现 `file:///X:/…` 或引号包起来的盘符绝对路径
（注释里举例不算）。反向验证过——注入一行硬编码路径后立刻报
`tests must not hardcode a machine-specific absolute path`，还原后恢复 `exit=0`。

### 自测

```
--- tests/load.test.mjs: PASS exit 0 66ms
--- tests/e2e.test.mjs web: PASS exit 0 2068ms
--- tests/foreground.test.mjs: PASS exit 0 101ms   （17 项）
--- tests/evidence.test.mjs: PASS exit 0 1251ms   （18 项）
--- tests/web-interactive.test.mjs: PASS exit 0 18391ms（10 项）
--- tests/qt-route.test.mjs: PASS exit 0 54ms     （14 项，1 项按设计跳过）
PASS 6
FAIL 0
```

安装副本同步后同样 `PASS 6 / FAIL 0`。

## 本轮修掉的五个真实缺陷（2026-12-07 15:20–16:00）

五个都不是假想，是实测撞出来的，每个都留了回归测试。

### 1. `package.json` 的 BOM 让插件从会话里静默消失

DSH 重启后 `silent_screenshot` 报 `unknown tool`，源码与安装副本版本都是 0.2.0，
模块能直接 import（`OK exports: apply,inject,name`）。`plugin_manager list_bundles` 给出原文：

```
{"name":"dsh-silent-capture","availability":"missing",
 "error":{"code":"operation-error",
          "diagnostic":"Unexpected token '\ufeff', \"\ufeff{\r\n    \"n\"... is not valid JSON"},
 "rows":[]}
```

`package.json` 头三字节 `EF BB BF`；对照 `llm-key-pool\package.json` 是 `7B 0A 20`（无 BOM）。
去掉 BOM 后立刻变成 `availability:"profile"`、`rows:[{"rowId":"silent-capture",...}]`、
`version:"0.2.0"`。

**规矩**：`package.json` 一律不带 BOM；`qt.ps1` 反之必须带 UTF-8 BOM（PowerShell 5.1
无 BOM 时按 ANSI 读，中文注释乱码会弄坏 `Add-Type` 内联 C#）。两条都有测试守着
（`tests/qt-route.test.mjs` 前两项）。

### 2. Qt 目标不出图时，插件拿目录里的旧图顶替

现场：Qt 路线返回一个和本轮无关的旧图尺寸（`1440x900 / 348886 B`），打开一看是**更早那张网页夹具图**，
不是本轮目标。同一个 hash 在更早的 `web-*.png` 上出现过。

两个根因：

- `scripts/qt.ps1` 第 321–322 行 `@(Get-ChildItem -Path $Out -Filter "*$GrabPattern" |
  Sort-Object LastWriteTime)` —— 把目录里**所有** png 收回来，不区分是不是本轮产出。
- `index.js` 第 546 行 `res.images.reduce(...)` 取最新那张，于是挑中了目录里的旧图。

修法（双过滤）：

- `qt.ps1`：目标启动**之前**建 `$baseline`（`FullName → LastWriteTimeUtc.Ticks`），
  收图时只留「不在基线里 或 mtime 比基线新」的。
- `lib/qt.js`：`startedAt` / `finishedAt` 时间窗二次过滤（`lo = startedAt-5000`、
  `hi = finishedAt+5000`），并新增 `freshImagesDropped` 报出丢弃数。
- 顺手把 JSON 行提取改成先剥 BOM 再 `startsWith('{')`，BOM 类问题不再漏。

验证：目录里 37 张旧 png，修复后返回
`ok=false / exitCode=0 / images=0 / freshImagesDropped=0 /
notes=["no png produced in ... (exit=0)"]`。修复前它会从这 37 张里挑一张。

**规矩**：目标不出图就诚实报错，绝不拿旧图顶上。宁可失败也不编造成功。

### 3. `--grab-prefix` 缺结尾分隔符，图被写到父目录（最隐蔽的一个）

现象：Qt 目标报 `qt route produced no image (target exit 0)`，两个 `--state` 都零产出，
看起来像它自己坏了。

真相：目标的 `--grab-prefix` 是**文件名前缀**语义，它直接做字符串拼接
`prefix + "main.png"`。传 `...\.shots` 会得到
`...\.shotsmain.png` —— 图确实出了，但落在 `.shots` 的**上一级**，
文件名还长成 `.shotsmain.png` 这种谁都不认识的样子。
插件在 `.shots` 里当然找不到，于是报「目标没出图」，把责任推给了目标。

现场证据：插件根目录出现了一个未被 git 跟踪的
`.shotsmain.png`，打开就是目标的真实界面。

实测对照（同一个目标、同一套参数，只差一个反斜杠）：

```
--grab-prefix <dir>      → 出图=0，目录为空，文件被拼到父目录
--grab-prefix <dir>\     → 出图=1，main.png 正常落在目录里，界面完整
```

修法：新增 `normalizeGrabArgs()`，在参数**传给目标之前**给目录型参数
（`--grab-prefix` / `--screenshot-dir` / `--out` / `--output` / `--save-dir`）补结尾分隔符。
同时修掉 `qtPrefixDir()` 的反向误判：以分隔符结尾的值直接当目录，不再多退一级。
`ensureTrailingSep` 的启发式要小心 —— `.shots` 这种点开头的隐藏目录不能被当成
「带扩展名的文件名」（第一版就是这么错的，测试立刻抓住）。

**规矩**：凡是把路径交给外部程序拼接的参数，都得按对方的语义规范化，
不能假设对方会自己补分隔符。

### 4. `qt.ps1` 被我自己的编辑弄掉了 BOM

编辑后头三字节变成 `23 20 51`（`# Q`）。已用 `UTF8Encoding($true)` 补回 `EF BB BF`，
Parser 报语法 OK。这就是第 1 条的反面，同一类问题。

### 5. Electron 抓完留下孤儿进程，后来自己抢了用户前台

现场：Qt 路线跑完后自检报

```
前台自检：AppA(16888) -> electron(30112)
归属链：30112 < 45064 < 9092 < 32080 < 27728 < 11256 < 10956 < 1460
结论：我方抢了一次前台，已还原给 AppA(16888)（算擦边，如实报出）
```

一开始以为是 Qt 抢的。查进程启动时间才发现 `30112` 是**上一次 Electron 抓图
（15:56:39）留下的**：`child.kill()` 在 Windows 上只对父 pid 做 `TerminateProcess`，
Electron 的 GPU / renderer / utility 子进程会全部变成孤儿留下来，带窗口的那个
过一阵自己冒到前台。

修法：`lib/electron.js` 收尾改用 `killTree()` —— `taskkill /PID <pid> /T /F`
（`/T` 走父链递归），失败再退回 `process.kill`。收尾调用两次：一次立刻、一次在
等 1.5s 之后（父进程先死时子进程会被重新挂到别的父上）。

验证（前后对比，只看我自己的夹具进程）：

```
抓图前 我的夹具进程数: 0
抓图后 我的夹具残留数: 0
目标应用残留数: 0
结论: 零残留 —— killTree 生效
```

同时澄清一个误判：系统上一直有 9 个**别的项目**的常驻 electron，
它们不是插件漏掉的，之前把它们算进「残留」是错的。

**规矩**：插件既然承诺「不打扰」，就不能把自己制造的进程丢下不管 ——
自己起的每个进程，收尾时都要连树一起收干净。

### 6. 读不到前台时，自检把「无法自证」说成了「与我无关」

发版前最后一遍复验撞到的。Qt 目标 `exit 0` 之后屏幕上已经没有前台窗口，
原生助手仍回 `ok:true`，但 `hwnd` / `pid` 都是 0。插件把 `after` 当成
「读到了 pid 为 0 的另一个程序」，于是判定 `changedByOthers=true`，结论写成：

```
前台自检：Photoshop(17688) -> ?(0)
归属链：(空)
结论：前台换过，但换到的是别的程序自己切的，与本次抓图无关
```

这与预设正好相反：这一刻其实是**读不到**，必须报「无法自证」。
把「无法自证」粉饰成「与我无关」，等于替自己开了一张没做过的免责证明。

修法：把原生助手的应答统一走 `normalizeForegroundSample()`，`pid=0` 直接判为
`available:false` + `error: no foreground window at sample time (pid 0)`，
判定层据此走 `attributable=false` 分支。`describeNode` 也不再渲染出 `?(0)`。
组装逻辑同时从 `index.js` 挪进 `lib/foreground.js` 的 `foregroundReport()`，
让它能被纯函数测试钉住 —— 新增 `tests/foreground.test.mjs` 7 项，
其中「pid=0 不得变成 changedByOthers」是这条的直接回归。

**规矩**：三态，不是两态。「没抢」和「抢了」之外还有「没读到」，
后者必须原样说出来，不能并进任何一个看起来干净的结论。

## Qt 实测（修复后，原始输出）

```
qt 路线出图：<插件目录>\.shots\qt-*.png
1470x1080  44964 B  sha256_16=<见证据 sidecar>  4400ms
前台自检：AppA(32820) -> AppA(32820)
归属链：32820 < 11256 < 10956 < 1460
窗口集：30 → 30 个可见窗口，屏幕内新增 0、屏幕外新增 0
时间线：17 次采样 / 4237ms，我方占据前台 0ms
结论：前台没动过，没打扰使用者
挪出屏幕 2 个窗口：Qt683ScreenChangeObserverWindow 25,25 1920x1025 -> -20000,0;
                   Qt683QWindowIcon 783,306 995x757 -> -20000,0
注册表 dark 原值 1(int) 已还原 true
前台采样 30 次，目标 exit 0
```

打开确认是目标应用的真实界面（完整界面元素都在），不是白屏、不是旧图。

目标自身的 QML `TypeError` 警告仍然存在，但它不影响抓图 —— 之前把它误判成
「目标自身回归导致抓不出图」，实际根因是上面第 3 条的路径拼接。


## v0.2.0 增量

两个 P0 能力落地，共 20 个测试、五套自测全绿。

### P0-A 护城河：三重叠证据

前两版只有抓图前/后两次点采样，漏两种打扰：中途抢了又还回去（前后一样看不出来）、
弹窗不做前台（前台没变但屏幕上多了东西）。补两层：

| 证据 | 实现 | 抓什么 |
|---|---|---|
| 前台自检 | `lib/foreground.js` | 前后的前台 pid + 归属链 + 是否我方抢了 |
| 窗口集 diff | `lib/evidence.js` + agent `top` | 抓图前后全可见顶层窗口按 hwnd 集合差 |
| 全程时间线 | `lib/evidence.js` + agent `watch` | 250ms 采样一次前台，抓瞬时抢占 |

再加 `.evidence.json` sidecar 落在 PNG 旁边，结论可事后复核。
任一证据指向打扰就 `ok:false`，不粉饰。

窗口 diff 必须分级（实测教训）：Qt 把窗口挪到屏幕外后 `IsWindowVisible` 仍为 `true`，
只数个数会把自己的窗口误报成打扰。所以按屏幕内外 × 是否我方五级判定。

native agent 新增两个子命令：`top`（全窗口快照）、`watch <intervalMs> <maxMs>`
（JSON-lines 时间线，只输出摘要行约 150B）。exe 从 11776 → 14336 字节
（后来加前台事件钩子后为 16384 字节，见缺陷 8）。

**踩过的坑**：`watch` 初版每帧输出全窗口（32 窗约 5KB）撑爆 4KB 管道，父子死锁；
改摘要行、全量窗口只靠前后两次 `top`。另修了重定向时中文窗口标题乱码
（`Console.OutputEncoding = new UTF8Encoding(false)`；修复前中文全变成 `???`，
修复后能正确输出 `<中文文件名> @ <缩放> % (<模式>)`）。

### P0-B 能力纵深：网页交互

Bot 做界面验收最常问的不是「这页长什么样」，而是「点一下之后长什么样」。
`actions` 让交互在**无头渲染进程内**完成 —— 没有可见窗口，也就无从抢前台。

支持 `click` / `type`（含 `clear`，会把 value 读回）/ `press` / `waitForSelector` /
`waitMs` / `scrollTo` / `evaluate`，逐步执行、每步结果进 `actionsRun`、失败指名第几步。

另有 `clipSelector`（元素截图）、`waitForSelector`、`scrollToBottom`（懒加载）、
`emulation`（colorScheme / locale / timezone / mobile / userAgent / headers / cookies）。

**踩过的坑**：
- `waitForSelector` 原置于 actions 之前 → 等一个还没被点击创建的元素，必然 30s 超时
- 移动端 `innerWidth=980` 不是缺陷：页面无 `<meta viewport>` 时 Chrome 按移动端规则
  回落 980 布局宽（真机同），测试断言改到「触屏 + 移动 UA」上；顺带补了默认移动 UA
- 宿主 schema 校验器拒绝 `additionalProperties:{type:'string'}`，只能写 `true`
- 单次 `scrollTo(bottom)` 只加载最后一屏，必须按 0.8 视口高分步滚

### v0.2.0 三类实测（原始输出）

#### 网页路线

```
web 路线出图：...\.shots\web-20261207-151846.png
1440x900  348886 B  sha256_16=da932a70a89153f5  1768ms
前台自检：chrome(25396) -> AppA(16208)
归属链：16208 < 11256 < 10956 < 1460
窗口集：28 → 28 个可见窗口，屏幕内新增 0、屏幕外新增 0
  窗口集零新增（28 → 28 个可见顶层窗口）
时间线：7 次采样 / 1610ms，我方占据前台 0ms
  时间线 7 次采样（跨度 1610ms）内，我方进程从未占据前台
结论：前台换过，但换到的是别的程序自己切的，与本次抓图无关
```

`sha256_16` 与 12-04、v0.1.0 那几轮完全一致 —— 无头渲染是确定性的。
前台从 chrome 变 AppA 是用户自己在切，自检正确归因为「别人的账」。

#### Electron 路线

```
electron 路线出图：...\.shots\electron-20261207-151850.png
1899x1106  662760 B  sha256_16=e6a84f01eada2541  3355ms
窗口集：28 → 28 个可见窗口，屏幕内新增 0、屏幕外新增 0
时间线：13 次采样 / 3189ms，我方占据前台 0ms
窗口 visible=false focused=false size=1899x1106
Electron v43.8.7
```

#### Qt 路线

```
qt 路线出图：...\.shots\qt-20261207-151905.png
1470x1080  43052 B  sha256_16=bcce2168f977f111  6395ms
前台自检：DeepSeek Harness(17296) -> DeepSeek Harness(17296)
窗口集：28 → 28 个可见窗口，屏幕内新增 0、屏幕外新增 0
时间线：25 次采样 / 6347ms，我方占据前台 0ms
挪出屏幕 2 个窗口：Qt683ScreenChangeObserverWindow 25,25 1920x1025 -> -20000,0; Qt683QWindowIcon 783,306 995x757 -> -20000,0
位置还原 false
注册表 dark 原值 1(int) 已还原 true
备注 some windows had already closed before position restore
```

Qt 抓图字节会随界面内容变（多个字节数都出现过），不是不稳定 ——
目标界面有实时内容。已开图确认是真实界面，非白屏。

#### 交互能力实测

```
=== A. 交互 + 证据层 ===
1000x700  144626 B  sha256_16=366887af4d6940f2  1840ms
窗口集：31 → 31 个可见窗口，屏幕内新增 0、屏幕外新增 0
时间线：7 次采样 / 1601ms，我方占据前台 0ms
动作 3 步：click=#btn → type=#q → waitMs=250

=== B. 元素截图 ===
420x104  5496 B  sha256_16=a556dd7056a87411
动作 2 步：click=#btn → waitMs=150

=== C. 懒加载 + 整页 ===
1000x1587  405440 B  sha256_16=54ad1bb1eb1ef448
```

元素图人工看过：420×104 正好是卡片尺寸，绿色，文字「已点击 1 次 / 卡片变绿了，
说明真实鼠标事件进了页面。」—— 点击真的进了页面，不是只派发了事件。
懒加载图人工看过：6 块全部从灰色「等待加载」变成彩色「已加载」。
输入回读 `value="静默抓取"`、`value="静默抓取真机验证"`。

### 反向验证（证明检测不是摆设）

```
$ node scripts/verify-negative.mjs
=== A. 窗口 diff 归因（窗口全程在屏幕外，用户看不到）===
[3] 挪到屏幕外：from=640x420@300,300 to=640x420@-20000,0 stoleForeground=false
[4] 终点：可见窗口 29 个；新增 1（屏幕内 0 / 屏幕外 1）
    + WindowsForms10.Window.8.app.0.34f5582_r6_ad1 640x420@-20000,0 pid=20912 ours=true offscreen=true
[5] 判定：1 个新增窗口全部在屏幕外，且都是我方的（挪出屏幕的），用户看不到
OK: diff 认出了我方窗口，且全程在屏幕外（零打扰）
反向验证结论: PASS —— 检测真的在工作
```

```
$ node scripts/verify-negative.mjs --steal
=== B. 前台抢断归因（会短暂抢占前台）===
[1] 抢之前前台: DeepSeek Harness(17296)
[2] 子进程父链: 6652 < 4772 < 41348 < 39992 < 8644 < 17296 < 11256 < 10956 < 1460  含本进程: true
[3] 故意抢前台：ok=true now=window-fixture(6652)
[5] 判定：stole=true attributable=true restored=true restoredBy=DeepSeek Harness(17296)
[7] 最终前台: DeepSeek Harness(17296)
OK: 自检报出了「我方抢前台」
反向验证结论: PASS —— 检测真的在工作
```

两段都是在反驳同一种假检测：一个永远输出 `stole=false` 的自检。
**B 段会短暂抢前台，所以默认不跑** —— 任何实测都不得打扰用户前台。

### v0.2.0 已知限制

1. **`waitForSelector` 在 `actions` 之后解析**，不是之前。它描述「动作做完后应出现什么」。
2. **移动端仿真下 `innerWidth` 可能是 980**（页面无 `<meta viewport>` 时 Chrome 的正确行为）。
3. **`emulation.headers` 在宿主 schema 里只能写 `additionalProperties: true`**。
4. **`actions` 里的选择器找不到就报错，不静默跳过** —— 假成功比失败更难查。
5. **Qt 抓图字节天然会变**（界面有实时内容），不要用字节数判断是否白屏，要开图看。
6. **sidecar 中文在 PowerShell 5.1 里用 `Get-Content` 会显示乱码**，那是 PS 按 GBK 读
   UTF-8 的显示问题，文件本身正确；用 node/现代工具读正常。
7. **目标退出那一刻可能读不到前台**（`pid=0`）。这时 `attributable=false`、结论写
   「无法自证」，不会被说成「别人切走的」。见上面第 6 条缺陷。
8. **`bin/silent-capture-agent.exe` 改了 C# 源码就必须重编**（`csc /target:exe /optimize+`，
   当前产物 16384 B）。源码注释里也不带任何本机路径。

## v0.1.0（已发版）

**对外发版（建 GitHub 仓库、建 Release、上传服务器、线上真装）已交「插件·发版」执行。**

## 一句话

给 Bot 一个工具 `silent_screenshot`，不抢前台、不动鼠标键盘，就能拍到真实渲染画面。
三类目标：网页（无头浏览器）、Electron（隐藏窗口）、Qt/原生窗口（挪屏外）。

插件名 `dsh-silent-capture`。

## 三类目标实测（2026-12-07 本轮重跑，原始输出）

### 网页路线

```
png: { "file": "...\\.shots\\web-20261207-102708.png",
       "width": 1440, "height": 900, "bytes": 348886,
       "sha256_16": "da932a70a89153f5", "elapsedMs": 1888 }
foreground: { "before": "Feishu(30184)", "after": "Feishu(30184)",
              "chain": "30184 < 30956", "attributable": true,
              "stole": false, "changedByOthers": false,
              "restored": false, "restoredBy": "not-needed",
              "conclusion": "前台没动过，没打扰使用者" }
detail: "页面标题 Silent Capture Fixture\n视口 1440x900\n浏览器 chrome.exe"
```

测试页由渐变底、12 色块、中文字形、Canvas 2D 与 SVG 波形组成 —— 白屏或掉字体会立刻露出来。
`sha256_16=da932a70a89153f5` 与 12-04 那轮完全一致，说明无头渲染是确定性的，不是每次换个样。

### Electron 路线

```
png: { "file": "...\\.shots\\electron-20261207-103001.png",
       "width": 1899, "height": 1106, "bytes": 662760,
       "sha256_16": "e6a84f01eada2541", "elapsedMs": 2005 }
foreground: { "before": "CrossDesk(33608)", "after": "CrossDesk(33608)",
              "chain": "33608 < 27908", "attributable": true,
              "stole": false, "changedByOthers": false,
              "restored": false, "restoredBy": "not-needed",
              "conclusion": "前台没动过，没打扰使用者" }
detail: "页面标题 Electron Fixture\n地址 http://127.0.0.1:55431/\nElectron v43.8.7\n目标 electron.exe\n窗口 visible=false focused=false size=1899x1106"
```

`visible=false focused=false` 是关键：窗口全程没显示过、也没拿到焦点，画面照样完整。
`sha256_16=e6a84f01eada2541` 与 12-04 那轮一致 —— 隐藏窗口渲染同样是确定性的。

### Qt 路线

```
png: { "file": "...\\.shots\\qt-20261207-103014.png",
       "width": 1470, "height": 1080, "bytes": 42666,
       "sha256_16": "e2347afabded28cd", "elapsedMs": 5609 }
foreground: { "before": "CrossDesk(33608)", "after": "CrossDesk(33608)",
              "chain": "33608 < 27908", "attributable": true,
              "stole": false, "changedByOthers": false,
              "restored": false, "restoredBy": "not-needed",
              "conclusion": "前台没动过，没打扰使用者" }
detail: "挪出屏幕 2 个窗口：Qt683ScreenChangeObserverWindow 51,51 1920x1025 -> -20000,0; Qt683QWindowIcon 783,306 995x757 -> -20000,0
         位置还原 false
         注册表 dark 原值 1(int) 已还原 true
         前台采样 55 次，目标 exit 0
         备注 some windows had already closed before position restore"
```

两个顶层窗都挪走了 —— 只挪最大的会露出 `Qt683ScreenChangeObserverWindow`。
注册表 `dark` 原值是 **int 1**，跑完还原成同一个值（带 `--light` 参数抓图会把深色改成浅色，
不还原就等于改了用户设置）。`位置还原 false` 见限制第 7 条，不是失败。

## 反向验证（证明检测真在工作，不是永远说「没抢」）

故意让工具在抓图中途抢一次前台，自检必须报出来。最近一次原始输出（12-07，钩子上线后）：

```
victim: pid=44628 hwnd=3486140 640x420
原始前台: chrome(25396)

=== 调用 silent_screenshot（中途被抢前台） ===
[中途抢前台] ok=true now=window-fixture(44628)
web 路线出图：...web-20261207-171314.png
1200x800  272552 B  sha256_16=f3ec44d95a6fc122  2167ms
前台自检：chrome(25396) -> window-fixture(44628)
归属链：44628 < 45396 < 38228 < 13780 < 10516 < 36560 < 1140
窗口集：31 → 31 个可见窗口，屏幕内新增 0、屏幕外新增 0
  窗口集零新增（31 → 31 个可见顶层窗口）
时间线：8 次采样 / 1878ms，我方占据前台 0ms
结论：我方抢了一次前台，已还原给 chrome(25396)（算擦边，如实报出）

foreground.stole = true
foreground.before = chrome(25396)
foreground.after  = window-fixture(44628)
归属链 = 44628 < 45396 < 38228 < 13780 < 10516 < 36560 < 1140
还原前台: ok=true now=chrome(25396)

反向验证（工具层）: PASS —— 工具如实报出了「我方抢前台」
```

`stole=true`，且归属链一路追到 `36560`（DeepSeek Harness 本身）——
证明这条检测不是摆设。

**这一轮之前它是 FAIL 的。** 加钩子之前的同一条测试：

```
时间线：9 次采样 / 2145ms，我方占据前台 0ms
  时间线 9 次采样（跨度 2145ms）内，我方进程从未占据前台
结论：前台没动过，没打扰使用者
foreground.stole = false
反向验证（工具层）: FAIL —— 工具没报出来
```

抢前台确实发生了（`now=window-fixture(42720)` 写在输出里），但 9 次 250ms 轮询
全部落在用户窗口上，整段抖动被采样间隙吞掉，工具于是回答「没打扰」。
这是假阴性，跟「永远说没抢」在结果上没有区别。修法见已知限制第 11 条：
`SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` 把每次激活都记下来，行里用 `src:"event"`
与轮询行区分。修完 `tests/evidence.test.mjs` 新增两条回归守住这块：
钩子命中必须计入 `oursSeen`、结论要写明「由前台事件钩子抓到」；没有钩子命中时不许虚报。

**这条测试按设计会短暂抢前台**，所以它不在默认自测里跑，必须显式 `--with-negative`。
全队硬规矩是任何实测都不得打扰用户前台。

## 前台自检的判据

不能只比「抓图前后前台是不是同一个窗口」——别的程序自己会抢前台
（实测跑脚本期间两个无关应用之间来回换过三次，与截图无关），那样会误报。

正确判据：**新的前台进程是不是我们自己起的进程树里的**，沿 `ParentProcessId` 追 12 层。

| 情况 | 判定 |
|---|---|
| 前后同一个 pid | `stole=false`，没动过 |
| 变了，但新前台不在我方进程树 | `stole=false, changedByOthers=true`，别人的账 |
| 变了，且新前台在我方进程树 | `stole=true` —— 如实报出并尝试还原 |
| 还原失败 | 调用**报错**，不返回 `ok:true` |
| 读不到前台 | `attributable=false`，如实说「无法自证」，绝不当成没抢 |

本轮 Electron 与 Qt 两条路线的前台是 `CrossDesk(33608)`，与 12-04/12-05 那两次的
`Feishu(36052)` 不同 —— 说明自检读的是当下的真实前台，不是缓存或写死的值。

## 已知限制

1. **Qt 路线必须给目标自带的抓图参数**（`grabArgs`）。Qt 没有通用外部抓图办法：
   hidden 与 `QT_QPA_PLATFORM=offscreen` 都报 `item's window is not visible`；
   `PrintWindow` 在 D3D 渲染上 geom-fail 且句柄数百毫秒内失效。不给就明确报错。
2. **hidden 下 CDP 截图会超时**，所以 Electron 必须走原生 `capturePage`。不是可选优化。
3. **Qt 窗口确实在屏幕上存在过一瞬间**（起窗到挪走之间）。这条是「挪开」不是「不建」。
4. **前台自检依赖 `bin/silent-capture-agent.exe`**（随包分发）。缺了它 `attributable=false`，
   工具会如实说「无法自证」，不会说「没打扰」。
5. **`ELECTRON_RUN_AS_NODE=1` 会让 Electron 路线静默失效。** 有这个变量时 `electron.exe`
   退化成普通 node，`require('electron')` 永远拿不到。插件起进程前会显式删掉它。
6. **`NODE_OPTIONS=--require` 里路径必须用正斜杠。** 反斜杠会被当转义符吃掉，
   报 `Cannot find module 'H:AppsDeepseek...'`。插件内部已转。
7. **只支持 Windows。** 前台自检和 `SetWindowPos` 都是 Win32 API。
8. **网页路线需要系统装有 Chromium 内核浏览器**（Chrome 或 Edge），不捆绑浏览器。
   可用 `DSH_SILENT_CAPTURE_BROWSER` 指定。
9. **`index.js` 不得 import `@deepseek-ai/*`** —— profile 插件的 peer 依赖解析不到。
   工具定义用纯对象形态 + 原生 JSON Schema。`test.mjs` 第一条查死这点。
10. **Qt 位置还原可能返回 `false`**：辅助窗口（`Qt683ScreenChangeObserverWindow`）在目标
    退出前先自己关了。这不是失败：目标已经 `exit 0`，主窗口随进程消失，位置还原自然无从谈起。
11. **时间线是「轮询 + 事件钩子」两路**。只靠 250ms 轮询会漏掉一闪而过的前台切换 ——
    反向验证就撞上了：抢前台确实发生，但 9 次采样全部落在用户窗口上，工具误报「没打扰」。
    现在 `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` 记录每一次激活，行里带 `src:"event"`
    区分来源。轮询给稳定基线，钩子补瞬时抖动，两者都不能省。

## 实测确立的技术结论

同一页面四种姿态（Electron）：

| 姿态 | `capturePage` | `page.screenshot`(CDP) | 抢前台 |
|---|---|---|---|
| hidden | ✓ 123 KB | ✗ 超时 | 否 |
| offscreen | ✓ 123 KB | ✓ 123 KB | 否 |
| minimized | ✓ 123 KB | ✗ 超时 | 否 |

四组 `distinctColors` 均 1766/1767、非白像素 87.5%，与 visible 完全一致 ——
隐藏窗口渲染出的是同一张画面。

结论：默认 `hidden + capturePage`。比 offscreen 干净（不占屏幕坐标、不进任务栏），
比 minimized 稳（不会被误还原）。

Qt 侧：hidden 与 offscreen 都不出图；挪到屏幕外那张与屏幕内那张像素逐项一致（1619 vs 1623 色）。

## 自测命令

```
node test.mjs                        # 发版判据用：跑 load + web，输出 PASS n / FAIL 0
node test.mjs --quick                # 只跑 load（不启浏览器）
node test.mjs --with-negative        # 额外跑反向验证（会短暂抢前台后还原）
node test.mjs --only load,web        # 指定子项

node tests/load.test.mjs                          # 单独跑：加载 + 宿主 schema 校验 + 零依赖查死
node tests/e2e.test.mjs web                        # 网页端到端（自己起测试页）
node tests/e2e.test.mjs electron <electron.exe> <app.cjs>
node tests/e2e.test.mjs qt <qt-app.exe> "<grabArgs>" <cwd>
node tests/verify-negative.test.mjs                # 反向验证
```

`test.mjs` 是发版流水线第 1 步的入口：`scripts/release.mjs` 只认插件根目录下的
`/^test.*\.mjs$/`，且要求输出里有 `PASS <n>` 与 `FAIL <n>`。
`test.mjs` **不进发布包** —— 它依赖 `tests/` 与 `scripts/fixture-server.mjs`，
这些按号池先例不随包分发。

## 结构

```
index.js                      工具注册（纯对象，零 @deepseek-ai 依赖）
test.mjs                      发版自测入口（不进包）
lib/png.js                    PNG 头读数（零依赖）
lib/foreground.js             前台观测 / 归属链 / 判定 / 还原
lib/web.js                    无头 Chromium + 最小 CDP 客户端
lib/electron.js               hidden 窗口 + capturePage
lib/qt.js                     Qt 路线（含 grabArgs 目录解析）
scripts/electron-hook.cjs     注入 Electron 主进程的抓图 hook
scripts/qt.ps1                Qt 挪屏外 + 三样还原
native/SilentCapture.Agent.cs 原生前台探针（fg/chain/restore/windows/move）
native/WindowFixture.cs       反向验证靶子
bin/                          编译产物
```

## 发版状态（本地五步全过）

```
node scripts/release.mjs --plugin silent-capture --publish --no-upload --install-from silent-capture
```

```
[1/5 自测]  OK  test.mjs  PASS 2  FAIL 0  exit 0  1886ms
[2/5 打包]  OK  tgz dsh-silent-capture-0.1.0.tgz  37,857 字节  sha256 7221e3e34b83…
            OK  包内 13 个文件与提交 63a6069 逐字节一致
            OK  包内 CRLF 0 处
[3/5 索引]  OK  已写入 site/index.json（1 个版本）
            OK  官方校验器 OK
[4/5 上传]  OK  本地 24 个文件齐备且哈希自洽（含官网 19 个资源）
[5/5 真装]  OK  按索引规格装成功 1084ms
            OK  profile 树里已挂上条目：- id: silent-capture
            OK  磁盘版本 dsh-silent-capture@0.1.0
            OK  13 个文件与发布包逐字节一致
            OK  从 site/latest/dsh-silent-capture-0.1.0.tgz 装成功 615ms，版本 0.1.0
结论：五步全过
```

包：`dsh-silent-capture-0.1.0.tgz` 37,857 字节
sha256：`7221e3e34b8374184bae23c6e19c2d2a885e3d466ade76bdad67ed4af4eb8b83`
提交：`63a6069e0c5f5782a4b3f301eb1e2b784e666115`

包内 13 个文件（运行时真正用到的，不含测试与开发脚本）：

```
index.js  package.json  README.md  LICENSE  cordis.patch.yml
lib/png.js  lib/foreground.js  lib/web.js  lib/electron.js  lib/qt.js
scripts/electron-hook.cjs  scripts/qt.ps1
bin/silent-capture-agent.exe
```

不带进包：`native/`（C# 源码，已编译进 bin）、`bin/window-fixture.exe`（反向验证靶子）、
`scripts/foreground.ps1` 与 `scripts/window.ps1`（PowerShell 备份实现，运行时走原生助手）、
`scripts/fixture-*`、`scripts/run-*.mjs`、`tests/`、`test.mjs`。

## 「发现」检索已验证

用 DSH 真实代码路径（`parseMarketIndex` + `MarketSearch`）跑本地索引：

```
node scripts/verify-discover.mjs site/index.json dsh-silent-capture
```

```
[3] parseMarketIndex   OK   plugins=2
[4] compatible   dsh-silent-capture@0.1.0 -> git+https://github.com/Alexfoohao/dsh-silent-capture.git#63a6069…
[5] OK   查询 "静默抓取"     1 条  dsh-silent-capture
[5] OK   查询 "抓图"         1 条  dsh-silent-capture
[5] OK   查询 "截图"         1 条  dsh-silent-capture
[5] OK   查询 "不抢前台"     1 条  dsh-silent-capture
[5] OK   查询 "silent"       1 条  dsh-silent-capture
[5] OK   查询 "screenshot"   1 条  dsh-silent-capture
[5] OK   查询 "headless"     1 条  dsh-silent-capture
[5] OK   查询 "工具"         1 条  dsh-silent-capture
[5] OK   查询 ""             2 条  （浏览全部）
[5] OK   查询 "zzzznonexistent"  0 条
```

索引里 `metadata.keywords` 显式列了 14 个词 —— 只靠 title/description 是搜不到的
（「发现」是字面切词，中文按相邻两字切）。

## 交给发版（已完成的部分 vs 剩下的）

已就位：
- `site/index.json` 条目（`metadata.category: tools`、14 keywords、commit 指向 `63a6069`）
- `site/latest/` 与 `site/packages/` 的 tgz + `.sha256` 边车
- `site-content.mjs` 条目、`site/icons/silent-capture.svg`、`site/shots/silent-capture/*.png` 三张真实抓图
- `node scripts/site.mjs --check` 四页全部「一致」

剩下（交「插件·发版」）：
1. 建 GitHub 仓库 `Alexfoohao/dsh-silent-capture`（public）
2. 首次推送 `main` 分支（**`git push` 在 pwsh 前台会挂住，用 `Start-Job` 包一层**）
3. `node scripts/release.mjs --plugin silent-capture --publish`（不带 `--no-upload` / `--install-from`）
4. 建 Release `v0.1.0` 并传附件
5. 上线后 `index-validator/live.mjs` + 线上 `verify-discover.mjs` 复核

---

## 第六批验收原始输出（2026-12-10）

工具名 `silent_screenshot`。版本 0.2.1（未对外发版）。
本文件是大肥鱼 2026-12-10 要的「落盘痕迹」：验收原始输出不只在聊天里。

---

### 一、自测总账

源码根 `<仓库>\`：

```
PASS 10
FAIL 0

全部通过：10 项
```

安装副本 `<DSH_HOME>\plugins\silent-capture\`：

```
PASS 10
FAIL 0

全部通过：10 项
```

十项分别是：load / web / foreground / evidence / interactive / qtroute /
scan / adversarial / pngsample / targets。

反向验证 `tests/verify-negative.test.mjs` 按设计不进默认自测（它会短暂抢前台），
需显式 `--with-negative` 才跑。第六批另有专门的 Qt 反向验证，见下。

### 二、加载测试（安装副本）

```
registered 3 tool(s):
  silent_screenshot
systemPrompt sections: tool:silent_screenshot
OK —— 模块可加载，工具可注册，schema 通过宿主校验，render 可用
```

### 三、三条路线实测

### 3.1 网页 / 本地 HTTP 服务（无头浏览器，零窗口）

```
route=web
```

网页路线不开任何窗口：用宿主已有的 Chromium 走 CDP，截图在渲染进程里完成。
实测前台自检恒为「没动过」，因为从头到尾没有窗口被创建。

### 3.2 Electron（hidden 窗口 + capturePage）

```
[electron 默认姿态] 3123ms
  png 1329x866 150874 B sha16=d9ccdc195c7c8665
  text.read=false chars=0 source=-
  前台自检：前台没动过，没打扰使用者
  PASS 默认关闭

[electron 开 readText] 3123ms
  png 1329x866 150874 B sha16=d9ccdc195c7c8665
  text.read=true chars=18 source=renderer DOM
  内容：Electron 夹具 / 真实渲染画面
  前台自检：前台没动过，没打扰使用者
  PASS 读到渲染进程文字

ALL OK
```

`text.read=false` 是默认值：正文回读会带出页面里的用户数据，抓图只要那张画。

### 3.3 Qt / 原生窗口（就地透明 + 应用自带抓图）

```
qt 路线出图：<DSH_HOME>\plugins\silent-capture\.shots\qt-YYYYMMDD-HHMMSS.png
1350x930  61406 B  sha256_16=d880ea8b31cf8dbd  3289ms
前台自检：DeepSeek Harness(872) -> DeepSeek Harness(872)
归属链：872 < 5012 < 8260 < 1376
窗口集：32 → 32 个可见窗口，屏幕内新增 0、屏幕外新增 0
  窗口集零新增（32 → 32 个可见顶层窗口）
时间线：15 次采样 / 3162ms，我方占据前台 0ms
  时间线 15 次采样（跨度 3162ms）内，我方进程从未占据前台
结论：前台没动过，没打扰使用者
挪出屏幕 2 个窗口：Qt683ScreenChangeObserverWindow 177,177 1920x1025 -> layered alpha=0 (stayed at 177,177 1920x1025); Qt683QWindowIcon 823,356 915x657 -> layered alpha=0 (stayed at 823,356 915x657)
位置还原 false
前台采样 35 次，目标 exit 0
备注 some windows had already closed before they could be restored
```

**这两行措辞是旧的，代码里已经改好了。** 说明见第六节。

### 四、Qt 第六批：layered 方案（就地透明）

### 4.1 为什么必须改

用户 2026-12-10 定下硬规：任何工具唤起的窗口只许出现在屏幕 1，
**不允许负数 x**。原「挪到 -20000 离屏」不再合规。

Qt 路线一直靠这个。它是唯一一条窗口必须真实可见的路线：
`grabToImage` 硬要求窗口可见，hidden 与 `QT_QPA_PLATFORM=offscreen`
都报 `item's window is not visible`。所以不能像网页和 Electron 那样干脆不开窗。

替代方案：窗口照常建出来，一出现就设三个扩展样式。

| 样式 | 作用 | 少了会怎样 |
|---|---|---|
| `WS_EX_LAYERED` + alpha=0 | 对用户全透明 | 窗口明晃晃盖在用户屏幕上 |
| `WS_EX_TRANSPARENT` | 鼠标穿透 | 用户点击被这个看不见的窗口吃掉 |
| `WS_EX_NOACTIVATE` | 永不接受激活 | 起窗那一瞬抢前台（实测 4/8） |

对 DWM 它仍是可见窗口，`grabToImage` 从自己的 FBO 渲染出图，完全不受影响。

### 4.2 出图正确性：逐像素比对

字节数会骗人（压缩器对同一批像素可以有不同输出），所以写了个最小 PNG
解码器逐像素比。

```
A: 1350x930 ch=4 bytes=60937      ← 旧 -20000 方案
B: 1350x930 ch=4 bytes=62196      ← 新 layered 方案
总像素: 1255500
不同像素: 2016  (0.1606%)
最大通道差: 210   平均通道差: 0.101
A 采样色彩数: 649   B 采样色彩数: 649
采样色彩交集: 649 / 649  (100.0%)
差异包围盒: x 87~604  y 105~538
```

差异全落在夹具的实时时钟那几行（y=513~534 命中最多），加上标题抗锯齿抖动。
采样色彩集合 649/649 完全一致 —— 是同一画面，不是画错。

### 4.3 关键发现：NOACTIVATE 才是止住抢前台的开关

第一版只加了 LAYERED + TRANSPARENT：

```
mode=layered  runs=8          ← 只有透明，没有 NOACTIVATE
  抢前台次数     : 4/8
  抢了但还回去了 : 4/8
  没出图的       : 0/8
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 0
  耗时           : min=2312 max=2564 avg=2452ms

mode=move  runs=8             ← 旧方案，对照组
  抢前台次数     : 0/8
  抢了但还回去了 : 0/8
  没出图的       : 0/8
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 16          ← 违规点在这里
  耗时           : min=2329 max=2825 avg=2482ms
```

**透明的窗口如果留在屏幕内，Windows 照样在创建时把前台交给它。**
挪出屏幕反而不会 —— 这正是 Electron 那条路早就踩过的坑
（`setFocusable(false)` 才是真正起作用的）。

加上 `WS_EX_NOACTIVATE` 之后：

```
mode=layered  runs=8
  抢前台次数     : 0/8
  抢了但还回去了 : 0/8
  没出图的       : 0/8
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 0
  耗时           : min=2345 max=2469 avg=2403ms

mode=layered  runs=10
  抢前台次数     : 0/10
  抢了但还回去了 : 0/10
  没出图的       : 0/10
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 0
  耗时           : min=2296 max=3145 avg=2413ms
```

两次共 18 次：零抢前台、零屏幕内窗口、零负坐标、全部出图。

### 4.4 反向验证：证明自检不是永远说「没抢」

把 NOACTIVATE 从 Hide 里去掉（其余不变），跑 8 次：

```
  run 1: stole=true restored=true ok=true addedOnScreen=0
  run 2: stole=true restored=true ok=true addedOnScreen=0
  run 3: stole=true restored=true ok=true addedOnScreen=0
  run 4: stole=true restored=true ok=true addedOnScreen=0
  run 5: stole=true restored=true ok=true addedOnScreen=0
  run 6: stole=true restored=true ok=true addedOnScreen=0
  run 7: stole=true restored=true ok=true addedOnScreen=0
  run 8: stole=false restored=false ok=true addedOnScreen=0

去掉 NOACTIVATE 后 runs=8
  抢前台次数     : 7/8
  抢了但还回去了 : 7/8
  出了图的       : 8/8

RESULT 反向验证通过 —— 去掉防护后自检确实报出了抢前台，说明检测在工作
```

7/8 报出来，且 7 次全部还原成功。这条证明前台自检真的在测。

### 4.5 还原验证：不能留一个隐形窗口在用户桌面上

这个必须单独验。夹具抓完图就自杀，窗口关闭，还原代码走
「IsWindow 为假 → 什么都不做」那条路，等于没验到。
而常驻应用（那种抓完图窗口还活着的） —— 如果还原失效，
用户桌面上会永久留一个全透明、鼠标穿透、点不动的假窗口，比弹窗更糟。

用自建 WinForms 窗口当替身（不能用记事本：Win11 记事本是打包应用，
PID 会跳，按 pid 找窗口找不到）：

```
screen: 3840x2160
window: 450,450 960x630
before: exStyle=0x50100 hadAlpha=False alpha=-
on main screen before: True

  ok   layered 位已设  [exStyle=0x80D0120]
  ok   transparent 位已设  [0x20]
  ok   noactivate 位已设  [0x8000000]
  ok   alpha 已归 0  [alpha=0]
  ok   窗口仍 IsWindowVisible  [可见性没被改掉]
  ok   位置没动（留在屏幕内）  [450,450 960x630]
  ok   在主屏范围内  [0<=450, 1410<=3840]

  ok   exStyle 完全回到原值  [before=0x50100 after=0x50100]
  ok   layered 位已清  [exStyle=0x50100]
  ok   noactivate 位已清  [exStyle=0x50100]
  ok   transparent 位已清  [exStyle=0x50100]
  ok   位置仍在原处  [IsWindow]
  ok   前台没变  [5128 -> 5128]

ALL OK
```

`0x80D0120` → `0x50100`，三个位全清、精确回到原值。

注：`alpha 回到不透明 [alpha=0]` 这行看起来矛盾，其实是
`GetLayeredWindowAttributes` 在窗口已无 LAYERED 位时返回值失去意义。
真正判据是 exStyle 完整回到 `0x50100`。

### 4.6 屏幕尺度：必须用物理像素

这台机器两屏都是 150% 缩放。不做 DPI 适配读到的是逻辑像素 2560x1440，
而真实可寻址的是物理像素 3840x2160。判「窗口在不在主屏」用错尺度，
会把 3000px 宽的窗口误判成越界。

`qt.ps1` 里改用 `SetProcessDPIAware()` + `GetSystemMetrics` 现读，不写死：

```
screen: {"x":0,"y":0,"w":3840,"h":2160}
```

判据：`0 <= x 且 x+宽 <= 3840`（y 同理）。

### 4.7 顺手修掉一处同类违规

`scripts/electron-hook.cjs` 的 `SC_HOOK_OFFSCREEN` 默认值也是 `-20000`。
虽然 Electron 默认姿态是 `opacity`（不走这个分支），但默认值是负数仍不合规。
改成 `20000`，效果相同（Chromium 同样判不可见），但不出现负坐标。

### 五、本批文件哈希（源码根）

```
scripts/qt.ps1                23931 B  BOM     A87EE5E45C98F159
lib/qt.js                      7440 B  no-BOM  07B3F19F0C57209D
index.js                      53530 B  no-BOM  DF398A3E5A832D67
scripts/electron-hook.cjs     19543 B  no-BOM  F037BC513DF2018E
lib/electron.js                       no-BOM  720938A2E1B84D3D
package.json                   2003 B  no-BOM  6CE24506DC5B039F
```

`scripts/qt.ps1` 必须带 UTF-8 BOM：PowerShell 5.1 会按 ANSI 读无 BOM 文件，
中文注释乱码会弄坏 `Add-Type` 内联 C#。**`edit` 工具重写会丢 BOM，改完必须复核前三字节。**

`package.json` 必须无 BOM：带 BOM 会让 DSH 把插件判成 `availability:"missing"`，
工具从会话静默消失。

### 六、已知问题：措辞改动要重启 DSH 才生效

第六批把 Qt 的措辞从「挪出屏幕」改成「就地对 N 个窗口置透明」，
文件已改并同步安装副本，但工具调用仍返回旧措辞：

```
挪出屏幕 2 个窗口：... -> layered alpha=0 (stayed at 177,177 1920x1025)
位置还原 false
```

**根因是模块缓存，不是代码没改到：**

```
DSH(872) 启动时间 : 2026-12-10 13:56:54
index.js 文件时间  : 2026-12-10 15:11:00
```

进程在文件改完前就已启动，`import` 结果被缓存。核对确认安装副本含新逻辑：

```
含 '就地对'          : True
含 hideMode 透传     : True
含 '外观已还原'      : True
```

单独跑分支逻辑，新措辞正确：

```
就地对 2 个窗口置透明（未移动、未出屏幕）：Qt683ScreenChangeObserverWindow 177,177 1920x1025; Qt683QWindowIcon 823,356 915x657
外观还原：目标窗口在还原前已关闭，无外观需要还原
```

重启 DSH 后再调一次即可看到新措辞。数据本身全部正确 —— 抢前台 0ms、
屏幕内新增 0、18 次零打扰，这些没受影响。

### 七、已知限制

1. **只支持 Windows。** 前台自检靠 Win32（`GetForegroundWindow`、
   `ParentProcessId` 追溯），其他平台没有这套实现。
2. **Qt 必须由目标程序自带抓图参数。** 插件不能凭空从任意 Qt 程序拿图：
   `grabToImage` 需要应用自己的代码配合，插件负责的是把窗口藏好、
   把参数拼对、把图找回、把外观还原。
3. **Qt 窗口会在屏幕上创建。** 一出现就设成全透明 + 鼠标穿透 + 不接受激活。
   实测 18 次：用户可见窗口 0、抢前台 0、负坐标 0。窗口对象技术上存在于
   屏幕坐标内，但对用户不可见、不可点、不夺焦点。
   （早前公告写的「短暂出现过一刻、是挪开不是不建」已不适用，第六批改掉了。）
4. **网页路线需本机已装 Chrome 或 Edge。** 没装就没有可用的无头 Chromium。
5. **Electron 必须给显示面才能出图**，所以是 `opacity(0)` 不是真隐藏：
   窗口技术上存在一刻。`offscreen` 与 `hide` 都实测给空 buffer。
6. **`restoredMove: false` 在夹具场景是正常的。** 目标抓完图即退出、窗口已关闭，
   没有外观需要还原。不能报成还原失败，也不该含糊成 true。

### 八、研发期脚本（不发布）

`package.json` 的 files 清单只有 15 条，以下脚本不在其中：

- `scripts/window.ps1`
- `scripts/verify-negative.mjs`
- `scripts/run-electron.mjs`

`test.mjs` 也依赖不随包分发的 `tests/` 与 `scripts/fixture-server.mjs`，
所以同样不进 files 清单（第 1 步在源码目录运行不受影响）。

`.shots/` 与 `.runs/` 不进交付。

## 第九批：私密桌面的窗口可见性（2026-12-11）

### 一、修掉的那处断链

silent_launch 把目标放在自己那张私密桌面上，但找窗口一直走 EnumWindows ——
那只枚举调用线程所在的桌面。结果是目标明明在跑，silent_screenshot_targets
一个窗口都返回不了，「启动 → 查找 → 抓取」断在中间。大肥鱼清单 P0-2。

补上另一半：原生助手新增 SnapshotDesktop(name)（OpenDesktopW +
EnumDesktopWindows + CloseDesktop，权限只要 DESKTOP_READOBJECTS）与
desktop 子命令；evidence.snapshotWindows(desktop) 支持指名桌面；	argets
工具加 desktop 参数。默认（不传）仍然只看用户桌面 —— 那是「屏幕上多了什么」
这条判据的基础，不能改。

### 二、实测原始输出

夹具 in/window-fixture.exe，私密桌面名 SCDesk_7948_1_639325701967391600：

```
启动前: 用户桌面 40 个窗口
启动: pid=52732  desktop=SCDesk_7948_1_639325701967391600  stillRunning=true
      addedOnScreen=0  stoleForeground=false  用户桌面 40->40

按桌面名 SCDesk_7948_1_639325701967391600: available=true count=3
  我方: UAC_InputIndicatorOverlayWnd 3693,2013 75x75 title=""
  我方: UAC Input Indicator 3693,2013 75x75 title=""
  我方: WindowsForms10.Window.8.app.0.34f5582_r6_ad1 450,450 960x630 title="起找抓链路"

插件推断: 私密桌面 3 个窗口里筛出 1 个目标
  我方目标: [native] window-fixture(52732) usable=false

用户桌面: count=40  其中我方 pid 的=0

结论: 起 → 找 → 抓 链路已通 —— 私密桌面上找得到目标，用户桌面上没有它
收尾后私密桌面: available=false（随进程消失，符合预期）
```

usable=false 的 reason 原文：原生窗口：本插件只提供 electron / qt / web 三条路线，
这扇窗需要先用 PrintWindow 类工具或换成 web 路线 —— 这是设计上如实标的限制，
不是缺陷：
ative 表示「认出来了是什么」，不表示「我能抓它」。

不存在的桌面名：vailable=false、error=could not open desktop "..." for reading。
必须分得清「空」与「看不了」，否则调用方会把打不开当成桌面上真的什么都没有。

### 三、测试

	ests/launch.test.mjs 新增两条守门用例，源码与安装副本都跑：

```
源码:     pass 9  fail 0  skipped 0
安装副本: pass 9  fail 0  skipped 0
```

主测试 
ode test.mjs 两端都是 PASS 10 / FAIL 0。

### 四、.commitmsg.txt 被误提交

写提交信息用的临时文件此前被 git add -A 带进了仓库（提交 d986c09），
里面提到过另一个项目的名字。已从索引移除、加进 .gitignore，.msg.txt
同样处理。它从来不在 package.json 的 iles 清单里，所以**任何一个发布包
都没带过它**；也没有任何 tag 指向 d986c09。

全历史扫描仍会命中这一处（d986c097 .commitmsg.txt:17 [客户/品牌名]）。
按本文件第 98 行那条结论，不做历史重写 —— 重写不减少泄漏，代价却是让已装
用户看到的 commit 号全变。这一条如实留着，不藏。