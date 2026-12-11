// silent_launch 的守门测试。
//
// 这一套守的是插件第一版漏掉的那一半：抓图那一刻不抢前台，但 Agent 把目标软件
// 反复起起来时窗口照样弹。所以测的不是「能不能出图」，而是「启动这个动作有没有
// 让用户看见东西」。
//
// 真的会起进程，所以每个用例都很短、都带 waitMs 上限，并在 finally 里确认没有残留。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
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
// �ص��� 2026-12-11 �����ʵ��������Ǹ���ȱ�ݣ����÷��ؼ�ɱ��
// ԭʵ�������� CloseAll��job �� JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE��
// �ؾ���͵���ֹ��������ʵ�⣺ÿ 200ms ���̵�̽���� waitMs=0/1500/3000
// ������ǡ��ͣ�� waitMs ���� ������ dev server ��ץͼ�����������ܳ�����
//
// �ڶ��������� keepAlive ʱײ�����ģ�Ŀ��̳��� stdout �ܵ���Node �Ȳ��� EOF��
// ʵ������ 500ms �ĵ����ϵ� 6162ms �ŷ��أ���ʱ 6 ���Ŀ���Ѿ��Լ����ˣ�
// ���ǡ�����ɹ��Ľ��̡������� stillRunning:false��������������ͬʱ��ʱ����

test('keepAlive�����÷��غ�Ŀ���������У��ҵ��ò����ܵ���ס', { skip: !haveAgent && 'no native launcher here' }, async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const log = path.join(os.tmpdir(), `sc-keepalive-${process.pid}-${Date.now()}.log`)
  const child = path.join(os.tmpdir(), `sc-keepalive-${process.pid}-${Date.now()}.mjs`)
  const logLit = JSON.stringify(log)

  // �ӽ���ÿ 150ms ��һ��������2.5 ����Լ��˳���
  fs.writeFileSync(child, [
    "import fs from 'node:fs'",
    'let n = 0',
    `const t = setInterval(() => { n++; fs.appendFileSync(${logLit}, 'tick ' + n + '\\n') }, 150)`,
    `setTimeout(() => { clearInterval(t); fs.appendFileSync(${logLit}, 'END ' + n + '\\n') }, 2500)`,
  ].join('\n'), 'utf8')

  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
  const sleep = (ms) => new Promise((s) => setTimeout(s, ms))

  try {
    // ֻҪ 300ms��Ŀ���� 2.5s�����ñ���ܿ������Ŀ����뻹��д��
    const t0 = Date.now()
    const r = await launchHidden({
      executablePath: process.execPath,
      args: [child],
      waitMs: 300,
      keepAlive: true,
    })
    const callMs = Date.now() - t0

    assert.equal(r.keepAlive, true, '������Ҫ˵������� keepAlive')
    assert.equal(r.privateDesktop, true, 'keepAlive Ҳ������˽������')
    assert.equal(r.addedOnScreen, 0, 'keepAlive Ҳ�����д��ڽ��û���Ļ')
    assert.equal(r.stoleForeground, false, 'keepAlive Ҳ������ǰ̨')

    // ʱ�����ţ�Ŀ��� 2.5s�����ܵ�û�Ͽ����������� 2.5s��
    assert.ok(callMs < 1800, `���ñ���ס�� ${callMs}ms ���� Ŀ����ռ�� stdout �ܵ������÷�����Ϊ���Ѿ�����`)

    assert.equal(r.stillRunning, true, 'keepAlive ���Ŀ���ڵ��÷���ʱӦ��������')
    assert.equal(r.timedOut, false, 'keepAlive �� waitMs ���㲻�ǳ�ʱ')

    const atReturn = lines().length
    await sleep(900)
    const later = lines().length
    assert.ok(later > atReturn, `���غ��ֹ��� 900ms������û�����ӣ�${atReturn} -> ${later}����������ʵ�ѱ���ֹ`)
  } finally {
    try { fs.unlinkSync(child) } catch {}
    try { fs.unlinkSync(log) } catch {}
  }
})

test('keepAlive �ر�ʱ��Ŀ������ý����������¶�', { skip: !haveAgent && 'no native launcher here' }, async () => {
  // Ĭ����Ϊ���ܱ� keepAlive �ĸĶ���ƫ������ keepAlive ���ǡ����꼴ͣ����
  const r = await launchHidden({
    executablePath: FIXTURE,
    args: ['Ĭ�ϼ�ͣ����'],
    waitMs: 600,
  })
  assert.equal(r.keepAlive, false)
  assert.equal(r.stillRunning, false, 'û�� keepAlive ʱ��������Ŀ�껹����')
  assert.equal(r.addedOnScreen, 0)
})

// ---- already-running ���� ------------------------------------------------
//
// ˽������ص�ס��������Ǹ������ز�ס���Ѿ����ܵ��Ǹ���������Ӧ���յ��ڶ���
// ������ȥ restore + show + focus �û������Ƿݣ�����ֱ�Ӷ����û���ǰ��
// ����Ψһ���ƹ�˽������͵ǰ̨��·�������Ա����� spawn ֮ǰ������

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
