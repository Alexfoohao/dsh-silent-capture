// silent_launch 的守门测试。
//
// 这一套守的是插件第一版漏掉的那一半：抓图那一刻不抢前台，但 Agent 把目标软件
// 反复起起来时窗口照样弹。所以测的不是「能不能出图」，而是「启动这个动作有没有
// 让用户看见东西」。
//
// 真的会起进程，所以每个用例都很短、都带 waitMs 上限，并在 finally 里确认没有残留。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const AGENT = path.join(ROOT, 'bin', 'silent-capture-agent.exe')
const FIXTURE = path.join(ROOT, 'bin', 'window-fixture.exe')

const { launchHidden, launchReady } = await import('file:///' + path.join(ROOT, 'lib', 'launch.js').replace(/\\/g, '/'))

const haveAgent = launchReady().ok && existsSync(AGENT) && existsSync(FIXTURE)

// 一个窗口程序不留在屏幕上的最强判据：可见窗口集合里没有它。
// 只看 before/after 的数量不够 —— 别的程序自己也会开关窗口。
function visibleWindows() {
  try {
    const out = execFileSync(AGENT, ['top', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
    return JSON.parse(out.trim().split('\n').filter(Boolean).pop())
  } catch { return null }
}

test('私密桌面启动：窗口不出现在用户屏幕上', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const before = visibleWindows()
  assert.ok(before, '需要 agent top 才能判可见窗口')

  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['私密桌面用例'],
    waitMs: 1200,
  })

  assert.equal(r.privateDesktop, true, '默认必须是私密桌面')
  assert.equal(r.addedOnScreen, 0, '私密桌面上不许有窗口出现在用户屏幕上')
  assert.equal(r.stoleForeground, false, '私密桌面上不可能抢到前台')
  assert.ok(r.desktop && r.desktop !== 'Default', '桌面名要如实报出来，便于事后核对')
  assert.equal(r.jobObject, true, '整棵进程树必须进 kill-on-close job，否则会留孤儿')

  // 用独立快照复核，不信工具自己的计数
  const after = visibleWindows()
  if (after) {
    const beforeIds = new Set((before.windows || []).map((w) => w.hwnd))
    const leaked = (after.windows || []).filter((w) => !beforeIds.has(w.hwnd) && w.pid === r.pid)
    assert.equal(leaked.length, 0, '快照里也不许出现我方 pid 的新窗口')
  }
})

test('反向验证：故意可见启动必须被抓到', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // 这条用例存在的意义：证明上面那条「0 个窗口」不是永远返回 0。
  // 故意把窗口放到用户桌面上，检测必须报出 1 个。
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['反向验证用例'],
    waitMs: 1500,
    visible: true,
  })

  assert.equal(r.privateDesktop, false, 'visible 模式走的必须是用户桌面')
  assert.equal(r.addedOnScreen, 1, '故意可见启动必须抓到 1 个窗口，否则检测本身不可信')
  assert.equal(r.addedWindows.length, 1)
  assert.equal(r.addedWindows[0].pid, r.pid, '抓到的必须是我们的进程，不是碰巧路过的别的程序')
  assert.match(r.verdict, /检测有效/)
})

test('归因只算我方进程树：别的新窗口不算在我头上', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // 实测踩过：跑用例时搜狗输入法自己弹了个窗口，朴素的 before/after 差分把它
  // 算成了我方泄漏。归因必须沿 ParentProcessId 追溯，而不是「新出现的都算我的」。
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['归因用例'],
    waitMs: 1000,
  })
  for (const w of r.addedWindows) {
    assert.equal(w.pid, r.pid, `抓到的窗口 pid ${w.pid} 不属于本次启动的 ${r.pid}`)
  }
})

test('launch 命令必须存在且能被认出来', { skip: !haveAgent && 'no native launcher here' }, () => {
  // 这条是回归钉：第一版文档里写着 "launch ... move its window off-screen at
  // first frame"，switch 里却从来没有这个 case —— 能力写在注释里、从没实现过。
  // 所以这里不只要求 agent 跑得起来，还要求 usage 里点名 launch。
  let usage = ''
  try {
    execFileSync(AGENT, [], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    usage = String(e.stderr || '') + String(e.stdout || '')
  }
  assert.match(usage, /usage:/, '没拿到 usage 说明 agent 本身跑不起来')
  assert.match(usage, /\blaunch\b/, 'usage 里没有 launch：文档写了能力、命令没实现，正是要防的那种假功能')

  const launchUsage = (() => {
    try {
      return execFileSync(AGENT, ['launch'], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return String(e.stderr || '') + String(e.stdout || '')
    }
  })()
  assert.match(launchUsage, /launch <exe>/, 'launch 自己的用法要打出来，说明这个 case 真的进去了')
})

// ---- keepAlive ------------------------------------------------------------
//
// 2026-12-11 实测的那个真缺陷：调用返回即杀。
// 根因 CloseAll() -> CloseHandle(job)，job 带 JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE，
// 关句柄就地终止整棵树。旧实测：探针每次落盘的条数恰好等于 waitMs，
// 返回后再等也不增长 —— 于是「起 dev server 再抓图」这条路根本走不通。
//
// 第二个缺陷是管道：目标继承 stdout 写端，Node 等不到 EOF，
// 实测一个 500ms 的调用被拖到 6162ms，等它回来目标已经自己结束了。
//
// 下面两条用例互为对照，缺一条就不成立：
//   keepAlive 开着 -> 返回后落盘继续增长，进程还在
//   keepAlive 关掉 -> 返回后落盘停止，进程已退出
// 只留前者，一个「永远说还活着」的实现也能过；只留后者，一个「永远杀」的实现也能过。

// 造一个自己会落盘的探针：每 200ms 追加一行，30 秒后写 END 收尾。
//
// 寿命为什么是 30 秒而不是 6 秒：6 秒刚好在「测试跑完 + waitDead 轮询」的
// 总耗时之后，探针会自然退出。那样把 kill() 改成空操作，测试照样绿 ——
// 因为进程自己走了，日志不会再被重建，收尾断言看不出区别。寿命拉长到远超
// 测试耗时之后，「没杀掉」才会真露出来：MUTANT 下 waitDead 超时、cleanup
// 删掉的日志被活着的探针重新 append 出来，收尾断言变红。
function makeProbe(tag) {

  const stamp = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7)
  const log = path.join(tmpdir(), 'sc-' + tag + '-' + stamp + '.log')
  const child = path.join(tmpdir(), 'sc-' + tag + '-' + stamp + '.mjs')
  const logLit = JSON.stringify(log)
  fs.writeFileSync(child, [
    "import fs from 'node:fs'",
    'let n = 0',
    'const t = setInterval(() => { n++; fs.appendFileSync(' + logLit + ", 'tick ' + n + '\\n') }, 200)",
    'setTimeout(() => { clearInterval(t); fs.appendFileSync(' + logLit + ", 'END ' + n + '\\n') }, 30000)",
  ].join('\n'), 'utf8')
  // 记住本次起过的 pid，收尾只认这些 pid。
  const pids = []
  return {
    child,
    log,
    remember: (pid) => { if (pid) pids.push(pid) },
    lines: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    // keepAlive 用例会把目标留在后台跑，测试收尾要把它收掉，别留孤儿。
    //
    // 原实现靠 wmic 按命令行匹配来杀，但这台机器上 wmic 根本不存在
    // （Get-Command wmic 为空），execFileSync 每次都抛错、被 catch 吞成 []，
    // 一个进程都没杀掉。探针继续每 200ms appendFileSync，把 cleanup() 刚删掉的
    // 日志重新创建出来 —— 这就是 %TEMP% 里 sc-ka-on-*.log 越攒越多的原因。
    // 现在直接按调用方拿到的 pid 杀，杀完等进程真正消失。
    kill: () => {
      for (const pid of pids) {
        try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }) } catch {}
      }
      return pids
    },
    // 等进程表里查不到这些 pid 了，才算文件锁放开、日志不会再有新内容。
    waitDead: (timeoutMs = 6000) => {
      const deadline = Date.now() + timeoutMs
      let spins = 0
      while (Date.now() < deadline) {
        if (pids.every((p) => !alive(p))) return true
        // tasklist 本身就是同步子进程调用，天然带等待；这里再加一段忙等凑间隔。
        const until = Date.now() + 150
        while (Date.now() < until) spins++
      }
      return false
    },
    cleanup: () => { try { fs.unlinkSync(child) } catch {} try { fs.unlinkSync(log) } catch {} },
  }
}

// 进程还在不在：tasklist 按 pid 查，不依赖 process.kill(pid,0) 在某些 Windows
// 环境下的权限/语义差异。
function alive(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 })
    return out.includes('"' + pid + '"')
  } catch { return false }
}

test('keepAlive 默认开：调用返回后目标还在跑，落盘继续增长', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const probe = makeProbe('ka-on')
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))
  let r
  try {
    const t0 = Date.now()
    r = await launchHidden({
      executablePath: process.execPath,
      args: [probe.child],
      waitMs: 800,
      keepAlive: true,
    })
    const callMs = Date.now() - t0

    assert.equal(r.keepAlive, true, '返回体要说明这次是 keepAlive')
    assert.equal(r.privateDesktop, true, 'keepAlive 也必须落在私密桌面')
    assert.equal(r.addedOnScreen, 0, 'keepAlive 也不许有窗口进用户屏幕')
    assert.equal(r.stoleForeground, false, 'keepAlive 也不许抢前台')
    // 语义说明：keepAlive 时 waitMs 到点只是「看够了」，不是超时，所以 timedOut 必须为 false。
    // 反过来 keepAlive:false 时 waitMs 到点就是「到点收工」，原生侧会把它记成 timedOut
    // 并顺手 KillTree —— 那是这条路的设计，不是出错。两条用例各按自己的语义断言。
    assert.equal(r.timedOut, false, 'keepAlive 下 waitMs 到点不是超时')

    // 管道不许拖住调用：目标要活 2.5s，调用必须早早返回
    assert.ok(callMs < 2000, '调用被管道拖住了 ' + callMs + 'ms（目标要活 2.5s，说明在等 EOF）')

    assert.equal(r.stillRunning, true, 'keepAlive 时目标在调用那一刻应当还活着')
    assert.equal(alive(r.pid), true, '返回时 pid ' + r.pid + ' 应当还在进程表里')
    probe.remember(r.pid)

    const atReturn = probe.lines().length
    await sleep(2500)
    const later = probe.lines().length
    assert.ok(later > atReturn,
      '返回后等 2.5 秒落盘没有增长（' + atReturn + ' -> ' + later + '），目标其实已被终止')
    // 这一条才是「活着」的独立证据：增长可能来自缓冲区延迟刷盘，
    // 进程表里查得到才是真的还在跑。探针寿命 6s，此刻它本该还在。
    assert.equal(alive(r.pid), true, '返回 2.5 秒后 pid ' + r.pid + ' 应当仍在进程表里')
  } finally {
    // 顺序不能反：先杀、等它真的死透、再删日志。
    // 反过来的话探针还活着，下一次 appendFileSync 就把刚删的日志重建出来。
    probe.remember(r?.pid)
    probe.kill()
    probe.waitDead()
    probe.cleanup()
    assert.equal(existsSync(probe.log), false,
      '收尾后日志不该还在：' + probe.log + '（探针进程没杀干净就会这样）')
  }
})

test('keepAlive 关掉：调用返回即停，落盘不再增长（反向对照）', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const probe = makeProbe('ka-off')
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))
  let r
  try {
    r = await launchHidden({
      executablePath: process.execPath,
      args: [probe.child],
      waitMs: 800,
      keepAlive: false,
    })

    assert.equal(r.keepAlive, false)
    assert.equal(r.stillRunning, false, 'keepAlive 关掉时请求里不该还挂着进程')

    const atReturn = probe.lines().length
    await sleep(1500)
    const later = probe.lines().length
    assert.equal(later, atReturn,
      'keepAlive 关掉后目标却还在落盘（' + atReturn + ' -> ' + later + '），说明它没被停掉')
    assert.equal(alive(r.pid), false, 'keepAlive 关掉后 pid ' + r.pid + ' 不该还在进程表里')
  } finally {
    // 这条的目标本来就会自己退出，但同样按「杀 -> 等死 -> 删」走一遍，
    // 不靠「它应该已经走了」这个假设。
    probe.remember(r?.pid)
    probe.kill()
    probe.waitDead()
    probe.cleanup()
    assert.equal(existsSync(probe.log), false, '收尾后日志不该还在：' + probe.log)
  }
})

test('already-running �������ϳ�ͬ����������', async () => {
  const { runningByName } = await import('file:///' + path.join(ROOT, 'lib', 'launch.js').replace(/\\/g, '/'))

  // �����������ڵĳ������ؿ����飬������������סһ��
  assert.deepEqual(runningByName('C:/definitely/not/here-xyzzy.exe'), [],
    '�����ڵĳ��򲻸ñ��гɡ��������С����������������������������ܵ�')

  // �������������Լ�һ��������
  const self = runningByName(process.execPath)
  assert.ok(self.length > 0, '�ϲ����������е� node����������ûװ')
  assert.ok(self.some((p) => p.pid === process.pid), '����Ҫ�ϳ���ǰ�����Լ��� pid')
})

// ---- ˽������Ĵ��ڿɼ��ԣ�P0-2 ������--------------------------------------
//
// silent_launch ��Ŀ�����˽�����棬��ö�ٴ���һֱ�� EnumWindows����ֻ�ߵ���
// �߳��Լ��������� ���� ���ǡ��� �� �� �� ץ�������м䣺Ŀ���������ܣ�targets
// ȴһ�����ڶ�������������ص��ǲ��� EnumDesktopWindows ֮���ǰ�ߡ�
//
// ʵ�⣨2026-12-11����
//   ��������ö�� �� ok=true count=3�������ҷ����� 960x630 title="����ץ��·"
//   �û�����     �� count=40�������ҷ� pid �� 0 ��
//   �����˳���   �� available=false�������洴������ʧ��

test('����������ö�ٵ�˽�������ϵĴ��ڣ����û�������û����', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const ev = await import('file:///' + path.join(ROOT, 'lib', 'evidence.js').replace(/\\/g, '/'))
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['����ɼ�������'],
    waitMs: 1800,
    keepAlive: true,
  })
  try {
    await sleep(250)

    const priv = ev.snapshotWindows(r.desktop)
    assert.equal(priv.available, true, `˽������ ${r.desktop} Ӧ�ô�ÿ�������������ܵ���û��`)
    const mine = (priv.windows || []).filter((w) => w.pid === r.pid)
    assert.ok(mine.length > 0, '˽���������Ҳ����ҷ����ڣ��� �� �� �������ֶ���')

    // �û��������û���� ���� ������Ҫͬʱ�������㡸���ü��Լ����������û���
    const def = ev.snapshotWindows()
    const leaked = (def.windows || []).filter((w) => w.pid === r.pid)
    assert.equal(leaked.length, 0, '�ҷ����ڳ������û������ϣ�����й©')
  } finally {
    try { process.kill(r.pid) } catch {}
    await sleep(400)
  }

  // �����洴����һ����ʧ������û�˻���ÿ���˵���в�������
  const gone = ev.snapshotWindows(r.desktop)
  assert.equal(gone.available, false, '�����˳���˽������Ӧ����ʧ')
})

test('�����ڵ�����������ʵ���򲻿�����˵�ɡ�û�д��ڡ�', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const ev = await import('file:///' + path.join(ROOT, 'lib', 'evidence.js').replace(/\\/g, '/'))
  const bad = ev.snapshotWindows('NoSuchDesktopDefinitely_xyzzy')
  assert.equal(bad.available, false, '�򲻿������治�ܱ��� available=true')
  assert.ok(bad.error && bad.error.length > 0, '�������ԭ�򣬷�����÷��ֲ��塸�ա��͡������ˡ�')
})

// ---- Qt 路线的停放位置 --------------------------------------------------
//
// Qt 抓图曾经在用户桌面上起真窗口再涂透明，实测真实可见 845ms。2026-12-11 起
// 默认改成起在私密桌面上（DWM 不合成那张桌面，用户屏幕上一个像素都没有），
// 实测 exposureMs=0。这条用例守的是「别被悄悄改回 layered」。
test('Qt 路线默认走私密桌面，不再在用户屏幕上建窗', { skip: !haveAgent && 'no native launcher here' }, () => {
  const src = readFileSync(path.join(ROOT, 'lib', 'qt.js'), 'utf8')
  assert.match(src, /hideMode = 'private-desktop'/, 'Qt 路线默认必须是 private-desktop')
  assert.match(src, /function captureQtPrivate/, '私密桌面实现不见了')
})

// ---- 全局残留判据 --------------------------------------------------------
//
// 单条用例里的「收尾后日志不该还在」抓不住这类缺陷：cleanup() 删掉日志的
// 那一刻进程可能还活着，下一次 appendFileSync 又把它建回来，断言早已通过。
// 真正的判据是全部用例跑完之后，%TEMP% 里的 sc-* 有没有变多。
//
// 这条不是形式主义：makeProbe 原来靠 wmic 按命令行找进程来杀，而这台机器
// 上 wmic 根本不存在，kill() 每次都静默失败，于是每跑一次 launch.test.mjs
// 就在 %TEMP% 攒下 sc-ka-on-*.log。测试一直是 10 pass / 0 fail。
const TEMP_BEFORE = new Set(
  fs.readdirSync(tmpdir()).filter((n) => n.startsWith('sc-')),
)

after(async () => {
  // 给最后一条用例的探针一点时间落完盘，再数。
  await new Promise((s) => setTimeout(s, 800))
  const now = fs.readdirSync(tmpdir()).filter((n) => n.startsWith('sc-'))
  const fresh = now.filter((n) => !TEMP_BEFORE.has(n))
  assert.deepEqual(fresh, [],
    '本套跑完在 %TEMP% 留下了 ' + fresh.length + ' 个 sc-* 条目（跑前已有 ' +
    TEMP_BEFORE.size + ' 个，跑后 ' + now.length + ' 个）：' + fresh.join(', '))
})
