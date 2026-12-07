# dsh-silent-capture

不抢前台、不动鼠标键盘，拍到**真实渲染画面**的 DSH 插件。

给 Bot 一个工具 `silent_screenshot`，覆盖三类目标：

| 目标 | 姿态 | 一个窗口都没开？ |
|---|---|---|
| 网页 / 本地 HTTP 服务 | 无头 Chromium + CDP 截图 | 是，完全不建窗口 |
| Electron 应用 | `show:false` 隐藏窗口 + 原生 `capturePage` | 是，不进任务栏 |
| Qt / 原生窗口 | 照常可见启动，起窗瞬间 `SetWindowPos` 挪到屏幕外 | 是，但确实短暂存在过 |

每次调用都返回**前台自检**：抓图前 `pid/进程名` → 抓图后 `pid/进程名` + 归属链 +
是否我方抢了前台。这不是装饰，是被反向验证过的判据。

## 为什么三类要分开

同一页面实测四种姿态（源自 `（早期实现）` 的成果）：

| 姿态 | `capturePage` | `page.screenshot`(CDP) | 抢前台 |
|---|---|---|---|
| hidden | ✓ 123 KB | ✗ 超时 | 否 |
| offscreen | ✓ 123 KB | ✓ 123 KB | 否 |
| minimized | ✓ 123 KB | ✗ 超时 | 否 |
| visible | ✓ 123 KB | ✓ 123 KB | — |

四组 `distinctColors` 都是 1766/1767、非白像素 87.5%，与 visible 那组完全一致——
隐藏窗口渲染出的是同一张画面，不是白屏。

**结论**：默认走 `hidden + capturePage`。比 offscreen 干净（不占屏幕坐标、不进任务栏），
比 minimized 稳（不存在被误还原的风险）。

Qt 是例外，两条更干净的路都不成立：

- `hidden` → 不出图，报 `item's window is not visible`
- `QT_QPA_PLATFORM=offscreen` → 同上
- `PrintWindow` → D3D 渲染拿不到内容（实测 geom-fail，句柄还在数百毫秒内失效）

唯一可行是照常可见启动、起窗瞬间挪到屏幕外。实测挪屏外那张与屏幕内那张像素逐项一致
（1619 vs 1623 色）。**因此 Qt 路线必须由目标自带抓图参数**，插件不假装能通用截图。

## 前台自检怎么判

不能只比「抓图前后前台是不是同一个窗口」——别的程序自己会抢前台（实测跑脚本期间
无关应用 ↔ DS Bot 之间来回换过三次，与截图无关），那样会误报成「我们打扰了用户」。

正确判据：**新的前台进程是不是我们自己起的进程树里的**，沿 `ParentProcessId` 向上追 12 层。

| 情况 | 判定 |
|---|---|
| 前后同一个 pid | `stole=false`，没动过 |
| 变了，但新前台不在我方进程树里 | `stole=false, changedByOthers=true`，别人的账 |
| 变了，且新前台在我方进程树里 | `stole=true` —— 如实报出，并尝试还原 |
| 还原失败 | 调用**报错**，不返回 `ok:true` |
| 读不到前台 | `attributable=false`，如实说「无法自证」，**绝不当成没抢** |

## 安装

插件装 `C:\Users\<user>\.dsh\plugins\silent-capture\`，不放安装目录
（升级会整个替换掉安装目录）。

```
plugin_manager install_bundle  link:C:/Users/<user>/.dsh/plugins/silent-capture
```

`plugin_manager` 会自动往 profile 的 `package.json` 里写两处：`dependencies` 加一条
`link:`、`dsh.profile.bundles` 追加 `dsh-silent-capture`。装完 `set_bundle` 一次启用。

`cordis.patch.yml` 用 `- insert:` 形式。不带 `insert` 的 `- id:` 行按 loader 语法是
「覆盖已有项」，目标不存在时会被静默跳过，插件就永远不出现。

### 两个装不上的坑（都踩过）

**① `index.js` 里不能 import 任何 `@deepseek-ai/*`。**
插件装进 profile 后，它的 `peerDependencies` 无法从插件自己的目录解析——pnpm 会明确
警告 `The linked in dependency will not resolve the peer dependencies`，然后报
`Cannot find package '@deepseek-ai/dsh-tools'`。所以工具定义走宿主 `ctx.tools.register`
接受的纯对象形态，参数直接写原生 JSON Schema，不经过 `defineTool()`。
`tests/load.test.mjs` 第一条就是查死这一点。

**② 别在插件目录里留 `node_modules` 指向 DSH 安装目录的 junction。**
本地测试时建 junction 能过，但 install 之后 profile 用的是自己那份解析，
junction 不会被带过去，反而掩盖真实失败。测试解析靠 `tests/load.test.mjs` 里
显式 `import('file:///...dsh-tools/lib/index.js')` 拿宿主的校验器，不在插件里放依赖。

## 用法

```
silent_screenshot({ route: 'web', url: 'http://127.0.0.1:5173/' })
silent_screenshot({ route: 'electron', executablePath: '<app>.exe' })
silent_screenshot({ route: 'electron', executablePath: '<electron.exe>', appArgs: ['<app>/main.cjs'] })
silent_screenshot({
  route: 'qt',
  executablePath: '<qt-app>.exe',
  grabArgs: '--grab-prefix C:\\out\\shot- --grab-no-focus',
  envPath: 'H:\\Qt\\6.8.3\\mingw_64\\bin',
  registryKey: 'HKCU:\\Software\\<app>\\appearance',
})
```

先看这台机器能跑哪几条：

```
silent_screenshot_capabilities({})
```

## 返回

```json
{
  "ok": true,
  "route": "web",
  "png": { "file": "...", "width": 1440, "height": 900, "bytes": 348886,
           "sha256_16": "da932a70a89153f5", "elapsedMs": 1817 },
  "foreground": {
    "before": "Feishu(36052)", "after": "Feishu(36052)",
    "chain": "36052 < 16740",
    "attributable": true, "stole": false, "changedByOthers": false,
    "restored": false, "restoredBy": "not-needed",
    "conclusion": "前台没动过，没打扰使用者"
  },
  "detail": "页面标题 ...\n视口 1440x900\n浏览器 chrome.exe"
}
```

## 已知限制

1. **Qt 路线必须给目标自带的抓图参数。** Qt 没有通用的外部抓图办法：
   hidden 与 offscreen 不出图，`PrintWindow` 在 D3D 渲染上拿不到内容。
   不给 `grabArgs` 时工具直接报错并说明原因，不会假装拍到了。
2. **hidden 下 CDP 截图会超时。** 这是 Electron 路线必须走原生 `capturePage` 的原因，
   不是可选优化。想改回 CDP 会直接失败。
3. **Qt 窗口确实在屏幕上存在过一瞬间**（起窗到挪走之间）。这条路线是「挪开」不是「不建」。
4. **前台自检依赖 `bin/silent-capture-agent.exe`**（随插件分发，Windows）。
   缺了它 `attributable=false`，工具会如实说「无法自证」，不会说「没打扰」。
5. **`ELECTRON_RUN_AS_NODE=1` 会让 Electron 路线静默失效。** 有这个变量时
   `electron.exe` 退化成普通 node，`require('electron')` 永远拿不到。插件起进程前
   会显式删掉它。
6. **`NODE_OPTIONS=--require` 里路径必须用正斜杠。** 反斜杠会被当转义符吃掉，
   报 `Cannot find module 'H:AppsDeepseek...'`。插件内部已转。
7. **只支持 Windows。** 前台自检、`SetWindowPos` 挪屏外都是 Win32 API。
   非 Windows 上 `silent_screenshot_capabilities` 会如实报不可用。
8. **网页路线需要系统装有 Chromium 内核浏览器**（Chrome 或 Edge）。
   不捆绑浏览器——装插件不该顺带装几百 MB。可用 `DSH_SILENT_CAPTURE_BROWSER` 指定。
9. **`index.js` 不得 import `@deepseek-ai/*`。** profile 插件的 peer 依赖解析不到，
   见上面「两个装不上的坑」。加依赖前先想清楚，改成纯对象注册。
10. **Qt 路线跑完窗口位置还原可能返回 `false`**，因为 Qt 的辅助窗口
    （`Qt683ScreenChangeObserverWindow`）在目标退出前先自己关了。
    这不是失败：目标已经 `exit 0`，主窗口随进程消失，位置还原自然无从谈起。
    返回里会带 `备注 some windows had already closed before position restore`。

## 自测

```
node test.mjs                       # 发版判据用：load + web，输出 PASS n / FAIL 0
node test.mjs --quick               # 只跑 load（不启浏览器）
node test.mjs --with-negative       # 额外跑反向验证（会短暂抢前台后还原）
node test.mjs --only load,web       # 指定子项
```

`test.mjs` 是发版流水线第 1 步的入口（`scripts/release.mjs` 只认插件根目录下的
`/^test.*\.mjs$/`，并要求输出里有 `PASS <n>` 与 `FAIL <n>`）。它**不进发布包**：
依赖 `tests/` 与 `scripts/fixture-server.mjs`，这些不随包分发。

单项也能跑：

```
node tests/load.test.mjs            # 模块可加载、工具可注册、schema 无 $ref
node tests/e2e.test.mjs web         # 网页路线端到端
node tests/e2e.test.mjs electron <electron.exe> <app entry>
node tests/e2e.test.mjs qt <qt-app.exe> "<grab args>" <cwd>
node tests/verify-negative.test.mjs # 反向验证：故意抢前台，自检必须报出来
```

`tests/verify-negative.test.mjs` 是这个插件最该跑的那个测试。它证明前台自检
不是永远输出 `stole=false` 的摆设。**它按设计会短暂抢前台**，所以默认不跑，
必须显式 `--with-negative` —— 任何实测都不得打扰用户前台。

## 结构

```
index.js                      工具注册（silent_screenshot / silent_screenshot_capabilities）
test.mjs                      发版自测入口（不进发布包）
lib/png.js                    PNG 头读数（零依赖，不解码像素）
lib/foreground.js             前台观测 / 归属链 / 判定 / 还原
lib/web.js                    无头 Chromium + 最小 CDP 客户端
lib/electron.js               hidden 窗口 + capturePage 调度
lib/qt.js                     Qt 路线调度（含 grabArgs 目录解析）
scripts/electron-hook.cjs     注入 Electron 主进程的抓图 hook
scripts/qt.ps1                Qt 挪屏外 + 三样还原（位置/注册表/前台）
scripts/foreground.ps1        前台探针的 PowerShell 版（备份实现，不进包）
scripts/window.ps1            窗口定位 / 挪动的 PowerShell 版（不进包）
native/SilentCapture.Agent.cs 原生助手源码（fg/chain/restore/windows/move）
native/WindowFixture.cs       反向验证用的最小可见窗口
bin/silent-capture-agent.exe  前台探针编译产物（进包）
bin/window-fixture.exe        反向验证靶子（不进包）
```

发布包只含运行时真正用到的 13 个文件，清单见 `package.json` 的 `files`。

## 许可

MIT
