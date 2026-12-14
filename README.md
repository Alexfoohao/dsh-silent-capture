# dsh-silent-capture

不抢前台、不动鼠标键盘，拍到**真实渲染画面**的 DSH 插件。

给 Bot 一个工具 `silent_screenshot`，覆盖三类目标：

| 目标 | 姿态 | 一个窗口都没开？ |
|---|---|---|
| 网页 / 本地 HTTP 服务 | 无头 Chromium + CDP 截图 | 是，完全不建窗口 |
| Electron 应用 | `show:false` 隐藏窗口 + 原生 `capturePage` | 是，不进任务栏 |
| Qt / 原生窗口 | 目标自带抓图参数，跑在本次专属的私密桌面上（`hideMode: 'private-desktop'`，默认） | 否：窗口在用户看不到的桌面上真实可见地跑，用户屏幕上没有它的像素 |

每次调用都返回**三重叠证据**，不是一句「我没打扰你」：

1. **前台自检** — 抓图前 `pid/进程名` → 抓图后 `pid/进程名` + 归属链 + 是否我方抢了前台
2. **窗口集 diff** — 抓图前后各枚举一次全部可见顶层窗口，新增一个就是实证「屏幕上多了东西」
3. **全程时间线** — 抓图期间每 250ms 采样一次前台，抓得住「中途抢了一下又还回去」

三条证据连同 PNG 尺寸/哈希落成一份 `.evidence.json` 放在图旁边，事后可复核。
任一指向「打扰」就以 `ok:false` 失败，不粉饰。

## 还有一半：`silent_launch` 管「启动」

抓图不弹窗，只是这件事的一半。另一半是**把程序起起来**——Bot 开发、验证一个
软件时会反复启动它，那个窗口是程序自己弹的，抓图那一刻再干净也管不到启动。

`silent_launch` 让程序跑在一张**本次专属的 Windows 私密桌面**上：

```
silent_launch({ executablePath: 'C:\\app\\app.exe', args: ['--dev'], waitMs: 5000 })
```

| | 普通启动 | `silent_launch` |
|---|---|---|
| 桌面可见窗口 | 39 → **40**（多出一个我方窗口） | 39 → **39** |
| 前台 | 目标程序 | 不动 |
| 结构性保证 | 无 | 窗口在另一张桌面上，不参与合成，拿不到焦点 |

不是「藏得快」，是**结构上不在那块画面上**：Windows 只合成输入桌面，其他桌面的
窗口不绘制、不进任务栏、不进 Alt-Tab。所以不存在「抢输」这种可能。

整棵进程树装进 kill-on-close 的 Job 对象，不会留孤儿——孤儿 GPU 进程正是过一阵
自己跳出来抢前台的典型来源。目标在私密桌面上照样能完成自己的渲染与落盘
（实测 Qt 目标写出 98,262 B 的 PNG）。

返回里照样有硬指标：`windowsBefore/windowsAfter`、`addedOnScreen`、
`addedWindows`（只认我方进程树）、前台前后进程、`stoleForeground`、`verdict`。
`visible: true` 是**反向验证专用**——故意在用户桌面开窗，证明检测真在工作。
`silent_screenshot_capabilities` 会报告这条路线在本机可不可用。

注意：宿主在启动时加载插件，装了新版本要**重启 DSH** 才能看到新工具。

## 第三块：`silent_desktop_look` 把画面拿回来

藏起来只是手段。启动它的 Bot 得能看见结果，否则「藏好了」等于「白起了」——
而 `silent_screenshot_targets` 帮不上忙：它枚举的是**用户桌面**，目标根本不在那里。

`silent_desktop_look` 接着 `silent_launch` 的 pid 往下走：

```
const r = await silent_launch({ executablePath: 'C:\\app\\app.exe', waitMs: 1500 })
const shot = await silent_desktop_look({ pid: r.pid, outDir: 'C:\\tmp\\shots' })
```

返回 PNG 路径、像素尺寸、字节数、sha256 前 16 位，以及目标落在哪张桌面。默认抓
进程树里最大的那个窗口；`window` 指定某一扇，`all` 抓全部候选。

实测（本机，`bin/window-fixture.exe`）：

```
launched pid = 44212   desktop = SCDesk_46600_1_639328161440165333
windows 32 -> 32  added=0  stole=False
look: {"ok":true,"windowsOnDesktop":3,"candidates":1,"captured":1,
       "images":[{"hwnd":3022332,"w":640,"h":420,"rectW":960,"rectH":630,
                  "printFlag":2,"file":"...\\look-3022332.png"}]}
出图 look-3022332.png  12396 B
```

**尺寸为什么是 640x420 而窗口矩形是 960x630**：这台机器 150% 缩放。`PrintWindow`
画的是逻辑像素，而 DPI-aware 进程拿到的是物理矩形，两者差一个缩放系数。画布按
物理矩形给，内容就只占左上角、右下留白——实测过，图能出、`distinctColors` 正常、
非白 40%+，看统计一切正常。所以量尺寸那一小段把线程切成 DPI-unaware，拿到的
640x420 与 `PrintWindow` 实际画的完全一致。两个数字都报出来，好核对口径。

### 这条路为什么不必进目标桌面

早先的记录说「跨桌面抓不到图，抓图进程必须进目标桌面」。实测推翻：

| 做法 | 结果 |
|---|---|
| 从 Default `OpenDesktopW(name)` 开私密桌面 | 成功 |
| `EnumDesktopWindows` 枚举那扇窗 | 打出正确矩形 |
| `PrintWindow(hwnd, hdc, 2)` | **出真图** 640x420、282 色、非白 100% |

所以抓图方留在用户桌面即可，自己一个窗口都不开。三个坑记在这里，都实测过：

1. **`OpenDesktopW` 声明漏 `CharSet.Unicode`** → 名字按 ANSI 读，返回 `err=2`，
   看着像「桌面不存在」，实际是编码错。
2. **桌面句柄必须活到抓图结束**。用完就 `CloseDesktop` 的话，`PrintWindow` 连
   false 两次，读起来像「目标用的表面抓不到」——错在判断目标，实际错在我们。
3. **不要查 `GWL_STYLE` 判可见性**。跨桌面读 style 返回 0，于是每扇窗都像不可见，
   960x630 的主窗被判成 `none matched`。改判面积 ≥100x100 且 class 不以 `UAC`
   开头、不含 `InputIndicator`/`Shell_TrayWnd`/`Progman`。

## 第四块：一个活过多轮调用的桌面

`silent_launch` 是「一次调用一张桌面」：目标与调用同生共死。看一眼单次运行画了什么
够用，但做不了分几步的事——起一个服务、跑东西打它、看结果、整批收掉。那张桌面没有
名字，按定义就再也寻址不到。

`silent_desktop_start` / `_run` / `_stop` / `_list` 把它翻过来：桌面有名字，holder
进程握着句柄，作业对象也有名字，于是后一次调用能把另一个程序塞进同一棵树里。

```
const s = await silent_desktop_start({ label: 'e2e' })
const a = await silent_desktop_run({ desktop: s.desktop, exe: 'C:\\app\\server.exe' })
const b = await silent_desktop_run({ desktop: s.desktop, exe: 'C:\\app\\probe.exe', args: ['--fast'] })
const shot = await silent_desktop_look({ pid: b.pid, outDir: 'C:\\tmp\\shots' })
await silent_desktop_stop({ desktop: s.desktop })      // 一棵树一起收
```

实测（本机，`bin/window-fixture.exe`，全部原始输出）：

```
① start "full-chain"
{"ok":true,"desktop":"SCDesk_41632_639328175085409288",
 "jobName":"SCJob_SCDesk_41632_639328175085409288","holderPid":41656,
 "label":"full-chain","desktopReady":true,
 "desktopsBefore":1,"desktopsAfter":2,"windowsBefore":32,"windowsAfter":32,
 "addedOnScreen":0,"fgBeforeName":"chrome","fgAfterName":"chrome",
 "stoleForeground":false,"verdict":"桌面已就绪，用户桌面新增我方窗口 0 个，前台未变（chrome）"}

② run window-fixture.exe
{"ok":true,"pid":39636,"jobWarning":"","stillRunning":true,"addedOnScreen":0,
 "addedWindows":[],"stoleForeground":false,
 "verdict":"目标在私密桌面 SCDesk_41632_… 上运行；用户桌面新增我方窗口 0 个，前台未变（chrome）"}

③ list
{"ok":true,"sessions":1,"alive":1,"desktops":[{"holderAlive":true,
 "desktopExists":true,"jobProcesses":1,...}]}

④ look 39636
{"ok":true,"windowsOnDesktop":3,"candidates":1,"captured":1,
 "images":[{"hwnd":8461690,"w":640,"h":420,"rectW":960,"rectH":630,"printFlag":2}]}

⑤ stop
{"ok":true,"jobTerminated":true,"jobProcessesKilled":1,"extraPidsKilled":0,
 "desktopGone":true,"note":"桌面已销毁，没有残留"}

⑥ list → {"ok":true,"sessions":0,"alive":0,"desktops":[]}
⑦ pid 39636 还在=False；状态文件数=0；agent 进程数=0
```

抓图质量核对（`look-8461690.png` 12446 B）：174 色、非白 100%、四角墨量全 1.0、
`judgeCanvasFill` 无异议——是真画面，不是白屏。

会话之间互不影响，实测各塞进程后只收一个：

```
A: jobProcesses=2   B: jobProcesses=1
stop A → {"jobProcessesKilled":2,"desktopGone":true}
B 完好：jobProcesses=1  desktopExists=true  holderAlive=true
```

### 四个坑，都是实测踩出来的

**一、`CreateJobObjectW` 漏 `CharSet.Unicode`。** 作业名按 ANSI 解释，每次
`CreateJobObjectW` 都建出一个「新」作业、`OpenJobObjectW` 一个也打不开。症状是整条链
静默失效：holder 建了作业、run 找不到它、`list` 里 `jobProcesses=-1`，**没有任何一步
报错**。与 `OpenDesktopW` 漏 Unicode 完全同类——名字类 API 漏 Unicode 一律表现为
「查不到」。

**二、作业必须由 holder 亲手建并一直持有。** 让 run 去建、run 关掉自己那份句柄，
kill-on-close 立刻杀掉整棵树。现象是 `stillRunning=false` 而 `jobWarning` 为空，看着
像「目标自己跑完了」，其实是句柄在自己手里收的尸。所以顺序是：holder 先建好并攥着，
run 只按名字打开现有的；打开失败就直说会话坏了，**不要顺手新建一个**——新建出来的
没人持有，本函数返回前必然关句柄，等于当场杀掉刚 assign 进去的进程。

**三、`JOB_OBJECT_ALL_ACCESS`（0x1F001F）过权。** 拿它去 `OpenJobObjectW`，
`AssignProcessToJobObject` 返回 `err=5`（拒绝访问）——句柄拿到了，但没有真正能用的
assign 权限。按用途分权才对：assign 要 `ASSIGN_PROCESS|SET_ATTRIBUTES|QUERY`，query
只要 `QUERY`，kill 要 `TERMINATE|QUERY`。

**四、状态文件必须先落盘再起 holder。** 反过来成必错：holder 一启动就看状态文件在
不在，看到的是「已经不存在的会话」，当场退出，桌面跟着消失，而父进程返回的只是
`desktopReady=false`，看不出真因。所以 `start` 先 `DeskStore.Save()`，再起 holder，
再把 `HolderPid` 补写回去。

### 判据写在哪个字段上

- `stillRunning`：这次起的程序**现在还在不在**。`false` 意味着桌面或 holder 已经
  没了，会话是坏的——重新 start，别重试。
- `jobWarning`：非空说明进程起来了但没进作业，`stop` 只能靠窗口去找它。报出来，不吞。
- `jobProcesses`：`-1` 表示**作业对象本身不存在**，与 `0`（活着但空）语义不同。混在
  一起就会把死会话看成健康会话。
- `desktopGone`：`stop` 之后**重新枚举**过桌面才得出的结论，不是「我让它消失所以它
  消失了」。

还有一个自检口径的坑：`addedOnScreen` **不能前后相减**。用户桌面上随时有别人的窗口
自己开自己关（实测过输入法弹窗、微信切换），相减会把它们算到我们头上，第一版就因此
报出 `addedOnScreen=1` 的假警报。正确做法是只数「新增的、且父链追到我们 pid」的窗口。

### 测试自己也会漏垃圾：`%TEMP%` 判据

`tests/launch.test.mjs` 的探针用例曾经每跑一次就在 `%TEMP%` 攒一个
`sc-ka-on-<pid>-<ts>-<rand>.log`，而测试一直是 10 pass / 0 fail。

根因在 `makeProbe().kill()`：它用 `wmic process where ... get CommandLine` 按命令行
匹配来找探针进程。**这台机器上 `wmic` 根本不存在**（`Get-Command wmic` 为空），
`execFileSync` 每次都抛错、被 `catch` 吞成 `[]`，一个进程都没杀掉。探针继续每 200ms
`appendFileSync`，把 `cleanup()` 刚删掉的日志重新创建出来。

三个要素凑成了静默失败：清理逻辑只在成功时有效、失败被吞掉、判据看的是「测试绿不绿」
而不是「系统里少了什么」。这和大肥鱼先前点出的 `clean()` 同帧删目录是同一类问题，
只是位置从临时目录换到了 `%TEMP%`。

改法三条：

1. `kill()` 按调用方拿到的**真实 pid** 杀，不再按命令行匹配找进程。
2. 收尾顺序固定为 `kill()` → `waitDead()` → `cleanup()`。反过来的话进程还活着，
   删完立刻被重建。
3. 加一条全局判据：`after()` 里数一遍 `%TEMP%` 的 `sc-*` 条目增量，跑完比跑前多一个
   就报错。**单条用例里的「收尾后日志不该还在」抓不住这个**——`cleanup()` 删掉那一刻
   进程可能还活着，断言早已通过，之后它又建回来了。

反向验证的做法也要注意：把 `kill()` 改成空操作之后，探针寿命必须**远超**测试耗时，
否则探针会自己退出，测试照样绿。把寿命从 6 秒拉到 30 秒，变异才真被抓住：

```
✖ AssertionError: 本套跑完在 %TEMP% 留下了 1 个 sc-* 条目
    （跑前已有 0 个，跑后 1 个）：sc-ka-on-48812-1797222363344-q39f7.log
ℹ pass 10  ℹ fail 1
```

恢复后 `10 pass / 0 fail`，`sc-*` 跑前跑后都是 0。

## 装哪个版本

**新装用 0.2.6。** 0.1.0 是早期版本，缺三重叠证据（无窗口集 diff、无时间线）、
sidecar 会落窗口标题与本机绝对路径、原生助手也不含前台事件钩子。它留在索引里只为
让已装 0.1.0 的用户能正常更新，不是给新用户装的。

| 版本 | 装在什么时候 | 主要差别 |
|---|---|---|
| 0.2.6 | 现在新装 | 新增 `silent_desktop_start` / `_run` / `_stop` / `_list`：一个活过多轮调用的私密桌面。桌面、holder、作业对象都有名字，后续调用能把程序塞进同一棵树，`stop` 一棵树一起收。修四个原生缺陷：`CreateJobObjectW` 漏 `CharSet.Unicode`（作业名按 ANSI 解释，整条链静默失效）、holder 未持作业句柄（`stillRunning` 恒为 false）、`JOB_OBJECT_ALL_ACCESS` 过权（assign 报 `err=5`）、状态文件晚于 holder 落盘（holder 起来就死）。`addedOnScreen` 改为只数父链追到我方的新增窗口，不再前后相减 |
| 0.2.5 | 0.2.6 之前 | 修 Qt 路线的前台归属误判：Qt 分支从不登记目标 pid，兜底锚点又用 `process.pid` 吸收整条宿主亲缘链，会把同一宿主里别的会话起的进程（例如另一个项目的常驻 Electron）算成我方，误报「抓图打扰了用户」。现在 `qt.ps1` 输出 `targetPid` 与 `ourPids`，Qt 分支登记进 `spawnPids`，兜底锚点只收直接子进程。三条回归断言都做过变异反向验证 |
| 0.2.4 | 0.2.5 之前 | `silent_launch` 的 `keepAlive` 默认留住目标，显式传 `false` 才到点收工；新增 `mydesktop` 子命令（进程查出自己被绑在哪张桌面）；修 `windows` 不带进程号时抛异常；原生助手 37,376 B |
| 0.2.3 | 0.2.4 之前 | `silent_launch` 的 `keepAlive` 真能留住进程；补 already-running 守卫；`silent_screenshot_targets` 能按桌面名看私密桌面；Qt 抓图改走私密桌面（不再有可见时长） |
| 0.2.2 | 0.2.3 之前 | 新增 `silent_launch`：GUI 程序跑在本次专属私密桌面上，窗口从不出现；修正脱敏范围 |
| 0.2.1 | 0.2.2 之前 | 三重叠证据、sidecar 只留文件名与机器哈希、原生助手带前台事件钩子 |
| 0.2.0 | 0.2.1 之前 | 三重叠证据，但 sidecar 落窗口标题与绝对路径 |
| 0.1.0 | 最早 | 只有前后两次点采样，判不出「中途抢过又还回去」 |

## 发布前扫描

```bash
node scripts/scan-paths.mjs --history            # 工作区 + 全部 git 历史
node scripts/scan-paths.mjs --pkg dist/x.tgz     # 某个包
```

分隔符统一用 `[\\/]+`，一个或多个正斜杠或反斜杠，所以 `H:/a`、`H:\\a`、`H:\\\\a`
三种写法都在射程内。这不是讲究——0.2.0 那轮漏检的根因就是正则写成了 `{2,4}`，
把最常见的单斜杠整个漏掉，于是「全历史零命中」是假的。

扫描器自己有 8 个用例（`tests/scan-paths.test.mjs`），其中一条专门把单斜杠
放在**第一行**：第一版修复曾用「跳过含 BOM 的行」来避开 BOM，结果每个文件开头
成了盲区，这与漏检一个文件是同一类错误。

## 三重叠证据为什么必要

前两版只有两次点采样（抓图前、抓图后各读一次前台）。点采样有两个漏：

| 漏 | 例子 | 点采样 | 本插件 |
|---|---|---|---|
| 中途抢过、抓完还回去 | 起窗瞬间抢了一下前台 | 前后一样，看着「没打扰」 | 时间线能抓到 |
| 弹窗不做前台 | 提示框、状态条、devtools 边栏 | 前台没变，看不出 | 窗口 diff 抓到 |

窗口 diff 还要**分级**：Qt 路线里目标窗口是摆在屏幕 1 工作区内的可见窗口，
它对 `IsWindowVisible` 是 `true`。只数窗口个数会把自己的窗口误报成打扰，
所以按屏幕内外分，再按归属分：

| 新增窗口 | 判定 | 算打扰？ |
|---|---|---|
| 零新增 | 干净 | 否 |
| 全在屏幕外 + 全是我方 | 我方挪出去的（历史路线） | 否 |
| 我方在屏幕内新增 | 用户可能看到了 | **是** |
| 屏幕外但不属于我方 | 用户看不到，来源未知 | 否，但如实标注 |

## 为什么三类要分开

同一页面实测四种姿态（本插件成型前的一轮 Electron 姿态对照）：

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

唯一可行是照常可见启动、让目标自己出图。实测屏内与屏外抓出来的是同一张画面
（1619 vs 1623 色），所以位置不影响结果——现在按硬规则把窗口摆在屏幕 1 工作区内，
不再挪到屏幕外（「挪 -20000 离屏」2026-12-10 已废止）。
但**目标窗口在屏幕上仍然可见**，这是这条路线目前的代价，见已知限制 3。
**Qt 路线必须由目标自带抓图参数**，插件不假装能通用截图。

## 前台自检怎么判

不能只比「抓图前后前台是不是同一个窗口」——别的程序自己会抢前台（实测跑脚本期间
两个无关应用之间来回换过三次，与截图无关），那样会误报成「我们打扰了用户」。

正确判据：**新的前台进程是不是我们自己起的进程树里的**，沿 `ParentProcessId` 向上追 12 层。

| 情况 | 判定 |
|---|---|
| 前后同一个 pid | `stole=false`，没动过 |
| 变了，但新前台不在我方进程树里 | `stole=false, changedByOthers=true`，别人的账 |
| 变了，且新前台在我方进程树里 | `stole=true` —— 如实报出，并尝试还原 |
| 还原失败 | 调用**报错**，不返回 `ok:true` |
| 读不到前台 | `attributable=false`，如实说「无法自证」，**绝不当成没抢** |

## 安装

插件装 `~/.dsh/plugins/silent-capture/`（Windows 下即 `C:\Users\<你>\.dsh\plugins\silent-capture\`），
不放安装目录（升级会整个替换掉安装目录）。

```
plugin_manager install_bundle  link:~/.dsh/plugins/silent-capture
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

### 最简

```
silent_screenshot({ route: 'web', url: 'http://127.0.0.1:5173/' })
silent_screenshot({ route: 'electron', executablePath: '<app>.exe' })
silent_screenshot({ route: 'electron', executablePath: '<electron.exe>', appArgs: ['<app>/main.cjs'] })
silent_screenshot({
  route: 'qt',
  executablePath: '<qt-app>.exe',
  grabArgs: '--grab-prefix C:\\out\\shot- --grab-no-focus',
  envPath: 'C:\\Qt\\6.8.3\\mingw_64\\bin',
  registryKey: 'HKCU:\\Software\\<app>\\appearance',
})
```

先看这台机器能跑哪几条：

```
silent_screenshot_capabilities({})
```

### 网页路线：先点一下再看（v0.2.0 新增）

Bot 做界面验收最常问的不是「这页长什么样」，而是「点一下这个按钮之后长什么样」。
`actions` 让交互在**无头渲染进程内**完成 —— 没有可见窗口，也就无从抢前台：

```
silent_screenshot({
  route: 'web',
  url: 'http://127.0.0.1:5173/',
  actions: [
    { click: '#login' },
    { type: { selector: '#q', text: '搜索词', clear: true } },
    { press: 'Enter' },
    { waitForSelector: '#results .item' },
    { scrollTo: 'bottom' },
    { waitMs: 300 },
  ],
  waitForSelector: '#results .item',   // 等动作做完后应出现的元素
  clipSelector: '#results',            // 只拍这一块
})
```

支持的动作用一种 `{ 键: 值 }` 表达，一步一步执行，每步结果都记进 `actionsRun`：

| 动作 | 写法 | 说明 |
|---|---|---|
| 点击 | `{ click: '#btn' }` | 走 CDP `Input.dispatchMouseEvent`，产生真实 mousePressed/Released，React/Vue 处理器会正常触发 |
| 输入 | `{ type: { selector, text, clear } }` | 先聚焦再 `insertText`；`clear:true` 先全选覆盖；会把 `value` 读回来 |
| 按键 | `{ press: 'Enter' }` | `keyDown` + `keyUp` |
| 等元素 | `{ waitForSelector: '#x' }` | 等它出现且可见（非零尺寸、不是 `display:none`） |
| 等待 | `{ waitMs: 500 }` | 给动画/请求留时间 |
| 滚动 | `{ scrollTo: 'bottom' }` 或 `{ scrollTo: '#x' }` | 也接受数组，依次滚 |
| 求值 | `{ evaluate: 'document.title' }` | 读页面状态回来，便于断言 |

失败会指名第几步：`action 2 (click) failed: selector #x: not found`。

### 网页路线：其他增强

| 参数 | 作用 |
|---|---|
| `clipSelector` | 只拍这个元素，尺寸等于元素尺寸（比整页图更适合看细节） |
| `waitForSelector` | 等它可见再拍；超时报错，不静默出图 |
| `scrollToBottom` | 按 0.8 视口高分步滚一遍再回顶，触发 `IntersectionObserver` 懒加载。一次性滚到底只会加载最后一屏 |
| `emulation.colorScheme` | `dark` / `light`，走 `Emulation.setEmulatedMedia` |
| `emulation.locale` | 如 `zh-CN`，改 `navigator.language` |
| `emulation.timezone` | 如 `Asia/Shanghai`，改 `Intl.DateTimeFormat().resolvedOptions().timeZone` |
| `emulation.mobile` | 触屏 + 移动 UA + `screenOrientation`；未显式给 `userAgent` 时补 iPhone UA |
| `emulation.userAgent` | 自定义 UA |
| `emulation.headers` | 每个请求附带的额外 header |
| `emulation.cookies` | 起始 cookie（`Network.setCookies`） |

仿真在**导航之前**铺好：UA / header / cookie 在首帧就得生效，否则拍到的是默认环境。

## 返回

```json
{
  "ok": true,
  "route": "web",
  "png": { "file": "...", "width": 1440, "height": 900, "bytes": 348886,
           "sha256_16": "da932a70a89153f5", "elapsedMs": 1771,
           "evidence": "...web-20261207-150829.evidence.json" },
  "foreground": {
    "before": "AppA(16208)", "after": "AppA(16208)",
    "chain": "16208 < 11256 < 10956 < 1460",
    "attributable": true, "stole": false, "changedByOthers": false,
    "restored": false, "restoredBy": "not-needed",
    "conclusion": "前台没动过，没打扰使用者"
  },
  "windows": {
    "comparable": true, "before": 30, "after": 29,
    "addedOnScreen": 0, "addedOffscreen": 0,
    "verdict": "窗口集零新增（30 → 29 个可见顶层窗口）"
  },
  "timeline": {
    "samples": 7, "spanMs": 1652, "oursMs": 0,
    "verdict": "时间线 7 次采样（跨度 1652ms）内，我方进程从未占据前台"
  },
  "actions": [],
  "detail": "页面标题 ...\n视口 1440x900\n浏览器 chrome.exe"
}
```

`windows.before` 与 `after` 个数可能不同（30 → 29）而 `addedOnScreen` 仍为 0 ——
别的窗口自己关了，不是我们干的。差异按 hwnd 集合算，不按个数算。

## 已知限制

1. **Qt 路线必须给目标自带的抓图参数。** Qt 没有通用的外部抓图办法：
   hidden 与 offscreen 不出图，`PrintWindow` 在 D3D 渲染上拿不到内容。
   不给 `grabArgs` 时工具直接报错并说明原因，不会假装拍到了。
2. **hidden 下 CDP 截图会超时。** 这是 Electron 路线必须走原生 `capturePage` 的原因，
   不是可选优化。想改回 CDP 会直接失败。
3. **Qt 路线需要目标自带抓图参数，且它跑在私密桌面上。** Qt 没有通用的外部抓图办法：
   hidden 与 `QT_QPA_PLATFORM=offscreen` 都不出图（`item's window is not visible`），
   `PrintWindow` 在 D3D 渲染上拿不到内容。所以插件负责的是把目标放到一张用户看不到的
   桌面上、把参数拼对、把图找回。
   默认 `hideMode: 'private-desktop'`（2026-12-11 起）：目标在私密桌面上**真实可见**
   地跑（`grabToImage` 要的就是这个），而 DWM 只合成 input desktop，用户屏幕上
   没有它的像素。实测：出图 61,978 B、`exitCode=0`、`exposureMs=0`、
   `addedOnScreen=0`、`stoleForeground=false`。
   旧路 `hideMode: 'layered'` 仍在（在用户桌面上起窗再涂透明），实测窗口真实可见
   **845 ms**，只在需要对比或私密桌面不可用时使用。
4. **私密桌面上的窗口要指名桌面才看得见。** `silent_screenshot_targets` 默认只列
   用户桌面（那是「屏幕上多了什么」这条判据的基础，不能改）。`silent_launch` 起的
   目标在自己那张私密桌面上，普通枚举看不到它 —— 把返回里的 `desktop` 传给
   `silent_screenshot_targets` 的 `desktop` 参数才找得到。桌面随创建它的进程一起
   消失，进程没了再查会如实报 `available=false`，不会说成「没有窗口」。
5. **前台自检依赖 `bin/silent-capture-agent.exe`**（随插件分发，Windows）。
   缺了它 `attributable=false`，工具会如实说「无法自证」，不会说「没打扰」。
6. **`ELECTRON_RUN_AS_NODE=1` 会让 Electron 路线静默失效。** 有这个变量时
   `electron.exe` 退化成普通 node，`require('electron')` 永远拿不到。插件起进程前
   会显式删掉它。
7. **`NODE_OPTIONS=--require` 里路径必须用正斜杠。** 反斜杠会被当转义符吃掉，
   报 `Cannot find module 'H:AppsDeepseek...'`。插件内部已转。
8. **只支持 Windows。** 前台自检、私密桌面（`CreateDesktopW`）、窗口定位都是 Win32 API。
   非 Windows 上 `silent_screenshot_capabilities` 会如实报不可用。
9. **网页路线需要系统装有 Chromium 内核浏览器**（Chrome 或 Edge）。
   不捆绑浏览器——装插件不该顺带装几百 MB。可用 `DSH_SILENT_CAPTURE_BROWSER` 指定。
10. **`index.js` 不得 import `@deepseek-ai/*`。** profile 插件的 peer 依赖解析不到，
   见上面「两个装不上的坑」。加依赖前先想清楚，改成纯对象注册。
11. **Qt 路线跑完窗口位置还原可能返回 `false`**，因为 Qt 的辅助窗口
    （`Qt683ScreenChangeObserverWindow`）在目标退出前先自己关了。
    这不是失败：目标已经 `exit 0`，主窗口随进程消失，位置还原自然无从谈起。
    返回里会带 `备注 some windows had already closed before position restore`。
12. **`waitForSelector` 在 `actions` 之后解析，不是之前。** 它描述的是「动作做完后
    应该出现什么」。放在动作之前会去等一个还没被点击创建的元素，必然超时
    （30s 后在这一点上踩过）。
13. **移动端仿真下 `innerWidth` 可能是 980 而不是你给的宽度。** 页面没有
    `<meta name="viewport">` 时，Chrome 按移动端规则回落到 980px 布局宽再整体缩放 ——
    真机同样如此，不是缺陷。想要精确 390 就得页面自己声明 viewport。
14. **`emulation.headers` 在宿主的 schema 校验器里只能写 `additionalProperties: true`。**
    写 `{type:'string'}` 会被宿主拒绝：
    `unsupported JSON schema: ...must be a boolean`。
15. **`actions` 里的选择器找不到就报错，不静默跳过。** 静默跳过会让 Bot 以为
    「点过了」，实际什么都没发生 —— 那种假成功比失败更难查。
16. **Qt 目标不出图时插件会报错，不会给你一张旧图。** `outDir` 里如果有以前抓的
    png，插件按「启动前基线 + 本次时间窗」两重过滤，只认本轮新产出的。
    这条是修出来的：以前目标没出图，插件会把目录里最新的旧 png 当结果返回，
    等于编造了一次成功抓图。
17. **`--grab-prefix` 一类的目录参数，插件会自动补结尾分隔符。** 目标的 prefix
    通常是字符串拼接用的，不带分隔符就会把文件名拼到**父目录**去：传
    `...\.shots` 得到 `...\.shotsmain.png`，插件在 `.shots` 里找不到图，
    就误报「目标没出图」。实测只补一个反斜杠就正常出图。
    已经以分隔符结尾的不动；像文件前缀（`shot-`、`shot.png`）的也不动。
18. **`package.json` 绝对不许带 BOM。** 宿主 JSON 解析器会报
    `Unexpected token '\ufeff'`，插件变成 `availability:"missing"`、`rows:[]`，
    工具从会话里静默消失（重启后必现，且错误信息完全指不到 BOM）。
    `qt.ps1` 反过来必须带 BOM，否则 PowerShell 5.1 按 ANSI 读中文注释。
    这两条都有测试守着。
19. **目标刚退出那一刻可能读不到前台**（`pid=0`）。此时 `attributable=false`、
    结论写「无法自证：no foreground window at sample time」，**不会被说成**
    「别人切走的」。三态而非两态：没抢 / 抢了 / 没读到，后者原样说出来。
20. **证据 sidecar 不记机器名，只记机器名的短哈希。** 字段是 `machine`
    （`COMPUTERNAME` 的 sha256 前 12 位），不是 `host`。这样还能判断「两次抓图是
    不是同一台机器」，但整份贴出去也读不出机器叫什么。
21. **`tests/load.test.mjs` 不写死任何机器路径。** 宿主校验器靠四级查找现找：
    `DSH_TOOLS_ENTRY` 环境变量 → 按包名 import → 沿 `DSH_INSTALL_DIR` 祖先翻 →
    从 node 往上翻 `node_modules`。都找不到就用内置等价检查兜底并打印怎么指路。
    测试自身还有一条守卫，出现 `file:///X:/…` 或引号包起来的盘符绝对路径就报错。

## Qt 路线夹具

活项目会被它自己的改动弄坏，坏了就分不清「插件坏」还是「目标坏」。
`scripts/fixture-qt/` 是一个不依赖任何活应用的最小 Qt 抓图程序：

```
scripts/fixture-qt/main.cpp        显示中文、渐变、色块、时间戳，用 grabToImage 出图
scripts/fixture-qt/fixture.pro     qmake 工程
scripts/fixture-qt/bin/qt-grab-fixture.exe   已编译好（27136 B）
```

它接受 `--grab-prefix <目录> --grab-no-focus`，与常见的 Qt 抓图参数一致。重建：

```
qmake.exe scripts/fixture-qt/fixture.pro && mingw32-make.exe
```

调它验 Qt 路线：

```json
{"route":"qt",
 "executablePath":"<插件目录>/scripts/fixture-qt/bin/qt-grab-fixture.exe",
 "grabArgs":"--grab-prefix <插件目录>/.shots --grab-no-focus",
 "outDir":"<插件目录>/.shots",
 "envPath":"C:/Qt/6.8.3/mingw_64/bin;C:/Qt/Tools/mingw1310_64/bin"}
```

**夹具必须照常可见启动。** 用 `Start-Process -WindowStyle Hidden` 起它，Qt 会认为
窗口不可见，`grabToImage` 直接不出图并挂住 —— 与 hidden/offscreen 那条结论一致。

## 自测

```
node test.mjs                       # 发版判据用：六套，输出 PASS n / FAIL 0
node test.mjs --quick               # 只跑 load（不启浏览器）
node test.mjs --with-negative       # 额外跑反向验证（B 段会短暂抢前台后还原）
node test.mjs --only load,web       # 指定子项
```

`tests/qt-route.test.mjs` 里那条「目标不出图时旧 png 不被当成本轮结果」的端到端
用例会起一个进程，默认跳过；要跑就设 `SC_QT_E2E=1`。


默认六套：两套脚本式端到端（`load` / `web`）+ 四套共 49 个 `node:test` 用例，
**全部不打扰前台**：

| 套 | 覆盖 | 打扰前台 |
|---|---|---|
| `load` | 模块可加载、工具可注册、schema 过宿主校验、测试自身不写死本机路径 | 否 |
| `web` (e2e) | 网页路线端到端，含证据层采样与 sidecar 落盘 | 否 |
| `foreground` | 前台样本规整与判定：pid=0 不得说成「别人切的」，三态判定，7 个用例 | 否 |
| `evidence` | 窗口 diff 五级判定、时间线归因（含钩子事件）、空采样不假装干净、sidecar 不落窗口标题/机器名/本机路径，18 个用例 | 否 |
| `interactive` | 点击/输入/元素截图/仿真/懒加载，10 个用例 | 否 |
| `qtroute` | qt.ps1 双 BOM 规矩、目录参数规范化、旧图不顶替、进程树收尾，14 个用例 | 否 |

`test.mjs` 是发版流水线第 1 步的入口（`scripts/release.mjs` 只认插件根目录下的
`/^test.*\.mjs$/`，并要求输出里有 `PASS <n>` 与 `FAIL <n>`）。它**不进发布包**：
依赖 `tests/` 与 `scripts/fixture-server.mjs`、`scripts/interactive-fixture.mjs`，
这些不随包分发。

单项也能跑：

```
node tests/load.test.mjs            # 模块可加载、工具可注册、schema 无 $ref
node tests/e2e.test.mjs web         # 网页路线端到端
node tests/e2e.test.mjs electron <electron.exe> <app entry>
node tests/e2e.test.mjs qt <qt-app.exe> "<grab args>" <cwd>
node tests/evidence.test.mjs        # 窗口 diff + 时间线 + sidecar
node tests/web-interactive.test.mjs # 点击/输入/元素截图/仿真/懒加载
node tests/verify-negative.test.mjs # 反向验证：故意抢前台，自检必须报出来

# 工具层（走真实 index.js 的 apply()，不经 lib 层）
node --test tests/tool.silent_launch.test.mjs
node --test tests/tool.silent_desktop_look.test.mjs
node --test tests/tool.silent_desktop_session.test.mjs
```

工具层这三份不进 `test.mjs` 的六套，要单独跑——它们会起真进程。`_session`
那份的判据是「收干净」而不是「调用成功」：`start` / `run` 都能返回 `ok:true` 而
桌面和进程其实漏在系统里，所以断言落在 `desktopGone`、`jobProcesses` 归零，以及
`%TEMP%\sc-desktops` 没有残留状态文件上。

### 反向验证分两段

```
node scripts/verify-negative.mjs           # A 段（默认）：窗口全程不动前台，零打扰
node scripts/verify-negative.mjs --steal   # A + B 段（B 会短暂抢前台）
```

- **A 段**：起一个自家窗口程序，比对窗口集。
  必须报出「新增 1 个窗口，属于我方」——直接反驳「diff 永远说没变」。
  实测 `stoleForeground=false`，用户全程不会被抢前台。
- **B 段**：把前台切到自家窗口，`judgeForeground` 必须报 `stole=true` 然后还原。

两段都是在反驳同一种假检测：一个永远输出 `stole=false` 的自检。
**B 段按设计会短暂抢前台**，所以默认不跑 —— 任何实测都不得打扰用户前台。

## 结构

```
index.js                       工具注册（silent_screenshot / silent_launch / capabilities / targets）
test.mjs                       发版自测入口（不进发布包）
lib/png.js                     PNG 头读数（零依赖，不解码像素）
lib/foreground.js              前台观测 / 归属链 / 判定 / 还原
lib/evidence.js                窗口集 diff / 全程时间线 / 证据 sidecar（v0.2.0）
lib/web.js                     无头 Chromium + 最小 CDP 客户端 + 交互动作层
lib/electron.js                hidden 窗口 + capturePage 调度
lib/qt.js                      Qt 路线调度（含 grabArgs 目录解析）
lib/launch.js                  silent_launch：私密桌面启动 + keepAlive 持有者
lib/desktop.js                 silent_desktop_look / _start / _run / _stop / _list
lib/targets.js                 可抓目标清点（silent_screenshot_targets）
lib/png-sample.js              样本图生成（不进包）
scripts/electron-hook.cjs      注入 Electron 主进程的抓图 hook
scripts/qt.ps1                 Qt 抓图 + 三样还原（位置/注册表/前台）
scripts/fixture-server.mjs     渲染自证页（渐变/Canvas/SVG，不进包）
scripts/interactive-fixture.mjs 交互验证页（按钮/输入/懒加载，不进包）
scripts/verify-negative.mjs    反向验证，A/B 两段（不进包）
tests/tool.silent_desktop_session.test.mjs  工具层：会话桌面全链收干净（不进包）
native/SilentCapture.Agent.cs  原生助手入口与各子命令
native/SilentCapture.Launch.cs 私密桌面启动 / job / keepAlive 持有者
native/SilentCapture.Desktop.cs 具名桌面会话（start / run / stop / list）与 look 抓图
native/WindowFixture.cs        反向验证用的最小可见窗口
native/DesktopProbe.cs         私密桌面渲染探针（不进包）
bin/silent-capture-agent.exe   编译产物（进包）
bin/window-fixture.exe         反向验证靶子（不进包）
```

发布包只含运行时真正用到的文件，清单见 `package.json` 的 `files`。

## 许可

MIT
