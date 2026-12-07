# dsh-silent-capture 交付说明

日期：2026-12-04
状态：功能与自测全部完成，真实宿主调用已验证。**未对外发版**，交「插件·发版」打包上传。

## 一句话

给 Bot 一个工具 `silent_screenshot`，不抢前台、不动鼠标键盘，就能拍到真实渲染画面。
三类目标：网页（无头浏览器）、Electron（隐藏窗口）、Qt/原生窗口（挪屏外）。

插件名 `dsh-silent-capture` v0.1.0，装 `C:\Users\<user>\.dsh\plugins\silent-capture\`。

## 真实宿主调用记录（三条，原始输出）

### 网页路线
```
web 路线出图：C:\Users\<user>\.dsh\plugins\silent-capture\.shots\web-20261204-185934.png
1440x900  348886 B  sha256_16=da932a70a89153f5  1621ms
前台自检：Feishu(36052) -> Feishu(36052)
归属链：36052 < 16740
结论：前台没动过，没打扰使用者
页面标题 Silent Capture Fixture
视口 1440x900
浏览器 chrome.exe
```

看图确认：中文字形、12 色块渐变、Canvas 2D 曲线（带控制点）、SVG 波形全部真实渲染，
不是白屏也不是掉字体。

### Electron 路线
```
electron 路线出图：C:\Users\<user>\.dsh\plugins\silent-capture\.shots\electron-20261204-185941.png
1899x1106  662760 B  sha256_16=e6a84f01eada2541  1976ms
前台自检：Feishu(36052) -> Feishu(36052)
归属链：36052 < 16740
结论：前台没动过，没打扰使用者
页面标题 Electron Fixture
地址 http://127.0.0.1:61111/
Electron v43.8.7
目标 electron.exe
窗口 visible=false focused=false size=1899x1106
```

`visible=false focused=false` 是关键：窗口全程没显示过，画面照样完整。

### Qt 路线
```
qt 路线出图：C:\Users\<user>\.dsh\plugins\silent-capture\.shots\qt-20261204-185949.png
1470x1080  44978 B  sha256_16=e0dd5e51f5256ec5  4292ms
前台自检：Feishu(36052) -> Feishu(36052)
归属链：36052 < 16740
结论：前台没动过，没打扰使用者
挪出屏幕 2 个窗口：Qt683ScreenChangeObserverWindow 25,25 1920x1025 -> -20000,0; Qt683QWindowIcon 783,306 995x757 -> -20000,0
位置还原 false
注册表 dark 原值 1(int) 已还原 true
前台采样 29 次，目标 exit 0
备注 some windows had already closed before position restore
```

看图确认：目标应用 深色会话预览界面，"还有 1 件要你签，另一件在做。"、星标图标、
薄荷绿/蓝色频道图标、底部输入框全部真实渲染。

## 反向验证（证明检测真的在工作）

故意让工具在抓图中途抢一次前台，自检必须报出来。

```
victim: pid=43376 hwnd=23214814 640x420
原始前台: Feishu(36052)

[中途抢前台] ok=true now=window-fixture(43376)
web 路线出图：...web-20261204-190030.png
1200x800  272552 B  sha256_16=f3ec44d95a6fc122  2471ms
前台自检：Feishu(36052) -> window-fixture(43376)
归属链：43376 < 17800 < 50964 < 45712 < 45416 < 45668 < 11088 < 10912 < 1468
结论：我方抢了一次前台，已还原给 Feishu(36052)（算擦边，如实报出）

foreground.stole = true
还原前台: ok=true now=Feishu(36052)

反向验证（工具层）: PASS —— 工具如实报出了「我方抢前台」
```

`stole=true` 且归属链追到了自己起的进程树（`window-fixture` 是我们 spawn 的）。
这一条证明自检不是永远输出 `stole=false` 的摆设。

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

## 已知限制

1. **Qt 路线必须给目标自带的抓图参数**（`grabArgs`）。Qt 没有通用外部抓图办法：
   hidden 与 `QT_QPA_PLATFORM=offscreen` 都报 `item's window is not visible`；
   `PrintWindow` 在 D3D 渲染上 geom-fail 且句柄数百毫秒内失效。不给就明确报错。
2. **hidden 下 CDP 截图会超时**，所以 Electron 必须走原生 `capturePage`。不是可选优化。
3. **Qt 窗口确实在屏幕上存在过一瞬间**（起窗到挪走之间）。这条是「挪开」不是「不建」。
4. **只支持 Windows。** 前台自检和 `SetWindowPos` 都是 Win32 API。
5. **网页路线需要系统装有 Chromium 内核浏览器**，不捆绑浏览器。
6. **`index.js` 不得 import `@deepseek-ai/*`** —— profile 插件的 peer 依赖解析不到。
   工具定义用纯对象形态 + 原生 JSON Schema。
7. **Qt 位置还原可能返回 `false`**：辅助窗口在目标退出前先自己关了，不是失败。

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

## 自测命令

```
node tests/load.test.mjs                          # 加载 + 宿主 schema 校验 + 零依赖查死
node tests/e2e.test.mjs web                        # 网页端到端（自己起测试页）
node tests/e2e.test.mjs electron <electron.exe> <app.cjs>
node tests/e2e.test.mjs qt <qt-app.exe> "<grabArgs>" <cwd>
node tests/verify-negative.test.mjs                # 反向验证
```

全部当前状态：`load` PASS、三条 e2e PASS、`verify-negative` PASS。

## 结构

```
index.js                      工具注册（纯对象，零 @deepseek-ai 依赖）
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

## 交给发版

- 包名 `dsh-silent-capture`，版本 `0.1.0`
- `files` 已含 `index.js / lib/ / scripts/ / native/ / bin/ / cordis.patch.yml / README.md`
- **不要**把 `node_modules` 打进包（插件零运行时依赖）
- 装法：`plugin_manager install_bundle link:<插件目录>`，
  再 `set_bundle enabled:true`
- 装完验证：调 `silent_screenshot_capabilities`，应报四条都可用
