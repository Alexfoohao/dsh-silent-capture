// 本地测试页：故意用渐变、彩色块、字体、Canvas 和 SVG —— 白屏或掉字体的截图
// 会立刻被发现，纯文字页则可能被误判成「有内容」。
import { createServer } from 'node:http'

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>Silent Capture Fixture</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: "Microsoft YaHei", "Segoe UI", sans-serif; background: linear-gradient(135deg,#1b2a4a,#7c3aed 55%,#f59e0b); }
  .wrap { padding: 40px; color: #fff; }
  h1 { font-size: 40px; letter-spacing: 2px; text-shadow: 0 3px 12px rgba(0,0,0,.45); }
  .grid { display: grid; grid-template-columns: repeat(6,1fr); gap: 14px; margin-top: 28px; }
  .sw { height: 78px; border-radius: 10px; box-shadow: 0 6px 18px rgba(0,0,0,.3); }
  .row { display: flex; gap: 24px; margin-top: 30px; align-items: center; }
  canvas { border-radius: 12px; background: #0b1220; }
  .badge { display:inline-block; margin-top:22px; padding:10px 20px; border-radius: 999px;
           background: rgba(255,255,255,.16); border:1px solid rgba(255,255,255,.4); font-size:15px; }
</style></head>
<body><div class="wrap">
  <h1>静默抓取 · 渲染自证</h1>
  <div class="grid">
    ${['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899', '#14b8a6', '#84cc16', '#f43f5e', '#0ea5e9']
      .map((c) => `<div class="sw" style="background:${c}"></div>`).join('')}
  </div>
  <div class="row">
    <canvas id="cv" width="360" height="150"></canvas>
    <svg width="360" height="150" viewBox="0 0 360 150">
      <defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs>
      <rect x="0" y="0" width="360" height="150" rx="12" fill="#0b1220"/>
      <path d="M10,120 C80,20 140,140 200,60 S300,110 350,30" fill="none" stroke="url(#g)" stroke-width="6"/>
      <circle cx="200" cy="60" r="9" fill="#fbbf24"/>
    </svg>
  </div>
  <div class="badge">中文字形 / 渐变 / Canvas / SVG 同时验证 —— 白屏或掉字体一眼可辨</div>
</div>
<script>
  const ctx = document.getElementById('cv').getContext('2d')
  const grad = ctx.createLinearGradient(0, 0, 360, 150)
  grad.addColorStop(0, '#f97316'); grad.addColorStop(1, '#8b5cf6')
  ctx.fillStyle = grad; ctx.fillRect(0, 0, 360, 150)
  ctx.fillStyle = '#fff'; ctx.font = 'bold 26px "Microsoft YaHei", sans-serif'
  ctx.fillText('Canvas 2D OK', 66, 88)
  for (let i = 0; i < 40; i++) {
    ctx.fillStyle = 'rgba(255,255,255,' + (0.06 + i * 0.012) + ')'
    ctx.fillRect(8 + i * 8, 8, 6, 20)
  }
</script></body></html>`

export function startFixture(port = 0) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(HTML)
    })
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address()
      resolve({ port: actual, url: `http://127.0.0.1:${actual}/`, close: () => new Promise((r) => server.close(r)) })
    })
  })
}

// 直接被当脚本跑时：起服务、保持住，方便手工验证
if (process.argv[1] && process.argv[1].endsWith('fixture-server.mjs')) {
  const f = await startFixture(0)
  console.log(`fixture on ${f.url}`)
}
