// 交互验证页：专门用来证明「点一下、输个字、滚到底之后再看」真的生效。
//
// 设计要点：
//   - 点按钮后页面上必须出现可见变化（色块变绿 + 文字变「已点击」）→ 元素截图能验证
//   - 输入框回显必须能被读回 → 证明 insertText 真的进了 DOM，不是只有事件
//   - 下半页内容靠 IntersectionObserver 懒加载 → 不滚就永远是骨架屏
//   - 有一个 #target-card，元素截图就拍它
import { createServer } from 'node:http'

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>交互夹具 · Interactive Fixture</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: "Microsoft YaHei", "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; }
  .wrap { padding: 32px; }
  h1 { font-size: 30px; margin-bottom: 20px; color: #f8fafc; }
  .panel { display: flex; gap: 16px; align-items: center; margin-bottom: 22px; flex-wrap: wrap; }
  button { padding: 12px 22px; font-size: 15px; border: 0; border-radius: 8px;
           background: #2563eb; color: #fff; cursor: pointer; font-family: inherit; }
  button:hover { background: #1d4ed8; }
  input { padding: 12px 14px; font-size: 15px; border-radius: 8px;
          border: 1px solid #334155; background: #1e293b; color: #e2e8f0; font-family: inherit; width: 260px; }
  #target-card { width: 420px; padding: 22px; border-radius: 14px; background: #dc2626;
                 transition: background .18s; box-shadow: 0 8px 26px rgba(0,0,0,.45); }
  #target-card.done { background: #16a34a; }
  #target-card h2 { font-size: 22px; margin-bottom: 8px; }
  #target-card p { font-size: 14px; opacity: .92; line-height: 1.6; }
  #echo { margin-top: 16px; font-size: 15px; color: #fbbf24; min-height: 22px; }
  .lazy-note { margin-top: 26px; font-size: 13px; color: #94a3b8; }
  .lazy { margin-top: 18px; height: 180px; border-radius: 12px; display: flex;
          align-items: center; justify-content: center; font-size: 18px; color: #fff; }
  .skeleton { background: #1e293b; color: #475569; }
  .loaded { background: linear-gradient(120deg,#0891b2,#7c3aed); }
</style></head>
<body><div class="wrap">
  <h1>交互夹具 · 点一下 / 输入 / 懒加载</h1>

  <div class="panel">
    <button id="btn">点我试试</button>
    <input id="q" placeholder="在这里输入文字" />
  </div>

  <div id="target-card">
    <h2 id="card-title">尚未点击</h2>
    <p id="card-desc">点上面的按钮，这张卡片会变绿并且标题改字。元素截图拍的就是这一块。</p>
  </div>
  <div id="echo"></div>

  <div class="lazy-note">下面一共 6 块内容，只有滚进视野才会从「等待加载」变成彩色。不滚动拍出来就是灰的。</div>
  <div id="lazy-box"></div>
</div>
<script>
  // 点击 → 卡片变绿、标题改字（可见变化，便于元素截图比对）
  let clicks = 0
  document.getElementById('btn').addEventListener('click', () => {
    clicks++
    const card = document.getElementById('target-card')
    card.classList.add('done')
    document.getElementById('card-title').textContent = '已点击 ' + clicks + ' 次'
    document.getElementById('card-desc').textContent = '卡片变绿了，说明真实鼠标事件进了页面。'
  })

  // 输入回显 → 证明 insertText 写进了 DOM，而不是只派发了事件
  document.getElementById('q').addEventListener('input', (e) => {
    document.getElementById('echo').textContent = '回显：' + e.target.value
  })

  // 懒加载：IntersectionObserver 进了视野才变色
  const box = document.getElementById('lazy-box')
  const colors = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#8b5cf6']
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) {
        const el = en.target
        el.classList.remove('skeleton')
        el.classList.add('loaded')
        el.textContent = el.dataset.label + ' · 已加载'
        io.unobserve(el)
      }
    }
  }, { rootMargin: '0px' })

  for (let i = 0; i < 6; i++) {
    const d = document.createElement('div')
    d.className = 'lazy skeleton'
    d.dataset.label = '第 ' + (i + 1) + ' 块'
    d.style.background = ''
    d.textContent = '第 ' + (i + 1) + ' 块 · 等待加载'
    box.appendChild(d)
    io.observe(d)
  }
</script></body></html>`

export function startInteractiveFixture(port = 0) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(HTML)
    })
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address()
      resolve({
        port: actual,
        url: `http://127.0.0.1:${actual}/`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

if (process.argv[1] && process.argv[1].endsWith('interactive-fixture.mjs')) {
  const f = await startInteractiveFixture(0)
  console.log(`interactive fixture on ${f.url}`)
}
