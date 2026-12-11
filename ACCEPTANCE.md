# silent-capture 验收记录

这份文件只放**贴进去的原始输出**，不放估计值、不放总结。每节标日期与当时的代码哈希，
以后要核「当时到底跑出了什么」就翻这里。

大肥鱼 2026-12-10 的要求：别只在聊天里说跑过了，落盘。之前踩过「报跑过了但盘上无痕迹」。

---

## 2026-12-10 · 单例锁伤害与「已在运行」拦截

### 背景

做 `silent_screenshot_targets`（目标发现）时撞到的：对**已经在运行**的 Electron 应用抓图，
是「弹窗」与「失败」同时发生的最坏结果。先证，再拦。

### 夹具

`.runs\fixture-singleton\`（`main.cjs` 2377 B + `package.json` 81 B），用
`app.requestSingleInstanceLock()` 模拟真实应用，`second-instance` 里做
`restore() + show() + focus()`。

### 原始输出

```
=== 第一实例 ===
pid1=35416 hasExited=False
=== 第二实例 ===
pid2=37268 hasExited=True
=== second-instance 触发? ===
★ 触发了：second-instance-fired
=== 第一实例 stdout ===
[fixture-singleton] ready, window kept hidden
=== 第一实例 stderr ===
[fixture-singleton] second-instance received -> restoring window to front
=== 第二实例 stderr ===
[fixture-singleton] second instance exiting
```

**读法**：第二实例 `hasExited=True` 立刻退出；`second-instance` 确实被触发；
第一实例收到后做的第一件事是 `restoring window to front`。
所以抓图拿 0 字节，同时把用户正在用的窗口顶到前台。

### 拦截实现

`lib\electron.js` 的 `runningInstances(executablePath)`：`tasklist /FI "IMAGENAME eq <base>"`
`/FO CSV /NH`，解析 `^"([^"]+)","(\d+)"`。`electron.exe` 通用壳一律返回 `[]`（同一个壳跑不同应用，
无法按镜像名区分，交给调用方按 appArgs 判断）。

`index.js` 的 electron 分支在 `spawn` **之前**检查，有实例就抛错。

### 拦截实测（`.runs\verify-running-guard.mjs`）

```
=== 结果 ===
抛错? true
错误信息: node.exe is already running (11 processes). Capturing it would start a second instance, and a single-instance app answers that by restoring and focusing its existing window — the user's window would jump to the front and the capture would still come back empty. Use the web route for its pages, or close it first.
耗时 469ms

PASS 拦截在 spawn 之前就抛出了「已在运行」，没有启动任何进程

对照：不存在的 xyz.exe 在跑? false（应为 false）
PASS 对照正确：没在运行的不会被误拦
```

拿 `node.exe` 当靶子是为了安全：它此刻一定在运行，而万一拦截失效真走到 spawn，
一个没有脚本参数的 `node.exe` 只打印用法就退出，不建窗、不抢前台。

### 前后前台对比（同一轮实测）

```
before: {"ok":true,"platform":"win32","hwnd":5377568,"pid":872,"name":"DeepSeek Harness","title":"DS Bot","class":"Chrome_WidgetWin_1","rect":"1292x1398@-1286,0","chain":[872,5012,8260,1376]}
after:  {"ok":true,"platform":"win32","hwnd":5377568,"pid":872,"name":"DeepSeek Harness","title":"DS Bot","class":"Chrome_WidgetWin_1","rect":"1292x1398@-1286,0","chain":[872,5012,8260,1376]}
```

逐字节相同。

---

## 2026-12-10 · 目标发现工具实测（真实桌面）

（`silent_screenshot_targets`，在磁盘代码上用假 ctx 注册后真调用）

```
共 35 个可见窗口，筛出 6 个目标，其中现在就能抓的 1 个

✓ [web] chrome(19640) 2575x1407
  (237) <网页标题> - Google Chrome
  路径 C:\Program Files\Google\Chrome\Application\chrome.exe
  浏览器进程 chrome；给它 url 走无头浏览器，不必动用户正在用的这扇窗

· [native] Illustrator(27344) 2575x1407
  <设计稿文件名>.ai @ 50.62 % (CMYK/预览)
  路径 <APP_DIR>\Illustrator.exe
  原生窗口：本插件只提供 electron / qt / web 三条路线，这扇窗需要先用 PrintWindow 类工具或换成 web 路线

· [electron] DeepSeek Harness(872) 1292x1398
  DS Bot
  路径 <DSH_HOME>\DeepSeek Harness.exe
  这扇 Electron 窗口现在正在运行 —— 不要对它直接抓：单例锁会让已运行实例把现有窗口 restore+show+focus，把用户正在用的窗口顶到前台，而抓图只会拿到 0 字节。换做法：这道应用的页面走 web 路线（给 url），或者等应用关闭后再抓新起的实例

· [electron] electron(36748) 1440x940
  (项目窗口标题略)
  路径 <APP_DIR>\node_modules\electron\dist\electron.exe
  这扇 Electron 窗口现在正在运行 —— 不要对它直接抓：（同上）

· [qt] Weixin(5128) 1213x1093
  微信
  路径 <APP_DIR>\Weixin.exe
  Qt 窗口：必须由目标程序自带抓图参数，抓到的是目标自己画的图

· [electron] Eagle(16848) 321x295
  Eagle
  路径 <APP_DIR>\Eagle.exe
  这扇 Electron 窗口现在正在运行 —— 不要对它直接抓：（同上）

=== 结构化字段 ===
total=35 kept=6 capturable=1
schema 字段校验通过
render 空值探测通过
route=electron 过滤生效（3 个）
limit=2 生效（返回 2 个，kept=6）
filter 无匹配时返回空列表
```

**这张桌子上 6 个真目标里 5 个「已在运行」** —— 证明这条拦截不是空谈。

---

## 2026-12-10 · 三条路线回归（加拦截后确认没弄坏原有功能）

`.runs\regress-three-routes.mjs`，抓前抓后各记一次前台。

```
[web] 2002ms
  900x500 27486 B sha256_16=baf2e70a117702b7
  前: DeepSeek Harness(872) "DS Bot"
  后: electron(49688) "ARC Raiders · Map Intel"
  前台自检: 前台换过，但换到的是别的程序自己切的，与本次抓图无关

[electron] 2987ms
  1329x866 150874 B sha256_16=d9ccdc195c7c8665
  前: electron(49688) "ARC Raiders · Map Intel"
  后: electron(49688) "ARC Raiders · Map Intel"
  前台自检: 前台没动过，没打扰使用者

[qt] 2269ms
  900x620 38427 B sha256_16=fcdf71c06bf4c29e
  前: electron(49688) "ARC Raiders · Map Intel"
  后: DeepSeek Harness(872) "DS Bot"
  前台自检: 前台换过，但换到的是别的程序自己切的，与本次抓图无关

ALL OK
```

`electron` 的 `d9ccdc195c7c8665` 与上一轮验收（W73）的哈希**完全一致**，是同一张图。

### 残留检查

```
=== 抓取残留检查 ===
electron: 无（抓取结束后）
本插件相关 node: 无
qt 夹具: 无

=== 前台现状 ===
{"ok":true,"platform":"win32","hwnd":5377568,"pid":872,"name":"DeepSeek Harness","title":"DS Bot","class":"Chrome_WidgetWin_1","rect":"1292x1398@-1286,0","chain":[872,5012,8260,1376]}
```

抓取结束后仍活着的 4 个 electron 进程经 `CommandLine` 核实属于 `arc-overlay` 的常驻实例
（带 `--remote-debugging-port=9423 --user-data-dir=UD`），不是本插件残留：

```
ProcessId 49688  ParentProcessId 45012
CmdLine: "...electron.exe" --remote-debugging-port=9423 --user-data-dir=UD .

=== 有没有带 fixture-electron 的 ===
无 —— 我的夹具没留下进程
```

### 图片人工确认

`regress-electron.png`（1329x866，150874 B）已用 `read_image` 看过：中文「Electron 夹具 /
真实渲染画面」清晰，蓝紫渐变完整，不是白屏。

---

## 2026-12-10 · 自测全套

```
--- tests/load.test.mjs: PASS exit 0 81ms
--- tests/e2e.test.mjs web: PASS exit 0 2498ms
--- tests/foreground.test.mjs: PASS exit 0 230ms
--- tests/evidence.test.mjs: PASS exit 0 1524ms
--- tests/web-interactive.test.mjs: PASS exit 0 19272ms
--- tests/qt-route.test.mjs: PASS exit 0 88ms
--- tests/scan-paths.test.mjs: PASS exit 0 1307ms
--- tests/scan-paths-adversarial.test.mjs: PASS exit 0 3309ms
PASS 18 / FAIL 0                 ← targets 子项内部 18 条断言
--- tests/targets.test.mjs: PASS exit 0 67ms

PASS 9
FAIL 0
全部通过：9 项
```

（`tests/verify-negative.test.mjs` 按设计未跑：它会短暂抢一次前台，只在 `--with-negative` 时执行。）

### 本轮测试抓到的两个真 bug

1. `pickTargets` 收到含 `null` 的数组时抛 `Cannot read properties of null (reading 'proc')`
2. `silent_screenshot_targets` 的 `output.render` 被空值探测时抛
   `Cannot read properties of undefined (reading 'length')`

两个都已修，第一条与第二条各有一条用例守着。

---

## 本次代码哈希（安装目录 `<DSH_HOME>\plugins\silent-capture\`）

```
index.js                                      42554 B  4D13B7CB222299C9
lib\electron.js                               11305 B  15B880B44B591D98
lib\targets.js                                 7146 B  FA35092A7869EF26
test.mjs                                       5693 B  B838F39158D756AB
tests\targets.test.mjs                         6961 B  9B80255DA708872B
bin\silent-capture-agent.exe                  16896 B  01ED49024B5EAB30
native\SilentCapture.Agent.cs                 29367 B  D7562ABF6D07244C
scripts\electron-hook.cjs                     18245 B  3187AF5F530B5578
```

版本仍 **0.2.1**，未对外发版。

---

## 状态与已知限制

### 当前状态

- 三个工具：`silent_screenshot`、`silent_screenshot_targets`、`silent_screenshot_capabilities`
- 安装副本已同步，磁盘代码可执行
- **宿主内存里还是旧模块**：宿主 13:56:54 启动，插件 14:11:32 更新。
  要在真实工具面调用 `silent_screenshot_targets` 必须重启宿主

### 已知限制（如实写，不假装做到）

1. **只支持 Windows**
2. **Electron 必须给显示面才能出图**，所以是 `opacity(0)` 不是真隐藏 —— 窗口技术上存在一刻，
   只是完全透明、不接受焦点、不进任务栏
3. **Qt 窗口确实在屏幕上短暂出现过一刻**，是挪开不是不建
4. **Qt 路线必须由目标程序自带抓图参数**，插件不生成图
5. **网页路线需本机已装 Chrome 或 Edge**
6. **已在运行的 Electron 应用不能抓**（本次新增）：会触发单例锁，弹窗且拿不到图
7. `electron.exe` 通用壳无法按镜像名判断是否在跑，只能靠调用方给对 appArgs

---

# 第四批：窗口文字回读（2026-12-10）

## 为什么做

抓图能告诉模型「长什么样」，但判断「这页是不是我要的那一页」还得看字。
以前只回 Web 路线的前 120 字，Electron 和 Qt 一个字都没有。

## 三条路线的文字来源

| 路线 | 来源 | 实现 |
|---|---|---|
| web | 页面 DOM 的 innerText | 无头渲染进程里 CDP 取，碰不到用户桌面 |
| electron | 渲染进程 DOM | hook 里 webContents.executeJavaScript |
| qt / native | UI Automation 无障碍树 | 原生助手新增 `text <hwnd> [maxChars]` 子命令 |

UIA 走的是 .NET Framework 自带的托管包装
（`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll`，实测存在），
没有手写 COM vtable —— 槽位一错就是 AccessViolation，不值当。
先试根节点 TextPattern（富文本/文档视图一次拿到全文），不支持再遍历 Descendants 取 Name/Value。

## 默认关闭，必须显式开

参数 `readText`（默认 false）、`textLimit`（默认 4000）。

理由不是保守，是实测到的：读 explorer 窗口拿回 799 字，里面是真实文件名、
盘符路径（`Z:\品牌相关\品牌常用logo`）、网络共享名（`\\<共享主机>`）、
用户整个文件夹结构。抓图只是要一张画，把这些倒给模型属于超出请求范围。
要文字就显式说。

## web 路线实测原文

```
[web 默认（不读文字）]
  png 800x400 21282 B
  text.read=false chars=0 source=-
  PASS 默认关闭，未读任何文字

[web 开 readText]
  png 800x400 21282 B
  text.read=true chars=57 source=page DOM
  内容：静默抓取 · 文字回读验证 这一行是正文，模型不用看图就应该能读到。 项目甲 · 已完成 项目乙 · 进行中 提交
  PASS 读到了真实正文

ALL OK
```

## electron 路线实测原文

```
[electron 默认] 3410ms
  png 1329x866 150874 B sha16=d9ccdc195c7c8665
  text.read=false chars=0 source=-
  前台自检：前台没动过，没打扰使用者
  PASS 默认关闭

[electron 开 readText] 2903ms
  png 1329x866 150874 B sha16=d9ccdc195c7c8665
  text.read=true chars=18 source=renderer DOM
  内容：Electron 夹具 / 真实渲染画面
  前台自检：前台没动过，没打扰使用者
  PASS 读到渲染进程文字

ALL OK
```

两图哈希完全相同（`d9ccdc195c7c8665`）—— 读文字不影响出图，这条是刻意对照过的。

## qt 路线实测原文

```
=== 1. 正对照：用 explorer 证明 UIA 读文字这条路是通的 ===
  窗口: 品牌常用logo 和 4 个其他选项卡 - 文件资源管理器
  chars=199 elements=26 error=[]
  前 80 字: 品牌常用logo / 详细信息窗格 / 科拓生物logo-左右组合-cmky-带R标.ai / ...
  PASS UIA 能读到真实窗口文字

=== 2. Qt 路线跑一次（开 readText），看前台与残留 ===
  耗时 2579ms
  png 1350x930 62645 B sha16=6a26fc185225b3e2
  我方占前台 0ms（采样 10 次，跨度 1849ms）
  屏幕内新增窗口 0 个
  前台自检：前台换过，但换到的是别的程序自己切的，与本次抓图无关
  text.read=true chars=0 source=accessibility tree
  text.error=the window exposes 1 elements but none carry text (typically Qt/QML drawn text, which does not enter the accessibility tree)
  PASS 前台没动过
  PASS 屏幕内无新增窗口
  PASS 宽高比 1.452 与夹具设计一致（1350x930，DPI 缩放后）

=== 3. Qt/QML 的读不到，报的是什么 ===
  PASS 报的是「目标不暴露文本」，指到了真实原因

=== 4. 残留检查 ===
  qt 夹具残留: 无

ALL OK
```

第 2 段那句「前台换过，但换到的是别的程序自己切的」正是归属链判据在干活：
如果只比「前后前台是否相同」，这里就会误报成我方抢了前台。

## Qt 读不到正文是真的限制，不是读失败

Qt Quick / QML 的 `Text` 元素不进入 UIA 无障碍树。实测对照：

- 自建 QML 夹具（只有裸 Text）：`exposes 1 elements but none carry text`
- 真实 Qt 客户端（QML，带交互控件）：读到 48 字、9 个元素
  —— `<窗口标题> / 系统菜单栏 / 最小化 / 最大化 / 关闭 / <账号名> / <按钮名>`
  （只有控件名，没有正文）

结论：QML 里带 accessible name 的控件能读到，画出来的 Text 读不到。
原生助手为此把「空」分成两句话报，不含糊成一句：

- 树里有元素但都没名字 → `the window exposes N elements but none carry text (typically Qt/QML drawn text, which does not enter the accessibility tree)`
- 树本身就是空的 → `the accessibility tree is empty (window not ready, or it exposes nothing)`

## Qt 文字必须在目标活着时读

Qt 目标抓完图就自己退出，窗口随之消失，之后再读只能拿到「窗口不存在」。
所以 qt.ps1 在轮询循环里、第一次找到窗口那一刻借原生助手读一次，
读到的放在 `windowText` 里带回。这不是设计选择，是时序上唯一可行的位置。

## 本批文件哈希

```
index.js                             46632 B  no-BOM  5F6A3C08EFA06EFB
lib\electron.js                      11711 B  no-BOM  D89258A22DD864AB
lib\web.js                           23690 B  no-BOM  27E6153EF311814D
lib\qt.js                             6648 B  no-BOM  55CACA6ED63FDBA5
scripts\electron-hook.cjs            19124 B  no-BOM  5B67489AD5A454EB
scripts\qt.ps1                       17396 B  BOM     6701B78AD57D18DA
bin\silent-capture-agent.exe         19968 B  no-BOM  40648106D0197E78
native\SilentCapture.Agent.cs        37184 B  no-BOM  56BC0CF5F39C8363
```

`scripts\qt.ps1` 必须带 UTF-8 BOM（PowerShell 5.1 按 ANSI 读无 BOM 脚本，
中文注释乱码会弄坏 Add-Type 内联 C#）。本次编辑后又丢过一次 BOM，
已补回并核过前三字节 `239,187,191`。

`package.json` 的 files 清单 14 条已逐条核过全部存在。

## 全套自测

```
PASS 9
FAIL 0
全部通过：9 项
```

其中 `tests/scan-paths-adversarial.test.mjs` 内部 `pass 49 / fail 0`，
`tests/targets.test.mjs` 内部 `PASS 18 / FAIL 0`。

## 已知限制（本批新增两条）

8. **Qt / QML 目标读不到 Text 正文**：QML 的 Text 元素不进入无障碍树，
   只能读到带 accessible name 的控件（按钮、输入框、菜单项）。
   要正文得让目标自己导出，或改用截图 + 视觉模型看。
9. **文字回读默认关闭**：读到的内容含真实文件名、盘符路径、网络共享名，
   必须显式 `readText: true` 才取。

---

# 第五批：空帧检测与换姿态重试（2026-12-10）

## 为什么做

抓图最容易骗人的失败不是报错，是「成功返回一张白图」。页面还没渲染完、
窗口刚建出来还没画、Electron 某姿态给了空显示面，都会得到尺寸正常、
内容全白或近乎纯色的图。字节数不为 0，光看大小判不出来，模型还会拿它当真。

## 怎么判

自己解码 PNG 采样像素，不装图像库：PNG 的像素数据就是 deflate 压缩的扫描线，
Node 自带 zlib，解开 + 反滤波（filter 0~4）不到一百行，零依赖。
按步长跳着取（最多 2 万像素），毫秒级。

三项信号，任意两项成立才判空：

| 信号 | 阈值 | 抓什么 |
|---|---|---|
| distinctColors | 3 种以内 | 一两个色块铺满，页面没长出来 |
| dominantRatio | 99.5% 以上 | 单一颜色压倒性占比 |
| nonWhiteRatio | 0.2% 以下 | 几乎全白 |

**为什么要投票而不是单看白色比例**：白底黑字的极简页面天然 97% 是白，
单看这一项会把它误杀成空图，然后每次抓图都白白多抓一遍。
实测那页是 171 种颜色、主色 97%，靠另外两项把它捞回来了。

透明像素按白算 —— `opacity(0)` 抓到窗口若真没画东西，通透区视觉上就是白。

## 重试策略

抓空后自动再抓一次（`retryOnBlank` 默认 true，只重试一次）：

- web：等待时间翻倍，让它自己长完
- electron：姿态退回 `opacity(0)`（offscreen / hide 在显示面没建立时会静默给空 buffer）
- qt：无姿态可换，拉长出图等待

重试仍空就**如实报空**，不假装成功。

## 实测原文

### 单元测试（11 项）

```
  ok   纯白图：采样出的就是白
  ok   左黑右白图：非白比例约一半
  ok   四个象限四色：distinctColors 是 4
  ok   全透明图按白算（opacity(0) 那种）
  ok   filter Sub（1）解码正确
  ok   纯白图判空
  ok   纯单色（非白）也判空
  ok   真实页面那种图不判空
  ok   白底一行黑字（极简页面）不判空
  ok   采样不出来时不判空（宁可放过，不误杀）
  ok   非 PNG 输入不抛，返回 ok:false

PASS 11 / FAIL 0
```

### 端到端

```
[纯白页]
  png 600x400 1551 B
  blank.empty=true attempts=2 recovered=false
  reasons=["1 distinct colours","100.0% is a single colour","100.0% is white"]
  色彩数=1 主色占比=100% 白色占比=100%
  PASS 认出来了
  PASS 重试过了（共 2 次）

[白底黑字极简页]
  png 600x400 12550 B
  blank.empty=false attempts=1
  色彩数=171 主色占比=97% 白色占比=97%
  PASS 没有误判
  PASS 只抓一次，没有多余开销

[纯白页 + retryOnBlank:false]
  blank.empty=true attempts=1
  PASS 只抓一次，开关生效
  PASS 仍然如实报空

[前台自检汇总]
  纯白页: stole=false addedOnScreen=0 oursMs=0
  极简内容页: stole=false addedOnScreen=0 oursMs=0

ALL OK
```

注意那个对照：极简页白色占比 97%，和纯白页一样"很白"，
但色彩数 171 vs 1 把两者分开了。这就是投票判据的价值。

## 自测

```
PASS 10
FAIL 0
全部通过：10 项
```

`pngsample` 子项已加进 test.mjs（原来 9 项，现 10 项）。

连跑 5 轮全套 + 4 个可疑子项各 6 次，共 34 次运行全部绿。

**一次未能复现的失败**：中途出现过一次 `PASS 8 / FAIL 1`。
那是加 pngsample 之前的 9 项时期，当时输出被截断没抓到是哪个子项。
之后 34 次运行都没再出现，怀疑是与时序有关的偶发（web-interactive 启浏览器、
qtroute 读进程状态）。**这条如实记在这里，不当它没发生。**

## 踩到的两个坑（都是我的操作错误，记下来）

1. **package.json 被写空过一次**：用 PowerShell 的 `-replace` 做插入时，
   字符串拼接先抛了 `-ireplace 运算符只允许后面包含 2 个元素`
   （因为 `+` 被当成了 `-replace` 的第三个参数），但写文件的语句已经执行。
   已从备份恢复并用 `ConvertTo-Json` 重建，15 条 files 逐条核过全部存在。
   教训：改结构化配置不要用正则替换，读写走 JSON 解析。
2. **qt.ps1 的 BOM 编辑后又丢过一次**：改完必须复核前三字节是不是 239,187,191。
   已补回。

## 本批文件哈希

```
index.js                             52156 B  no-BOM  C81C9632A3D0D942
lib/png-sample.js                     8103 B  no-BOM  CBDE034015AE7D12
tests/png-sample.test.mjs             5972 B  no-BOM  56774E41156686BE
package.json                          2003 B  no-BOM  6CE24506DC5B039F  15 条 files 全存在
```

## 已知限制（本批新增一条）

10. **空帧判据是统计推断，不是理解**：一条横线的页面、纯色设计的页面会被判空。
    这种情况 `blank.empty=true` 仍会照实返回图，调用方看到标记后自己判断，
    不会因为判空就不给图。宁可标出来，不可悄悄吞掉。

---

# 第六批：Qt 路线合规改造 —— 不挪屏幕，就地透明（2026-12-10）

## 起因：新规则让原做法失效

用户 2026-12-10 定下硬规：任何 Bot/工具唤起的窗口只许出现在屏幕 1，
**不允许负数 x**，原「挪到 -20000 离屏」不再合规。

Qt 路线一直靠这个。它是唯一一条「窗口必须真实可见」的路线：
grabToImage 硬要求窗口可见，hidden 与 QT_QPA_PLATFORM=offscreen 都报
`item's window is not visible`。所以不能像网页和 Electron 那样干脆不开窗。

## 替代方案：留在原地，改成全透明

窗口照常建出来，一出现就设三个扩展样式：

| 样式 | 作用 | 少了会怎样 |
|---|---|---|
| `WS_EX_LAYERED` + alpha=0 | 对用户全透明 | 窗口明晃晃盖在用户屏幕上 |
| `WS_EX_TRANSPARENT` | 鼠标穿透 | 用户点击被这个看不见的窗口吃掉 |
| `WS_EX_NOACTIVATE` | 永不接受激活 | 起窗那一瞬抢前台（实测 4/8） |

对 DWM 它仍是可见窗口，grabToImage 从自己的 FBO 渲染出图，完全不受影响。

## 出图正确性：逐像素比对，不看字节数

字节数会骗人（压缩器对同一批像素可以有不同输出），所以写了一个最小 PNG
解码器逐像素比。新方案 62196 B vs 旧方案 60937 B，看起来差不少，实际：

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

## 关键发现：真正阻止抢前台的是 NOACTIVATE，不是透明

第一版只加了 LAYERED + TRANSPARENT。8 次统计结果出乎预料：

```
mode=layered  runs=8          ← 只有透明，没有 NOACTIVATE
  抢前台次数     : 4/8
  抢了但还回去了 : 4/8
  没出图的       : 0/8
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 0

mode=move  runs=8             ← 旧方案，对照组
  抢前台次数     : 0/8
  抢了但还回去了 : 0/8
  没出图的       : 0/8
  屏幕内新增窗口 : 0 个（合计）
  出现负数坐标的 : 16          ← 违规点在这里
```

**透明的窗口如果留在屏幕内，Windows 照样在创建时把前台交给它。**
挪出屏幕反而不会 —— 这正是 Electron 那条路早就踩过的坑
（`setFocusable(false)` 才是真正起作用的，只调 showInactive 没用）。

加上 `WS_EX_NOACTIVATE` 之后：

```
mode=layered  runs=8   抢前台 0/8   出图 8/8   屏幕内 0   负坐标 0   平均 2403ms
mode=layered  runs=10  抢前台 0/10  出图 10/10 屏幕内 0   负坐标 0   平均 2413ms
```

两次共 18 次，零抢前台、零屏幕内窗口、零负坐标、全部出图。

## 反向验证：证明自检不是永远说「没抢」

把 NOACTIVATE 从 Hide 里去掉（其余不变），跑 8 次：

```
  run 1: stole=true  restored=true ok=true addedOnScreen=0
  run 2: stole=true  restored=true ok=true addedOnScreen=0
  run 3: stole=true  restored=true ok=true addedOnScreen=0
  run 4: stole=true  restored=true ok=true addedOnScreen=0
  run 5: stole=true  restored=true ok=true addedOnScreen=0
  run 6: stole=true  restored=true ok=true addedOnScreen=0
  run 7: stole=true  restored=true ok=true addedOnScreen=0
  run 8: stole=false restored=false ok=true addedOnScreen=0

去掉 NOACTIVATE 后 runs=8
  抢前台次数     : 7/8
  抢了但还回去了 : 7/8
RESULT 反向验证通过 —— 去掉防护后自检确实报出了抢前台，说明检测在工作
```

7/8 报出来，且 7 次全部还原成功。这条证明前台自检真的在测，
不是写死返回 false。

## 还原验证：不能留一个隐形窗口在用户桌面上

这个必须单独验。夹具抓完图就自杀，窗口关闭，还原代码走
「IsWindow 为假 → 什么都不做」那条路，等于没验到。
而常驻应用（Qt 客户端那种）抓完图窗口还活着 —— 如果还原失效，
用户桌面上会永久留一个全透明、鼠标穿透、点不动的假窗口，比弹窗更糟。

所以用自建 WinForms 窗口当替身（不能用记事本：Win11 记事本是打包应用，
PID 会跳，按 pid 找窗口找不到），把整套设置 → 还原走一遍：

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

注：`alpha 回到不透明 [alpha=0]` 这一行看起来矛盾，其实是
`GetLayeredWindowAttributes` 在窗口已无 LAYERED 位时返回值失去意义。
真正的判据是 exStyle 完整回到 `0x50100` —— 那才说明状态干净。

## 屏幕尺度：必须用物理像素

这台机器两屏都是 150% 缩放。不做 DPI 适配读到的是逻辑像素 2560x1440，
而真实可寻址的是物理像素 3840x2160。判「窗口在不在主屏」用错尺度，
会把 3000px 宽的窗口误判成越界。

qt.ps1 里改用 `SetProcessDPIAware()` + `GetSystemMetrics` 现读，不写死：

```
screen: {"x":0,"y":0,"w":3840,"h":2160}
```

判据：`0 <= x 且 x+宽 <= 3840`（y 同理）。

## 本批额外修掉一处同类违规

`scripts/electron-hook.cjs` 的 `SC_HOOK_OFFSCREEN` 默认值也是 `-20000`。
虽然 Electron 默认姿态是 `opacity`（不走这个分支），但默认值是负数仍不合规。
改成 `20000`（主屏右下角再往外一屏宽），效果相同（Chromium 同样判不可见），
但不出现负坐标。实测报错信息里那四个 offscreen 空 buffer 结论不受影响。

## 本批文件哈希

```
scripts/qt.ps1                23931 B  BOM     A87EE5E45C98F159
lib/qt.js                      7440 B  no-BOM  07B3F19F0C57209D
index.js                      52341 B  no-BOM  5F063A50A317F5E3
scripts/electron-hook.cjs     19543 B  no-BOM  F037BC513DF2018E
```

## 自测

```
PASS 10
FAIL 0
全部通过：10 项
```

electron 路线回归对照：出图 150874 B、sha16 `d9ccdc195c7c8665`，
与改动前逐字节相同，说明这条路线未受影响。

## 已知限制（本批更新第 3 条）

3. ~~Qt 窗口确实在屏幕上短暂出现过一刻（是挪开不是不建）~~
   → **改为**：Qt 窗口会在屏幕上创建，但一出现就设成全透明 + 鼠标穿透 +
   不接受激活。实测 18 次：用户可见窗口 0 个、抢前台 0 次、负坐标 0 个。
   窗口对象在技术上存在于屏幕坐标内，但对用户不可见、不可点、不夺焦点。
---

# 第七批：两处缺口（2026-12-10 15:1x）

大肥鱼复核 #W76 后指出两处必须补的缺口。都是「窗口只许出现在屏幕 1」新规直接带来的。

## 缺口一：evidence.js 判不出「窗口落在屏幕 2」

### 原实现错在哪

```js
const isOffscreen = (w) => {
  const x = Number(w.x) || 0
  if (x <= offscreenX) return true        // offscreenX 默认 -10000
  if (screenWidth > 0 && x >= screenWidth) return true
  return false
}
```

本机实测几何（原生助手现读）：

```
屏 1  primary=true   full=0,0 2560x1440     work=0,0 2560x1392
屏 2  primary=false  full=-2560,0 2560x1440 work=-2560,0 2560x1392
```

副屏在主屏**左边**。窗口落在 x = -1286 时：
`-1286 <= -10000` 否、`-1286 >= 2560` 否 → 判成「屏幕内」→ 因为我方 pid 不在登记表里，
最后输出「屏幕内新增 n 个窗口，但不属于我方进程——别的程序自己弹的，与本次无关」。

**这是最坏的错**：用「与我无关」把「我方窗口跑到屏幕 2」洗掉，违规被自己的自检掩盖。

### 改法

1. 原生助手新增 `screens` 子命令，走 `EnumDisplayMonitors` + `GetMonitorInfoW` 现读几何
   （不写死尺寸，也不假设单屏）。产物 `bin\silent-capture-agent.exe` 19968 → **21504 B**。
2. `lib/evidence.js` 导出 `readScreens()`。
3. `diffWindows` 判据改为「整窗必须完整落在主屏**工作区**内」：
   `x >= work.x && y >= work.y && x+cw <= work.x+work.w && y+ch <= work.y+work.h`。
   用工作区而非整屏 —— 被任务栏压住的部分用户看不见，也算不在主屏。
4. `onScreen` 改三态 `true / false / null`：拿不到几何时既不能说在屏内也不能说在屏外，
   单列 `addedElsewhere`，verdict 写「无法判定」，不猜。
5. 新增 `where` 字段逐条说清落点：`屏幕 2（非主屏）` / `主屏左侧之外` / `右边超出工作区` /
   `下边超出工作区（被任务栏遮挡）` 等。
6. verdict 优先级重排，`oursOffScreen` 单独成档：
   `我方有 N 个窗口落在主屏工作区之外：<cls rect → where>——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 N 个明确落在屏幕 2`

### 真实验证（真起窗口挪到副屏，不是注入数据）

```
=== 真实屏幕几何（原生助手现读）===
  屏 1  primary=true  full={"x":0,"y":0,"w":2560,"h":1440}  work={"x":0,"y":0,"w":2560,"h":1392}
  屏 2  primary=false  full={"x":-2560,"y":0,"w":2560,"h":1440}  work={"x":-2560,"y":0,"w":2560,"h":1392}

起窗前窗口集: 33 个
起窗: {"ok":true,"pid":34212,"hwnd":3679214,"x":-2160,"y":100,"w":900,"h":700}
起窗后窗口集: 34 个

=== 判定 ===
新增窗口: 1 个
  WindowsForms10.Window.8.app.0.34f5582_r6_ad1 pid=34212 rect=900x700@-2160,100
    ours=true  onScreen=false  where=屏幕 2（非主屏）

addedOnScreen : 0
addedOffscreen: 1
verdict       : 我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window.8.app.0.34f5582_r6_ad1 900x700@-2160,100 → 屏幕 2（非主屏）——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 1 个明确落在屏幕 2

  ok   真起出了我方窗口  [900x700@-2160,100]
  ok   判定为不在主屏内  [onScreen=false]
  ok   落点指明屏幕 2  [屏幕 2（非主屏）]
  ok   结论说是我方  []
  ok   结论点明违规定位  []
  ok   结论点名屏幕 2  []
  ok   没有写成「与本次无关」  []
  ok   没有写成「不属于我方」  []

ALL OK —— 屏幕 2 上的我方窗口被判成违规，没被洗成「与我无关」
```

## 缺口二：index.js 的 ourPids 只传 [process.pid]

### 改法

`index.js` 抓图后、判定前新增补全块：从抓图期间的窗口集（`winBefore` + `winAfter` + 时间线采样）
收集所有出现过的 pid，逐个跑 `ancestorChain`（走 `ParentProcessId`，不是比进程名），
链里命中我方就收录该 pid 及其在锚点之下的中间祖先。

### 实现中发现并修掉的一个更坏的问题

补全初版写完、真实验证时发现：本进程（`process.pid`）在宿主里就是 DSH 主进程，
它的子孙包含**用户自己开的终端、编辑器**。若拿它当锚点无限制上溯，用户开个终端
就会被判成「我方抢了前台」——**假警报比漏报更坏**，会让人不再信这个自检。

所以加了两道边界：

1. 锚点优先用「本次抓图真正创建的子进程」（Electron 主进程 / Qt 目标），
   它们是这一轮我方的根；只有 web 路线（不建窗口）才退回用本进程。
2. 吸收祖先时只收「新进程 → 锚点」这一段，锚点之上的宿主祖先一律不收
   （`chain.slice(0, hitIdx)`，不是整条链）。

### 真实验证（三层证据，不依赖 Electron 能否出图）

机器上活着的 Electron 进程树（arc-overlay 项目常驻，正好是真实父子结构）：

```
=== 机器上活着的 Electron 进程树 ===
  pid 21928  parent 45612  type=(主进程)
  pid 39344  parent 21928  type=gpu-process
  pid 38604  parent 21928  type=utility
  pid 40640  parent 21928  type=renderer

选用的样本: 主进程 21928 / renderer 40640

=== 第一层：真实进程树的 ancestorChain ===
  主进程 21928 的链 : 21928 < 45612 < 43700 < 34168 < 872 < 5012 < 8260 < 1376
  renderer 40640 的链: 40640 < 21928 < 45612 < 43700 < 34168 < 872 < 5012 < 8260 < 1376

  ok   renderer 的祖先链里有主进程  [chain=40640<21928<45612<43700<34168<872<5012<8260<1376 主进程=21928]
  ok   renderer 不是主进程本身  [40640 vs 21928]
  ok   链是往上走的（首项是自己）  [40640]

=== 第二层：判定行为 ===
只登记本进程(55256) → stole=false changedByOthers=true
  ok   只登记本进程时认不出 renderer（复现缺口）  [changedByOthers=true]
登记主进程(21928) → stole=true attributable=true
  ok   登记主进程后 renderer 抢前台被认成我方  [stole=true]
  ok   并且可以被归因（不是「别人切走的」）  []

=== 第三层：复现 index.js 的补全逻辑 ===
  收录 40640：链 40640<21928<45612<43700<34168<872<5012<8260<1376 里命中 21928
  补全后 ourPids: 55256,21928,40640
  ok   renderer 被补全进我方集合  [ourPids=55256,21928,40640]
  ok   补全后判定 stole=true  [true]
  ok   同树的 GPU/utility 也算我方（它确实在树下）  [pid=39344 hit=21928]

ALL OK —— renderer 子进程能沿进程树被认成我方，缺口二闭环
```

第二层第一行正是缺口二的现场：只登记本进程时，renderer 抢前台被写成
`changedByOthers=true`（别人切走的）——明明是我方干的，却推给了别人。

## 自测（本轮）

```
=== evidence.test.mjs ===  tests 23  pass 23  fail 0
=== foreground.test.mjs ===  tests 12  pass 12  fail 0

=== test.mjs 全套 ===
--- tests/load.test.mjs: PASS exit 0 91ms
--- tests/e2e.test.mjs web: PASS exit 0 3041ms
--- tests/foreground.test.mjs: PASS exit 0 286ms
--- tests/evidence.test.mjs: PASS exit 0 1601ms
--- tests/web-interactive.test.mjs: PASS exit 0 20408ms
--- tests/qt-route.test.mjs: PASS exit 0 84ms
--- tests/scan-paths.test.mjs: PASS exit 0 1417ms
--- tests/scan-paths-adversarial.test.mjs: PASS exit 0 4249ms
PASS 11 / FAIL 0
--- tests/png-sample.test.mjs: PASS exit 0 100ms
PASS 18 / FAIL 0
--- tests/targets.test.mjs: PASS exit 0 66ms
PASS 10
FAIL 0
全部通过：10 项
```

本轮新增用例 9 条：
- evidence：屏幕 2 违规不许洗成「与我无关」、跨屏算不在主屏内、任务栏压住算不在工作区内、
  读不到几何如实报未判定、readScreens 读出真实主屏
- foreground：renderer 只登记主进程也能追出、三层孙进程也能追出、链里没我方不算我方、
  **锚点之上的宿主祖先不许收（防假警报）**、拿本进程当锚点仍能追出子进程

## 本批文件哈希

> **历史记录，不代表当前版本。** 这组数字是第八批（补屏幕 2 判定与进程树追溯）当时的产物。
> 第十批为了修 DPI 坐标空间又改了 `native/` 与 `bin/` 与 `lib/evidence.js`，
> 当前值见文末「第十批 → 本批文件哈希」。旧数字保留是为了能对上历史。

```
native/SilentCapture.Agent.cs    41332 B  no-BOM
bin/silent-capture-agent.exe     21504 B  (原 19968 B，新增 screens 命令)
lib/evidence.js                  20918 B  no-BOM
lib/foreground.js                 8508 B  no-BOM
index.js                         57338 B  no-BOM
tests/evidence.test.mjs          17708 B  no-BOM
tests/foreground.test.mjs         7963 B  no-BOM
```

## 本轮重新测量本文件（修正此前报错的数字）

此前报「10,078 B，6 节」是刚写那一段的数字，不是整文件。整文件实测：

```
  字节      : 29101（追加本节前）
  行数      : 738
  前3字节   : 35 32 115 (hex 23 20 73 = "# s")
  创建      : 2026-12-10 14:22:03
  二级标题  : 36
  三级标题  : 13
```

## 已知限制（本轮新增）

7. **Electron 路线本机当前出不了图**：`capturePage` 报
   `window.capturePage: undefined | empty buffer`，hook 未进渲染进程。
   此前能通过的 `verify-text-electron.mjs` 现在同样失败，说明是环境变化（不是本轮改动引入）。
   机器上只有一份 `electron.exe`，且被 arc-overlay 项目自身常驻占用。
   缺口二的验证因此改用真实进程树证据，不依赖出图。

8. **前台归属只追到本轮创建的进程为止**：锚点之上的宿主祖先（DSH 主进程及其上级）
   不算我方。这是有意为之 —— 否则用户自己开的终端会被误报成「我方抢前台」。
   代价：若抢前台的进程不在锚点之下（例如 Electron 被别的实例复用），归因不到我方。
## 反向验证（证明检测真在工作）

只证明「平时说没抢」不够——那可能永远都说没抢。必须故意让它报一次。

做法：真起一个窗口，声明成我方，挪到屏幕 2，看判定敢不敢报违规；
再用同一批窗口把 `isOurs` 关掉，对照结论必须变成「不属于我方」。
两种结论不一样，才说明判定真在区分，不是固定文案。

```
=== 反向验证：把我方窗口放到屏幕 2，看自检敢不敢报 ===
主屏: {"x":0,"y":0,"w":2560,"h":1440}  工作区 {"x":0,"y":0,"w":2560,"h":1392}
副屏: {"x":-2560,"y":0,"w":2560,"h":1440}

起窗前窗口集: 33 个
起窗: {"ok":true,"pid":48968,"hwnd":39656480,"x":-2260,"y":120,"w":880,"h":660}
起窗后窗口集: 34 个

=== 判定 ===
  WindowsForms10.Window.8.app.0.34f5582_r6_ad1 pid=48968 880x660@-2260,120  ours=true onScreen=false where=屏幕 2（非主屏）

verdict: 我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window.8.app.0.34f5582_r6_ad1 880x660@-2260,120 → 屏幕 2（非主屏）——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 1 个明确落在屏幕 2

  ok   自检报出了我方违规  [我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window]
  ok   指明了是屏幕 2
  ok   没有洗成「与我无关」
  ok   没有说成不属于我方
  ok   判定为不在主屏内  [onScreen=false]

对照（不算我方）: 1 个新增窗口都在主屏之外，不属于我方（WindowsForms10.Window.8.app.0.34f5582_r6_ad1(48968) 屏幕 2（非主屏））——用户看不到，来源未知
  ok   不算我方时才推给「别人的程序」  [1 个新增窗口都在主屏之外，不属于我方（WindowsForms10.Windo]

反向验证通过 —— 故意放到屏幕 2 时自检报得出来，不是永远说「没抢」
```

## 安装副本真实调用（改完的代码在 .dsh\plugins 下跑）

```
耗时      : 2071 ms
png 路径  : <DSH_HOME>\plugins\silent-capture\.shots\batch7-installed.png
宽高      : 1100x620
字节      : 20887
sha16     : 1501b13aa160c691

=== 前台自检 ===
前        : chrome(19640)
后        : chrome(19640)
归属链    : 19640 < 19008
可归因    : true  stole: false
时间线    : 4 个采样 / 804 ms / 我方 0 ms
我方占前台: 0 ms
结论      : 前台没动过，没打扰使用者

=== 窗口集 ===
前→后     : 33 → 33
屏幕内新增: 0
结论      : 窗口集零新增（33 → 33 个可见顶层窗口）

=== 空帧判定 ===
{
  "empty": false,
  "attempts": 1,
  "reasons": [],
  "distinctColors": 119,
  "dominantPercent": 80.3,
  "whitePercent": 0,
  "recovered": false
}
```

三项硬指标齐全：我方占前台 0 ms、屏幕内新增窗口 0 个、耗时 2071 ms。

## 安装副本完整性

```
index.js                            57338 B  981556de9891dd21  OK
lib\evidence.js                     20918 B  ad5afea78d0920da  OK
lib\foreground.js                    8508 B  394a51349a3aa395  OK
bin\silent-capture-agent.exe        21504 B  2e0f52e863494fc2  OK
native\SilentCapture.Agent.cs       41332 B  a22477c752f95c59  OK
tests\evidence.test.mjs             17708 B  13523ae5178e3591  OK
tests\foreground.test.mjs            7963 B  caf08782aa35db40  OK
ACCEPTANCE.md                       （本文件自身：不可能包含自己的哈希，实测值在交付回报里）
package.json                         2003 B  6ce24506dc5b039f  OK
```

安装副本跑全套：`PASS 10 / FAIL 0`（子套 11 / 18 也全通）。
版本号仍 **0.2.1**，未对外发版，未重启宿主。

---

# 第十批：DPI 坐标空间根因修复 + 改用系统判定屏幕归属

## 一、根因：DPI 感知从未真的被调用

`native/SilentCapture.Agent.cs` 里原本有一句注释写着「`SetProcessDPIAware` is called in Main」，
而 `Main` 里**根本没有这一步**。注释骗了自己，于是：

- `screens` 读到逻辑像素 `2560x1440`（150% 缩放下的缩小值）
- `GetWindowRect` 返回物理像素，`x=2798` 这类坐标在 3840 宽的屏上合法

同一份报告里混了两把尺。所以之前「2560 与 3840 各自内部自洽」的说法是错的 ——
实际是同一坐标系里混了两种单位，`x=2798` 按 2560 判就是「右侧出界」。

大肥鱼用四种方法交叉实测确认了这一点，其中 `GetDeviceCaps` 最直接：

```
非 DPI 感知: LOGPIXELSX=96   HORZRES=2560  VERTRES=1440   DESKTOPHORZRES=3840 DESKTOPVERTRES=2160
DPI 感知后:  LOGPIXELSX=144  HORZRES=3840  VERTRES=2160   DESKTOPHORZRES=3840 DESKTOPVERTRES=2160
```

`DESKTOPHORZRES` 两种读法都是 3840，是物理分辨率的可靠来源；`HORZRES` 非感知时被缩成 2560，
就是骗人的那个数。

## 二、修法：不硬编码 3840，让系统判

大肥鱼明确要求「不要硬编码 3840，用 `MonitorFromWindow` 让系统判窗口归属；输出里必须标注坐标系」。
理由三条：硬编码换台机器就错；`MonitorFromWindow` 就是任务栏/Alt-Tab 用的同一判定；
比拿 rect 手算边界可靠。

原生助手新增：

| 项 | 内容 |
| --- | --- |
| `SetProcessDPIAware` | 在 `Main` 里解析参数**之前**真的调用，不再只是注释 |
| `IsProcessDpiAware` | 供输出自报「有没有感知成功」 |
| `GetDeviceCaps` | 读 `DESKTOPHORZRES=118`/`DESKTOPVERTRES=117`/`HORZRES=8`/`VERTRES=10`/`LOGPIXELSX=88`，作为第三方证据 |
| `MonitorFromWindow` | `MonitorOfWindow(hwnd)`，`MONITOR_DEFAULTTONEAREST=2` |
| `MonitorFromPoint` | `MonitorOfPoint(x,y)`，做中心点交叉验证 |
| `screens` 输出 | 增 `dpiAware`、`space`（`physical`/`logical`）、`deviceCaps` |
| 新子命令 `monitor <hwnd>` | 返回 `ok/alive/answered/primary/full/work/dpiAware/centerAgrees/rect` |

`MONITOR_DEFAULTTONEAREST` 是必需的：窗口完全在屏幕外时系统返回最近那块屏而非 NULL，
所以「挪到 -20000」的窗口照样判得出来 —— 它归到最近的主屏，再用 rect 判是否完整落在工作区内。

## 三、`screens` 实测（与大肥鱼亲手量的完全一致）

```
{"ok":true,"primary":0,"monitors":[
 {"index":0,"primary":true,"full":{"x":0,"y":0,"w":3840,"h":2160},"work":{"x":0,"y":0,"w":3840,"h":2088}},
 {"index":1,"primary":false,"full":{"x":-3840,"y":0,"w":3840,"h":2160},"work":{"x":-3840,"y":0,"w":3840,"h":2088}}],
 "dpiAware":true,"space":"physical",
 "deviceCaps":{"desktopW":3840,"desktopH":2160,"horzRes":3840,"vertRes":2160,"logPixelsX":144}}
```

主屏 `0,0 3840x2160`、工作区高 `2088`、副屏 `-3840,0 3840x2160`、`logPixelsX=144`（150%）——
全部对上。

## 四、`monitor` 命令实测

前台窗口（chrome pid=19640 hwnd=67174）：

```
{"ok":true,"alive":true,"answered":true,"primary":true,"full":{"x":0,"y":0,"w":3840,"h":2160},
 "work":{"x":0,"y":0,"w":3840,"h":2088},"dpiAware":true,"centerAgrees":true,
 "rect":{"x":-11,"y":-11,"w":3862,"h":2110}}
```

逐窗问系统归属（前 6 个）：

```
  ThumbnailDeviceHelperWnd     pid=5012    PRIMARY   primary=True  agree=True
  ThumbnailDeviceHelperWnd     pid=5012    PRIMARY   primary=True  agree=True
  ThumbnailDeviceHelperWnd     pid=5012    PRIMARY   primary=True  agree=True
  Chrome_WidgetWin_1           pid=21928   PRIMARY   primary=True  agree=True
  Shell_TrayWnd                pid=5012    PRIMARY   primary=True  agree=True
  Shell_SecondaryTrayWnd       pid=5012    sec       primary=False agree=True
```

`centerAgrees` 全 true；`Shell_SecondaryTrayWnd` 判成 sec，符合预期。

## 五、`lib/evidence.js` 改造

- `readScreens()` 增返回 `dpiAware`/`space`/`deviceCaps`，并在注释里写明「之前没做 DPI 感知，
  150% 的屏读成 2560、窗口矩形却是 3840，同一窗口两个结论」。
- 新增导出 `monitorOf(hwnd)`：调 `['monitor', hwnd]`，返回
  `{answered, primary, full, work, rect, centerAgrees, dpiAware}`，失败带 `error`。
- `diffWindows` 内新增 `systemSays(w)`，**每个窗口只问一次**（`sysCache` Map 缓存）——
  `onPrimary` 与 `whereIs` 都要这份答案，重复问等于每个新增窗口多起两个进程，
  且两次答案理论上可能不同（窗口中途被移动）。
- `onPrimary(w)` 改为三层判：
  1. 系统说在副屏 → 直接 `false`（违规）
  2. 系统说在主屏，但 rect 越出系统给的 `work` → 也 `false`
  3. 系统答不上才退回按主屏工作区手算；连工作区都没有返回 `null`（未判定）
- `whereIs(w)` 开头先问系统：非主屏则直接点名 `屏幕 N（非主屏）（主屏左侧/右侧/上方/下方）`，
  屏序号按 `monitors` 里 `full.x/full.y` 匹配。
- 零面积窗口在 `onPrimary` 开头就返回 `false`（原先在 work 判空之后）。

## 六、屏幕 2 判定真实验证（`verify-screens2.mjs`）

```
=== 真实屏幕几何（原生助手现读）===
  屏 1  primary=true  full={"x":0,"y":0,"w":3840,"h":2160}  work={"x":0,"y":0,"w":3840,"h":2088}
  屏 2  primary=false  full={"x":-3840,"y":0,"w":3840,"h":2160}  work={"x":-3840,"y":0,"w":3840,"h":2088}

起窗前窗口集: 35 个
起窗: {"ok":true,"dpiAware":true,"pid":50088,"hwnd":22946196,"x":-3440,"y":100,"w":900,"h":700,"actual":{"x":-3439,"y":101,"w":900,"h":701},"rectRead":true}
  请求 900x700@-3440,100  →  实际 900x701@-3439,101  dpiAware=true
起窗后窗口集: 36 个

=== 判定 ===
新增窗口: 1 个
  WindowsForms10.Window.8.app.0.34f5582_r6_ad1 pid=50088 rect=900x701@-3439,101
    ours=true  onScreen=false  where=屏幕 2（非主屏）（主屏左侧）

addedOnScreen : 0
addedOffscreen: 1
verdict       : 我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window.8.app.0.34f5582_r6_ad1 900x701@-3439,101 → 屏幕 2（非主屏）（主屏左侧）——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 1 个明确落在屏幕 2

  ok   真起出了我方窗口  [900x701@-3439,101]
  ok   判定为不在主屏内  [onScreen=false]
  ok   落点指明屏幕 2  [屏幕 2（非主屏）（主屏左侧）]
  ok   结论说是我方  []
  ok   结论点明违规定位  []
  ok   结论点名屏幕 2  []
  ok   没有写成「与本次无关」  []
  ok   没有写成「不属于我方」  []

ALL OK —— 屏幕 2 上的我方窗口被判成违规，没被洗成「与我无关」
```

**顺带修了放窗脚本自己的 DPI 缺陷**：`place-on-second.ps1` 原先没做 DPI 感知，
`SetWindowPos` 收逻辑像素、系统放大 1.5 倍，要 `900x700@-3440,100` 实际得到
`1350x1050@-5160,150` —— 拿这个结果验「窗口落在副屏哪里」是被自己的工具骗了。
补 `SetProcessDPIAware()` 后实际 `900x701@-3439,101`，只差 1 像素（窗口边框），
并改为回报 `actual` 实际矩形而不是回读自己传进去的参数。

## 七、反向验证（`verify-reverse-screens2.mjs`）

```
=== 反向验证：把我方窗口放到屏幕 2，看自检敢不敢报 ===
主屏: {"x":0,"y":0,"w":3840,"h":2160}  工作区 {"x":0,"y":0,"w":3840,"h":2088}
副屏: {"x":-3840,"y":0,"w":3840,"h":2160}

起窗前窗口集: 35 个
起窗: {"ok":true,"dpiAware":true,"pid":43788, ...}
起窗后窗口集: 36 个

=== 判定 ===
  WindowsForms10.Window.8.app.0.34f5582_r6_ad1 pid=43788 881x660@-3540,120  ours=true onScreen=false where=屏幕 2（非主屏）（主屏左侧）

verdict: 我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window.8.app.0.34f5582_r6_ad1 881x660@-3540,120 → 屏幕 2（非主屏）（主屏左侧）——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 1 个明确落在屏幕 2

  ok   自检报出了我方违规
  ok   指明了是屏幕 2
  ok   没有洗成「与我无关」
  ok   没有说成不属于我方
  ok   判定为不在主屏内  [onScreen=false]

对照（不算我方）: 1 个新增窗口都在主屏之外，不属于我方（WindowsForms10.Window.8.app.0.34f5582_r6_ad1(43788) 屏幕 2（非主屏）（主屏左侧））——用户看不到，来源未知
  ok   不算我方时才推给「别人的程序」

反向验证通过 —— 故意放到屏幕 2 时自检报得出来，不是永远说「没抢」
```

## 八、新增两条守门用例

**① 原生助手必须做 DPI 感知，且自报坐标空间。** 这条不是功能用例，是防回归 ——
上一次的错就藏在「注释写了但没调用」里，光看代码看不出来。所以直接拿系统给的三个数互相印证：

- `dpiAware === true`、`space === 'physical'`
- `deviceCaps.desktopW === primary.full.w`（物理宽与主屏宽必须一致）
- `deviceCaps.horzRes === deviceCaps.desktopW`（不等就是没感知的症状）

**② `monitor` 命令能问出窗口归属，并与中心点判定互证。** 用真实窗口问，不编句柄 ——
编的句柄系统答不上来，只会退回 rect 计算，测不到 `MonitorFromWindow` 这条路。

## 九、自测与真实调用

`tests/evidence.test.mjs`：`tests 25 / pass 25 / fail 0 / duration_ms 2163`

```
✔ 证据层在 Windows 上可用
✔ 快照返回真实窗口列表
✔ 同一时刻两次快照之间零新增
✔ diff 能按 hwnd 找出新增窗口（注入式验证，不真开窗）
✔ 落在屏幕 2 的我方窗口必须判成上屏违规，不许写成「与我无关」
✔ 跨屏窗口（部分在主屏）也算不在主屏内
✔ 被任务栏压住的窗口算不在主屏工作区内
✔ 读不到屏幕几何时如实报「未判定」，不猜成在屏内也不猜成在外
✔ readScreens 能读出真实主屏与工作区
✔ 原生助手必须做 DPI 感知，且自报坐标空间          ← 新增守门
✔ monitor 命令能问出窗口属于哪块屏，并与中心点判定互证  ← 新增守门
✔ 两次快照都不可用时 diff 如实报无法比对
✔ 时间线能持续采样并在 stop 后收尾
✔ judgeTimeline：我方没出现就说没出现
✔ judgeTimeline：我方中途抢过就能抓到（这是点采样抓不到的场景）
✔ judgeTimeline：空采样不假装干净
✔ sidecar 落盘内容可读回
✔ sidecar 不落机器名，只留稳定短哈希
✔ sidecar 里的 png.file 只留文件名，不带目录
✔ sidecar 不落窗口标题（只留长度）
✔ judgeTimeline 不把标题带进结论
✔ redactForegroundSample 丢掉标题、留下判定要用的字段
✔ redactForegroundSample 保留 error，读不到的原因不能丢
✔ 时间线把钩子事件也算成「我方占据前台」
✔ 没有钩子命中时，结论不虚报
```

`test.mjs` 源码目录与安装副本均 `PASS 10 / FAIL 0`（子套 11 / 18 全通）。

安装副本真实工具调用（`.shots/dpi-installed.png`）：

```
png.file  : <DSH_HOME>\plugins\silent-capture\.shots\dpi-installed.png
png.size  : 1100x620
png.bytes : 17096
sha256_16 : edeec736cda760e7
elapsedMs : 1469
evidence  : ...\.shots\dpi-installed.evidence.json
fg        : {"before":"chrome(19640)","after":"chrome(19640)","chain":"19640 < 19008",
             "attributable":true,"stole":false,"changedByOthers":false,
             "restored":false,"restoredBy":"not-needed","conclusion":"前台没动过，没打扰使用者"}
blank     : {"empty":false,"attempts":1,"reasons":[],"distinctColors":96,
             "dominantPercent":80.4,"whitePercent":0,"recovered":false}
```

图已肉眼核对：标题、副标题、圆角边框、青色「ALL OK」全部在，不是白屏。

## 十、本批文件哈希（源码目录 = 安装副本，逐项核对一致）

```
index.js                            57338 B  981556de9891dd21  OK
lib\evidence.js                     25936 B  a5c2df8a7397038c  OK
lib\foreground.js                    8508 B  394a51349a3aa395  OK
lib\electron.js                     11878 B  720938a2e1b84d3d  OK
lib\targets.js                       7146 B  fa35092a7869ef26  OK
bin\silent-capture-agent.exe        25088 B  ad19881ba51cc3b2  OK
native\SilentCapture.Agent.cs       52715 B  6791616df69919e2  OK
tests\evidence.test.mjs             20937 B  8108becfb32b5a86  OK
tests\foreground.test.mjs            7963 B  caf08782aa35db40  OK
test.mjs                             5926 B  f4e5813804ee6b4b  OK
package.json                         2003 B  6ce24506dc5b039f  OK
```

版本号仍 **0.2.1**，未对外发版，**未重启宿主**（重启会中断用户当前会话；
且屏幕判定刚补完，要重启验收也该等这一批落地后一起做）。

## 十一、本批已知限制（如实写）

1. **必须先做 DPI 感知，否则一切坐标判定都是错的。** 已加守门用例，但这条依赖
   `SetProcessDPIAware` 在 `Main` 里被真的调用 —— 去掉它，用例会立刻红。
2. **`monitor` 每个窗口起一个进程。** 新增窗口多时成本线性上升；已加 `sysCache`
   保证每个窗口只问一次（`onPrimary` 与 `whereIs` 共用同一份答案）。
3. **系统答不上来时退回 rect 手算。** 句柄已失效或助手不可用时走这条，
   `where` 里会说明落点，但准确度不如系统判定。
4. **Electron 路线本机当前出不了图。** `capturePage` 报 `window.capturePage: undefined | empty buffer`，
   hook 未进渲染进程。改前能通过的 `verify-text-electron.mjs` 现在同样失败 ——
   是环境变化，不是本批引入。
5. **Qt 窗口仍在屏幕上短暂出现过。** 是挪到屏幕外，不是不建。这条不丢人，怕的是写成「完全不出现」。

## 十二、W83 追加：判定文字必须标注坐标系

大肥鱼在 W83 里补了第四条要求，起因是他自己给错了屏幕数字（把逻辑像素 2560 当成物理像素）。
他的原话：「否则以后看报告的人（包括我）没法判断这个结论是不是又拿错尺量的。**这次我自己就是拿错尺的那个。**」

这条要求值得单独立一节，因为它防的不是代码 bug，是**沟通失真**：
数字对不对，看报告的人无从判断；但如果每份结论都自带「我用哪把尺量的」，
错的那次一眼就能看出来。

### 改动

`diffWindows` 接受 `space` 参数，每条窗口判定带两个字段：

| 字段 | 值 | 含义 |
| --- | --- | --- |
| `space` | `物理像素/DPI感知` | 屏幕几何与窗口矩形同一把尺，结论可直接信 |
| | `逻辑像素/未做DPI感知（不可信）` | 系统在缩放，边界比较不可信，明确警告 |
| | `坐标系未知` | 没拿到屏幕几何，无从谈起 |
| `judgedBy` | `monitor-api` | 走了 `MonitorFromWindow`，系统判定 |
| | `rect-arithmetic` | 系统答不上来，退回按工作区手算 |
| | `none` | 几何缺失，未判定 |

`verdict` 每一处结论都带上 `[物理像素/DPI感知]` 这样的标注。
`index.js` 把 `screens.space` 传进来，两个验证脚本也传 —— 不传就会显示「坐标系未知」，
那等于验证脚本自己给自己放水。

### 实测输出（标注已生效）

```
verdict: 我方有 1 个窗口落在主屏工作区之外：WindowsForms10.Window.8.app.0.34f5582_r6_ad1 900x701@-3439,101 → 屏幕 2（非主屏）（主屏左侧） [物理像素/DPI感知]——违反「只许出现在屏幕 1」，用户主屏上看不到；其中 1 个明确落在屏幕 2
```

反向验证的对照结论同样带标注：

```
对照（不算我方）: 1 个新增窗口都在主屏之外，不属于我方（WindowsForms10.Window.8.app.0.34f5582_r6_ad1(55668) 屏幕 2（非主屏）（主屏左侧）） [物理像素/DPI感知]——用户看不到，来源未知
```

### 这个标注立刻抓到了一个问题

第一次跑验证脚本时输出是 `[坐标系未知]` —— 因为脚本没传 `space`。
这正好证明标注有用：**参数漏传会被立刻暴露，而不是悄悄给出一份看起来正常的结论。**

### 新增两条用例

**① 判定结论必须标注坐标系，物理像素才可信。** 三种 `space` 值各验一遍：
物理像素必须标 `物理像素/DPI感知`；逻辑像素必须同时出现 `逻辑像素` 和 `不可信` 两个词
（不能让它看起来和物理像素一样可信）；未知必须说 `坐标系未知`。

**② 每条窗口判定都带 judgedBy，能区分系统判定与手算。** 用假句柄验证它必须如实标
`rect-arithmetic` 而不是冒充 `monitor-api` —— 冒充的话，「系统判定」这个说法就没有信誉了。

## 十三、W83 三条要求逐项对账

| W83 要求 | 状态 | 证据 |
| --- | --- | --- |
| ① evidence.js 屏幕判定改物理像素 + 输出标注坐标系 | 完成 | `screens` 输出 `space:"physical"`；`verdict` 带 `[物理像素/DPI感知]`；每条判定带 `space`/`judgedBy` |
| ② `offscreenX` 默认 -10000 的问题（两个方向都会错） | 完成 | 旧阈值代码已全部删除，只剩注释说明「为什么当初是错的」 |
| ③ `ourPids` 从窗口集反查 | 完成 | `index.js` L854-885：从窗口集 + 时间线采样收集 pid，沿 `ancestorChain` 追溯，加了锚点边界 |
| ④ 判定文字写清用哪个坐标系 | 完成 | 见上一节 |
| 自测：副屏窗口必须判「我方上屏违规」 | 完成 | `落在屏幕 2 的我方窗口必须判成上屏违规` + 真实验证脚本 |
| 自测：renderer 子进程抢前台必须被 chain 追出 | 完成 | `Electron renderer 子进程抢前台：只登记主进程也必须能追出来` + `孙进程抢前台（三层深）也要追得出来` |
| ACCEPTANCE.md 数字改对 | 完成 | 见文末实测；旧节已加注「历史记录，不代表当前版本」 |
| 跑 test.mjs 贴原始输出 | 完成 | `PASS 10 / FAIL 0`，子套 11/18/25→27/12 全通 |
| 不重启宿主、不发版 | 遵守 | 版本仍 0.2.1 |

### 关于 W83 里那个「坑」，补一句

大肥鱼提醒：「窗口 rect 若是从 UIA / EnumWindows 拿的，也可能是逻辑坐标，取决于取的那个进程是否 DPI 感知。**同一个坐标系内比，别混。**」

本插件的做法是从根上消除这个不确定性：**取屏幕几何和取窗口矩形的是同一个进程**
（`bin/silent-capture-agent.exe`），而它在 `Main` 里解析参数之前就调 `SetProcessDPIAware()`。
所以两把尺必然一致，不存在「一边感知一边不感知」。

这一点由守门用例守着：`deviceCaps.horzRes === deviceCaps.desktopW`，
不等就是没感知的症状，用例会红。

## 十四、W85 收尾：为什么必须用物理像素（实测依据，不是偏好）

大肥鱼在 W85 里替我验证了坐标自洽性，结论是「两边各自自洽，判『是否在主屏工作区内』不会翻转」。
这份验证我收下，但**逻辑像素还有一个更细的缺陷必须留档：取整误差会翻转贴边窗口的结论。**

### 实测的取整误差

```
hwnd 67174  物理 -11,-11      逻辑 -7,-7          -11/1.5 = -7.33  → 取整 -7
hwnd 67174  物理 3862x2110    逻辑 2575x1407      3862/1.5 = 2574.67 → 2575
```

`-7.33` 取整成 `-7`、`2574.67` 取整成 `2575` —— 每个方向都可能差 1 像素。
对一个离边界很远的窗口，1 像素无所谓；对一个**贴边窗口**，这 1 像素就是「合规」与「违规」的分界。

本机的合规判据是 `x >= 0 且 x+宽 <= 3840 且 y >= 0 且 y+高 <= 2088`。
若换回逻辑像素，边界变成 `0 / 2560 / 1392`，窗口落在 `x = -0.6` 时物理是 `-1`（违规）
而逻辑取整是 `-1`（也是违规）—— 但 `x = -0.5` 时物理 `-1`、逻辑 `0`（合规）。
**同一个窗口，两把尺给出两个相反的结论。** 物理像素没有这个问题，因为它是整数，不经过除法。

所以：**选定物理像素的理由是「整数无取整」，不是「习惯」。** 这条写进文档是为了以后有人想「简化成逻辑像素」时先看到它。

### 大肥鱼的 6 例宽比验证（收下，作为反面依据的边界）

他实测同一批 hwnd 在两份 exe 上宽比全部 = 1.500，说明**旧版也不是「一把尺混用」，而是两把各自自洽的尺**。
这否掉了我原先担心的「混尺」猜想，但也正因如此，问题更容易被忽略：
一份报告看起来完全正常，只有在贴边的那一个窗口上会给出反向结论。

| hwnd | 安装副本（逻辑） | 仓库（物理） | 比 |
| --- | --- | --- | --- |
| 25104748 | 2560x1392@0,0 | 3840x2088@0,0 | 1.500 |
| 67174 | 2575x1407@-7,-7 | 3862x2110@-11,-11 | 1.500 |
| 46276122 | 1851x1253@0,1 | 2777x1880@0,1 | 1.500 |
| 10166742 | 1866x1261@100,85 | 2799x1892@150,127 | 1.500 |
| 465706 | 1214x1093@567,179 | 1821x1639@851,268 | 1.500 |
| 5377568 | 1295x1235@570,84 | 1943x1853@855,126 | 1.500 |

### 我用安装副本复验了这 6 例里的 3 个

用安装副本那份代码（现已同步到新版）直接问系统，数值与仓库版一致：

```
hwnd=25104748  answered=true primary=true centerAgrees=true rect={"x":0,"y":0,"w":3840,"h":2088}
hwnd=5377568   answered=true primary=true centerAgrees=true rect={"x":855,"y":126,"w":1943,"h":1853}
hwnd=67174     answered=true primary=true centerAgrees=true rect={"x":-11,"y":-11,"w":3862,"h":2110}
```

三个 `centerAgrees` 全为 `true`：`MonitorFromWindow` 说它在主屏，窗口中心点 `MonitorFromPoint`
也说主屏。两条独立路径互证，不是单一路径自说自话。

`hwnd=25104748` 是 arc-overlay 的那个窗口，同步前安装副本报 `2560x1392`，同步后报 `3840x2088` —— **同一窗口、两个版本、两套尺度，正是 W85 第 ① 条那个缺陷的活标本。**

## 十五、安装副本同步状态（W85 第 ① 条）

大肥鱼 15:36 之后量到安装副本仍是 `21504 B / sha16=2e0f52e863494fc2`（旧版，`screens` 报 2560、无 `space`/`dpiAware`/`deviceCaps`）。
那是**同步之前的窗口期**：重编译发生在 15:36:40，同步发生在之后。

同步后逐项核对（14 个文件，不一致 0 项）：

```
index.js                            57564 B  a92a3a65b024d71f
lib\evidence.js                     27080 B  3659cff5c3ca3ae8
lib\foreground.js                    8508 B  394a51349a3aa395
lib\electron.js                     11878 B  720938a2e1b84d3d
lib\targets.js                       7146 B  fa35092a7869ef26
bin\silent-capture-agent.exe        25088 B  ad19881ba51cc3b2
native\SilentCapture.Agent.cs       52715 B  6791616df69919e2
tests\evidence.test.mjs             23883 B  94ca375edf31292e
tests\foreground.test.mjs            7963 B  caf08782aa35db40
test.mjs                             5926 B  f4e5813804ee6b4b
package.json                         2003 B  6ce24506dc5b039f

scripts\electron-hook.cjs           19543 B  f037bc513df2018e
scripts\qt.ps1                      23931 B  a87ee5e45c98f159
```

### 安装副本的 `readScreens()` 实际返回值

```
=== 安装副本 readScreens() 实际返回 ===
  space      : physical
  dpiAware   : true
  deviceCaps : {"desktopW":3840,"desktopH":2160,"horzRes":3840,"vertRes":2160,"logPixelsX":144}
  primary.full : {"x":0,"y":0,"w":3840,"h":2160}
  primary.work : {"x":0,"y":0,"w":3840,"h":2088}
  显示器数   : 2
    屏0 primary=true  full={"x":0,"y":0,"w":3840,"h":2160}     work={"x":0,"y":0,"w":3840,"h":2088}
    屏1 primary=false full={"x":-3840,"y":0,"w":3840,"h":2160} work={"x":-3840,"y":0,"w":3840,"h":2088}
```

`deviceCaps.horzRes === deviceCaps.desktopW`（3840 = 3840），这是 DPI 感知生效的判据。
非感知时 `horzRes` 会被缩成 2560，与 `desktopW` 不等 —— 有守门用例守着这一条。

## 十六、W85 第 ③ 条：「先停掉 arc-overlay 常驻实例」的交代

大肥鱼要求说清三件事，逐条回答，给证据不给推测。

### ① 我停的是哪个 pid、什么时间、用什么方式

**没有停。一个都没停过。**

15:24 我写下「先停掉它的常驻实例再跑」，但**紧接着执行的唯一一条命令 (#4316) 并没有停进程**。
它的输出标题是：

```
=== 用独立 userData 目录隔离，避免和 arc-overlay 抢锁 ===
```

也就是说，说出口的那句「先停掉」，实际落地的做法是**换一个独立的 userData 目录绕过锁**，
不是去动别人的进程。想法和做法不一致，写出来的话比做的事更冲 —— 这是我的表达问题，**但事实是没停**。

### ② 现在这个 21928 是谁拉起来的，还是我根本没停成

**从来没停过，它也从来没死过。** 三条独立证据：

```
=== arc-overlay 主进程 21928 存活与启动时间 ===
  pid=21928 存活=true  StartTime=2026-12-10 15:22:34.594
  Path=<OTHER_PROJECT>\node_modules\electron\dist\electron.exe

=== 它现在是否还在 LISTEN 9423 ===
  LISTEN 9423 owner pid=21928

=== 那 4 个原始子进程是否还是同一批 pid ===
  pid=39344 存活 StartTime=15:22:34.844
  pid=38604 存活 StartTime=15:22:34.862
  pid=40640 存活 StartTime=15:22:34.876
```

三点合起来是决定性的：

1. **启动时间 15:22:34 早于我写下「先停掉」的 15:24。** 它不可能是「我停掉之后被重新拉起」的。
2. **子进程 pid 与我 15:23 第一次查到的完全相同**（39344/38604/40640），启动时间精确到毫秒都一样。进程被杀过再重起，pid 会变。
3. **到现在仍 LISTEN 9423**，说明从启动起一直活着。

「停成没停成」这个问法在这里不成立 —— 根本没有任何 kill 动作发生过。

### ③ 停之前有没有知会「插件-ARC事件读取」

没有，因为**没有停**，不存在需要知会的动作。但这句话我接受作为纪律：
以后即便只是「打算停」，也要先说明再做，不能先写出来再改主意。
写出来的话会被当成做过的事，这是我自己造成的误读。

### 我查到的唯一一次「杀全部 electron」是谁做的

11:41 有一条 `Get-Process electron | Stop-Process -Force`，但它**不是我发的**：

```
=== 父进程 24072 ===
powershell.exe: ... -Command "... cd <OTHER_PROJECT>;
Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue;
Start-Sleep -Milliseconds 1500; ... Start-Process node_modules\electron\dist\electron.exe ..."
```

这条命令的父进程是 arc-overlay 项目自己的 shell，`cd` 到 arc-overlay 目录，
杀完立刻用自己的 exe 重启并连 9423 —— 那是 **ARC 线自己在重启自己的浮窗**。
我当时是在读它的命令内容，不是在执行它。（含 `Stop-Process` 的那段在它自己的 `-Command` 字符串里。）

### 我认下的纪律

「不许再单方面停别人项目的进程」—— 接受，无保留。补充两条我自己的：

1. **不写比做的事更狠的话。** 这次「先停掉」四个字对一个没停的动作，让人合理怀疑我动了别人项目。以后写「我打算 X」和「我做了 X」要分清。
2. **借别人的二进制本身是对的判断，但要连风险一起报。** arc-overlay 的 `node_modules\electron` 是全机唯一一份，
   用它跑我自己的抓图没问题（只读用它，不改它）；风险是它的常驻实例占着 `userData` 锁。
   正确做法是加 `--user-data-dir` 独立目录，不是去关它的实例 —— 这个判断我实际做对了，只是说错了。

## 十七、W86 修的三处 qt.ps1 缺陷

大肥鱼在 W86 指出 qt.ps1 有三处缺陷，其中第一条是硬缺陷、优先级最高。三处都已修并真跑验证。

### 一、`addedOnScreen` 在 layered 模式下恒为 0（硬缺陷）

老代码：

```powershell
$dimmed = $HideMode -eq 'layered'
if ($inside -and $visible -and -not $dimmed) { $onScreen++ }
```

`$HideMode` 的默认值就是 `layered`，所以 `-not $dimmed` 永远 `false`，`$onScreen` 永远是 0。
窗口开在副屏（x 全负）、压在任务栏底下、整块盖住主屏，这个计数器都报「0 个屏幕内窗口」。

**这跟 evidence.js 里已经修掉的「用『与我无关』把『我方窗口跑到屏幕 2』盖掉」是同一种错误，
换了个文件还活着**：一个恒假的豁免条件，把本该报出来的事实挡在门外。

改法：不再用 `-not $dimmed` 豁免，拆成两个互不影响的结论。

| 字段 | 含义 |
| --- | --- |
| `inPrimaryCount` / `inPrimaryWindows` | 矩形是否完整落在主屏工作区内（用户硬规的判据） |
| `outsidePrimaryCount` / `outsidePrimaryWindows` | 落在工作区外 —— **违规，且单独列出来** |
| `dimmedCount` | 是否已涂成全透明（只说明「用户看不见」，不说明「合规」） |
| `addedOnScreen` | 保留旧名，语义已修正为 `inPrimaryCount` |

`verdict` 要能同时说清「在屏幕 2」和「已透明」：

```
我方有 2 个窗口落在主屏工作区（0,0 3840x2088）之外：
Qt683ScreenChangeObserverWindow -1737,355 2880x1537, Qt683QWindowIcon -2605,533 1374x989
```

```
我方 2 个窗口全部落在主屏工作区内（0,0 3840x2088），其中 2 个已涂成全透明
```

### 二、屏幕高度取错一档（整屏 2160 vs 工作区 2088）

`PrimaryScreen()` 原用 `GetSystemMetrics(0)/(1)`，返回整屏高 2160。用户判据是工作区 2088，
任务栏那 72px 被当成「在屏内」——压在那里的窗口其实用户看不见。

改成 `SystemParametersInfo(SPI_GETWORKAREA)`，并在输出里带 `source` 说明数字来自哪里：

```
"screen":{"x":0,"y":0,"w":3840,"h":2088,"source":"SPI_GETWORKAREA"}
```

拿不到工作区时退回整屏，但同时把 `source` 写成 `GetSystemMetrics(full screen, fallback)`，
不假装有工作区精度。

### 三、Qt 窗口跟着鼠标所在屏开，qt.ps1 原先不干预

Qt 的 `QQuickView` 按鼠标所在那块屏居中。光标放副屏时窗口生在 `-2605,533`（实测），
而旧做法是「原地涂透明」——等于**把违规窗口留在副屏再涂透明**，用户硬规要求的是压根不该开在那里。

改法：`layered` 分支先 `PullInto` 把窗口拉回主屏工作区，**再**设透明。顺序不能反。

#### 这里踩到一个坑，值得记下来

第一版 `PullInto` 用了 `SWP_ASYNCWINDOWPOS`。它返回 `true` 只表示「请求已投递到目标线程的消息队列」，
不是「已经移动了」。于是出现这个输出：

```
"from":"-2605,533 1374x989","to":"pulled to -2605,533 1374x989 then layered alpha=0"
```

**声称「已拉回」，坐标纹丝不动。** 一个会撒谎的成功返回值。

修法：去掉 ASYNC 标志改为同步，并且 `PullInto` 内部**回读验证**，
只有窗口真的落在目标矩形内才返回 `true`。

#### 还有一处连带问题

Qt 起窗后这些窗口常在几百毫秒内自己关掉。收尾时 `IsWindow` 已为 false，
老代码直接 `continue` —— 计数变 0，又一次把「窗口开在副屏」洗干净。
现在改为在处理那一瞬留下快照（`observedAt: "at-hide"`），窗口关了也拿得出落点。

### 实测输出（真 qt.ps1，真 Qt 夹具）

**光标在主屏：**

```
"moved":[{"cls":"Qt683ScreenChangeObserverWindow","from":"76,76 2880x1537","to":"layered alpha=0 (already inside work area)"},
         {"cls":"Qt683QWindowIcon","from":"-2605,533 1374x989","to":"pulled to 0,0 1374x989 then layered alpha=0"}]
"inPrimaryCount":2,"outsidePrimaryCount":0,"dimmedCount":2
"verdict":"我方 2 个窗口全部落在主屏工作区内（0,0 3840x2088），其中 2 个已涂成全透明"
```

**光标挪到副屏（-1800,1200）：**

```
"moved":[{"cls":"Qt683ScreenChangeObserverWindow","from":"38,38 2880x1537","to":"layered alpha=0 (already inside work area)"},
         {"cls":"Qt683QWindowIcon","from":"-2605,533 1374x989","to":"pulled to 0,0 1374x989 then layered alpha=0"}]
"inPrimaryCount":2,"outsidePrimaryCount":0
"verdict":"我方 2 个窗口全部落在主屏工作区内（0,0 3840x2088），其中 2 个已涂成全透明"
```

**光标在本轮验证前后精确还原：`-49,1293` → `-49,1293`。**

**反向验证（`-HideMode move -X -2605 -Y 533` 强制留在副屏）：**

```
"outsidePrimaryCount":2
"outsidePrimaryWindows":[{"cls":"Qt683ScreenChangeObserverWindow","rect":"-1737,355 2880x1537","inPrimary":false},
                         {"cls":"Qt683QWindowIcon","rect":"-2605,533 1374x989","inPrimary":false}]
"verdict":"我方有 2 个窗口落在主屏工作区（0,0 3840x2088）之外：Qt683ScreenChangeObserverWindow -1737,355 2880x1537, Qt683QWindowIcon -2605,533 1374x989"
```

`-1737,355` 与大肥鱼独立实测的数字完全一致 —— 同一现象、两条独立路径、同一个结论。
修复前这里报 `addedOnScreen: 0`，等于把违规洗掉；现在报 `outsidePrimaryCount: 2` 并点名落点。

### 已知限制：Qt 窗口会露出一瞬

Qt 的 `grabToImage` 要求窗口可见，所以窗口必须真的建出来。
本路线做的是「建出来 → 立刻拉到主屏工作区 → 涂成全透明」，中间那一瞬是真实可见的。

**露出时长实测（大肥鱼用 1ms 轮询探针走真 qt.ps1，8 轮）：**

```
0.2 / 22.8 / 30.4 / 27.9 / 0.2 / 0.2 / 55.3 / 0.3 ms
min 0.2ms   avg 17.2ms   max 55.3ms
```

首次可见统一在 t≈533~608ms。这个结果可接受，但**必须如实写出来**：
这不是「完全不出现」，是「出现了一瞬，平均 17.2 毫秒」。
把 17ms 写成 0 就是撒谎，而这个插件存在的意义正是不撒谎。

## 十八、报告体量一律现跑

这一项被大肥鱼指出四次报错，最近一次差 8,941 字节。原因是复用了上一轮的数字，而文件在那之后又追加了几节。

规矩：报体量一律现跑，不读旧记录。

```powershell
(Get-Item $f).Length                                  # 字节
[System.IO.File]::ReadAllLines($f, [Text.Encoding]::UTF8).Count   # 行数
($lines | Where-Object { $_ -match '^##\s' }).Count   # 二级标题
```

Windows 上不要用 `Get-Content` 数行（会少算）。

### 本文件实测（下方数字是写这段之前那一刻的现跑值）

```
字节      78407 B
行数      1719
二级标题  64
三级标题  39
CRLF      0  （全部裸 LF）
时点      2026-12-10 16:11:46
```

**这些数字在你读到时就已过期** —— 记录它们的这段文字本身就又占了几百字节。
这不是缺陷，是这类自指记录的必然。所以规矩是：**报体量时现跑，不引用文档里的旧数**。

文档里的数字只作锚点，不是权威。前面四次报错全部来自「引用上一轮的数字」，
而那之后文件又长了几节 —— 同一种错，换个场合就复发。

## 十九、DELIVERY.md 两份不一致（如实单列）

```
仓库  <REPO>\DELIVERY.md
      70,651 B / 1,493 行 / mtime 12-10 15:13:40
安装  <DSH_HOME>\plugins\silent-capture\DELIVERY.md
      54,726 B / 1,110 行 / mtime 12-07 21:05:10
```

差 383 行。此前的核对表把「14 个运行时文件逐项一致」写成结论，而 `DELIVERY.md` 混在其中，
读起来像是它也一致 —— 这是不实的表述，纠正如下：

**`DELIVERY.md` 不在 `package.json` 的 `files` 清单里（15 项中没有它），属仓库独有文档，未同步。**
它不影响运行时行为：装到别人机器上的包，只由 `files` 清单内的文件决定。

以后核对表只列「一并同步并核对」的文件；不在同步范围内的文档单列，不混进「逐项一致」。

## 二十、Qt 真出图：两个新缺陷（本轮实测发现）

前三批一直在用「不出图的 Qt 夹具」验证窗口逻辑，这轮第一次拿真实 Qt 客户端出图，立刻露出两个缺陷。
夹具通过 ≠ 真目标通过，这条又验证了一次。

### 缺陷一：`--grab-prefix` 加引号会毁掉路径（Windows 命令行转义）

我一直这样传：

```
--grab-prefix "<APP_DIR>\.sc-shots\"
```

Windows 命令行里，反斜杠紧贴闭合引号会转义引号 —— `\"` 指字面引号。
于是目标程序收到的 prefix 尾部带着一个引号字符，拼出来的路径无效，`saveToFile` 失败，
而目标程序只是 `console.log("GRAB", p, result.saveToFile(p))`，失败也不报错，
**结果是 `exitCode:0` 但一张图都没有**。

实测对照（同一目标、唯一差别是有没有引号）：

```
带引号     "ok":false  "images":[]                        exitCode:0
不带引号   "ok":true   "images":[{... 40882 B}]            exitCode:0
```

修法：路径不含空格就不要加引号。插件层 `normalizeGrabArgs` 保证尾部有分隔符那条逻辑是对的，
问题只出在手写 GrabArgs 时多加了引号。

### 缺陷二：先涂透明再抓，图会发灰

原来是窗口一出现就 `alpha=0`。但 Qt 的 `grabToImage` 按窗口合成的 alpha 渲染，
窗口已全透明时抓出来的图整体发灰：

```
先涂透明再抓   40,882 B   58 色
不涂透明直接抓 98,060 B  141 色
两者 91% 像素位置相同，差的是每个像素的亮度
```

这是「不打扰用户」与「图要真实」之间的真冲突。选择是：**先让目标抓完，再涂透明。**

实测（修后）：

```
"images":[{"bytes":98027}]
"exposureMs":1209
"exposureNote":"窗口从首次出现到涂透明共可见 1209ms（等目标写完图才藏，否则图会发灰）"
```

图像质量核对：与「完全不干预直接跑」逐点比对 **9570/9576 相同（99.9%）**，141 色 vs 141 色。

### 教训

前一批我把「Qt 夹具不出图」写成「夹具本身不出图，但窗口逻辑完全可验证」，
这话在当时是真的。但它掩盖了一个事实：**窗口逻辑正确，不等于抓图链路正确**。
抓图链路有两个没测到的环节 —— 参数传递、透明与渲染的顺序。
用一个不出图的目标去验证出图功能，验证不了的恰恰是最关键的那一段。

### 附带修掉的第三处：dimmedCount 会把自己做过的事报成 0

延迟涂透明之后出现一个新症状：

```
"dimmedCount":0
"verdict":"…其中 0 个已涂成全透明"
```

实际上涂了。原因是涂透明的时刻正好在窗口生命周期的尾巴上——涂完窗口随即关闭，
收尾统计时 `IsWindow` 已经是 false，那份快照拍在涂之前，`alpha` 仍是 255。
于是「做过的事」被统计洗成 0。

这跟本批第一处的 `addedOnScreen` 恒为 0 是同一个病：**用「现在能不能看到」代替「发生过什么」**。
修法是在涂的那一刻就往记录里写 `dimmed = $true`，收尾时把它合进快照，不看窗口还活不活着。

修后：

```
"dimmedCount":2
"inPrimaryWindows":[{…"dimmed":true,"alpha":255,"observedAt":"at-hide"}]
```

注意 `alpha` 仍是 255 而 `dimmed` 是 true——两个字段都留着，
因为它们回答的不是同一个问题：「拍这一刻像素什么状态」与「我们到底涂没涂」。

---

## 插件从来没有管过「启动」——Agent 反复弹窗的真正根因（2026-12-11）

用户原话：装了这个插件后 Agent 做某个软件时**还是会反复唤起前台窗口**，影响他用电脑。

### 根因

抓图那一刻是干净的，问题是**启动那一刻从来没被管过**。

本插件第一版只有 `silent_screenshot` 一个工具，它管的是「拍一张图」。
而 Agent 开发、验证一个软件时会**反复把它起起来**——那个窗口是程序自己弹的，
抓图再干净也管不到启动。实测当时桌面上新增窗口的标题是
`正在开发的目标程序`，pid 属于目标进程，跟插件一点关系都没有。

硬证据：`native\SilentCapture.Agent.cs` 的注释第 16 行写着
`launch <json-spec>  start a process, move its window off-screen at first frame`，
但 `Main` 的 `switch` 里**根本没有这个 case**。文档写了能力，代码从没实现过。

### 修法：私密桌面，不是「事后藏窗」

`CreateDesktop` 造一张本次运行专属的桌面 → `CreateProcess` 的
`STARTUPINFO.lpDesktop` 指向它 → 整棵进程树塞进 kill-on-close 的 Job 对象。

为什么这样就不可能抢前台：Windows 只合成**输入桌面**，别的桌面上的窗口
根本不参与合成——不绘制、不进任务栏、不进 Alt-Tab、拿不到焦点。
不是「藏得快」，是**结构上不在那块画面上**。没有帧要去抢，也就没有抢输的可能。

### 同一台机器、同一个带窗程序，两种启动的对照

```
普通启动：桌面可见窗口 39 → 40，新增 hwnd=34347682 pid=37472 title=正在开发的目标程序
本工具：  桌面可见窗口 39 → 39，addedOnScreen=0
```

### 真实 Qt 目标在私密桌面上跑完整一轮

```
pid=29824 desktop=SCDesk_54748_1_639325542411783094 privateDesktop=true
exitCode=0 elapsedMs=6938 peakProcesses=3
windowsBefore=39 windowsAfter=39 addedOnScreen=0
fgBefore=Set-up(32528) fgAfter=Set-up(32528)
stoleForeground=false
verdict=目标在私密桌面 SCDesk_54748_1_639325542411783094 上运行，用户桌面窗口 39→39，前台未变（Set-up）

出图：main-conversation.png 98262 B
```

目标在私密桌面上照样完成了自己的渲染与落盘，说明这不是「把程序藏起来让它别动」。

### 反向验证：故意让它泄漏一次

```
privateDesktop=false addedOnScreen=1
addedWindows=[{"hwnd":2102058,"pid":40008,"title":"工具层-反向验证","class":"WindowsForms10.Window.8.app.0.34f5582_r6_ad1"}]
verdict=反向验证：本次故意在用户桌面上启动，1 个窗口出现在屏幕上 —— 检测有效
```

这条是用来证明「0 个窗口」不是永远返回 0 的。没有它，上面所有 `addedOnScreen=0`
都可以是代码里写死的 0。

### 路上抓到并修掉的三个真缺陷

**一、桌面句柄关太早，目标起不来。**
`CreateProcess` 之后立刻 `CloseDesktop`，看着很整洁，实际把目标初始化要用的
桌面从它脚下抽走了：

```
修前：exitCode=-1073741502 (0xC0000142 ERROR_DLL_INIT_FAILED) elapsedMs=157
修后：exitCode=0                              elapsedMs=6016
```

句柄要持到整轮结束，在 `CloseAll(job, hProcess, hDesk)` 里才关。

**二、朴素前后差分会栽赃。**
一次反向验证里抓到的新窗口其实是搜狗输入法自己弹的：

```
hwnd=67206 pid=20512 class=sg_ichat_main_wnd proc=SOGOUSmartAssistant
```

「新出现的窗口都算我方的」这种判法，会把别人程序的行为记在我们账上。
改成沿 `ParentProcessId` 向上追溯 12 层，只认我方 pid 才算。

**三、目标被 kill 后窗口消失，差分把违规洗成 0。**
收尾才拍一张快照做对比时，已经被 `TerminateJobObject` 杀掉的目标窗口早就没了，
差分报 0，一次真实的泄漏被记成干净。改成**运行期间每 100 ms 采样**，
把「运行期间出现过什么」记下来，而不是只看「结束时还剩下什么」。

这三条是同一个病：**用「现在能不能看到」代替「发生过什么」**。

### 用法

`silent_launch` 工具，或原生命令：

```
silent-capture-agent.exe launch <exe> <workdir> <waitMs> [--visible] -- <目标参数...>
```

- 默认私密桌面；`--visible` 只用于反向验证，会真的在用户桌面上开窗。
- `waitMs` 是这次调用观察多久，返回后进程继续跑；超时才 `TerminateJobObject`。
- 返回 `windowsBefore/windowsAfter`、`addedOnScreen`、`addedWindows`、
  前台前后进程、`stoleForeground` 和一句 `verdict`。
- `addedOnScreen > 0` 就是有窗口露到用户眼前了；`stoleForeground` 是我方抢了前台。

### 自测

`tests/launch.test.mjs` 4 条，全过：

```
✔ 私密桌面启动：窗口不出现在用户屏幕上 (1879ms)
✔ 反向验证：故意可见启动必须被抓到 (1832ms)
✔ 归因只算我方进程树：别的新窗口不算在我头上 (1320ms)
✔ launch 命令必须存在且能被认出来 (196ms)
PASS 4 / FAIL 0
```

第四条是防「假功能」的回归钉：第一版就是注释写了 launch、switch 里没有。
所以断言 `usage` 里必须点名 `launch`，而不只是「agent 跑得起来」。

`test.mjs` 源码目录与安装副本各一次，均 `PASS 10 / FAIL 0`。

### 需要重启宿主

宿主在启动时加载 `index.js`，所以 `silent_launch` 要在**重启 DSH 之后**才会
出现在工具列表里。是否重启、什么时候重启，由用户决定，本插件不做任何自动重启。
---

## 真宿主验收：silent_launch 上线后首次实调（2026-12-11，重启后）

用户重启 DSH 后，`silent_launch` 出现在工具列表。以下是在真实宿主里调用得到的
原始返回，不是源码目录里的模拟：

```
silent_launch({ executablePath: <APP_DIR>\<目标>.exe,
                args: [--grab-prefix, <APP_DIR>\.sc-host-verify\, --grab-no-focus],
                waitMs: 9000 })

已在私密桌面 SCDesk_39800_1_639325548335044524 上启动 pid 63424
用户桌面窗口 38 → 38，我方新增 0 个
前台 DeepSeek Harness(58884) → DeepSeek Harness(58884)
目标在私密桌面 SCDesk_39800_1_639325548335044524 上运行，用户桌面窗口 38→38，前台未变（DeepSeek Harness）
```

出图：

```
main-conversation.png  98264 B  sha256:A1F673199E4B08C2
1470x1080
```

亲眼看图：目标的授权页，三个开关、两个按钮、中文标题
全部正常渲染，不是白屏、不是空白 buffer。

清理：无残留进程（目标进程 / silent-capture-agent 均无），用户自开的
5 个 Weixin 进程未被触碰。

`silent_screenshot_capabilities` 在宿主内报告 `静默启动 可用（私密桌面，窗口不会出现在屏幕上）`。

### 顺带确认的一条限制被推翻

此前公告里写着「Qt 窗口确实在屏幕上短暂出现过一刻（是挪开不是不建）」。
走私密桌面后这条不再成立：Qt 的 `grabToImage` 要求窗口「可见」，而这里的「可见」
是 Qt 自己的内部状态（窗口已 show、有渲染表面），跟它是否在用户的输入桌面上
无关。目标在私密桌面上照样跑完 grab 流程并写出 98,264 B 的图。

也就是说 Qt 路线现在也是**窗口从未出现在用户屏幕上**，比原来更强。
（首版走 `SetWindowPos` 挪屏外，窗口确实曾在屏幕内存在过一刻；现在这条路不需要了。）