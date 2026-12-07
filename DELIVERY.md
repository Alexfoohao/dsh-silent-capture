# dsh-silent-capture 交付说明

日期：2026-12-07
状态：功能、自测、发版材料全部完成，本地发版流水线五步全过。
**对外发版（建 GitHub 仓库、建 Release、上传服务器、线上真装）已交「插件·发版」执行。**

## 一句话

给 Bot 一个工具 `silent_screenshot`，不抢前台、不动鼠标键盘，就能拍到真实渲染画面。
三类目标：网页（无头浏览器）、Electron（隐藏窗口）、Qt/原生窗口（挪屏外）。

插件名 `dsh-silent-capture` v0.1.0。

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

故意让工具在抓图中途抢一次前台，自检必须报出来。最近一次原始输出：

```
victim: pid=30224 hwnd=13310468 640x420
[中途抢前台] ok=true now=window-fixture(30224)
web 路线出图：...web-20261205-231817.png
1200x800  272401 B  sha256_16=8438cd7b83f7e04d  2598ms
前台自检：Feishu(36052) -> window-fixture(30224)
归属链：30224 < 29992 < 36244 < 55892 < 45416 < 45668 < 11088 < 10912 < 1468
结论：我方抢了一次前台，已还原给 Feishu(36052)（算擦边，如实报出）

foreground.stole = true
还原前台: ok=true now=Feishu(36052)

反向验证（工具层）: PASS —— 工具如实报出了「我方抢前台」
```

`stole=true`，且归属链一路追到 `45668`（就是我们自己的进程）——
证明这条检测不是摆设。更早一轮（12-04）用 `pid=43376 / hwnd=23214814` 跑出同样结论。

**这条测试按设计会短暂抢前台**，所以它不在默认自测里跑，必须显式 `--with-negative`。
全队硬规矩是任何实测都不得打扰用户前台。

## 前台自检的判据

不能只比「抓图前后前台是不是同一个窗口」——别的程序自己会抢前台
（实测跑脚本期间无关应用 ↔ DS Bot 之间来回换过三次，与截图无关），那样会误报。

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
