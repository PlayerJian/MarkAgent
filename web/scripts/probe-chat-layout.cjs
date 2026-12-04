/**
 * 无头浏览器实测聊天页布局（方向B 改造验收）：
 * 注入假 token（后端未启动时 App 保留登录态）→ 渲染 MainLayout →
 * 向消息区注入大量假气泡 → 检查 .chat-scroll 是否可滚动、测量关键尺寸 → 截图。
 */
const puppeteer = require('puppeteer-core')
const fs = require('fs')

const EDGE = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const BASE = process.argv[2] || 'http://localhost:5173'

async function main() {
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--user-data-dir=C:/Temp/claude-chrome-probe'],
    defaultViewport: { width: 1440, height: 900 },
  })
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err).slice(0, 200)))

  await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 60000 })

  // 注入假登录态（App 校验 /auth/me 网络失败时保留登录态）
  await page.evaluate(() => {
    localStorage.setItem(
      'markagent-auth',
      JSON.stringify({
        state: {
          token: 'fake-token-for-layout-probe',
          user: { id: 'u1', username: 'probe', displayName: '探针用户', createdAt: new Date().toISOString() },
        },
        version: 0,
      }),
    )
  })
  await page.reload({ waitUntil: 'networkidle2', timeout: 60000 })

  // 注入大量假消息气泡（用户/助手交替）
  await page.evaluate(() => {
    const inner = document.querySelector('.chat-inner')
    if (!inner) return 'NO_CHAT_INNER'
    const sysline = inner.querySelector('.sysline')
    for (let i = 0; i < 24; i++) {
      if (i % 2 === 0) {
        const m = document.createElement('div')
        m.className = 'msg user'
        m.innerHTML =
          '<div class="av"></div><div class="bubble">这是一条用户消息测试滚动 ' + i + '，内容稍微长一点以便撑开气泡高度，测试一下滚动条的显示与滚动行为是否正常。</div>'
        inner.appendChild(m)
      } else {
        const m = document.createElement('div')
        m.className = 'msg bot'
        m.innerHTML =
          '<div class="av"></div><div class="body"><div class="meta">M-0 主脑</div><div class="bubble"><p>助手回复消息 ' + i + '</p><p>多段内容测试：段落一</p><p>段落二</p></div></div></div>'
        inner.appendChild(m)
      }
    }
    return 'OK'
  })

  await new Promise((r) => setTimeout(r, 400))

  const metrics = await page.evaluate(() => {
    const pick = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return {
        top: Math.round(r.top), left: Math.round(r.left),
        width: Math.round(r.width), height: Math.round(r.height),
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
        overflowY: cs.overflowY,
      }
    }
    const scroll = document.querySelector('.chat-scroll')
    const before = scroll ? scroll.scrollTop : null
    if (scroll) {
      scroll.scrollTop = scroll.scrollHeight
    }
    const after = scroll ? scroll.scrollTop : null
    return {
      appShell: pick('.app-shell'),
      sidebar: pick('.sidebar'),
      main: pick('.main'),
      topbar: pick('.topbar'),
      contentArea: pick('.content-area'),
      chatCol: pick('.chat-col'),
      chatScroll: pick('.chat-scroll'),
      inputbox: pick('.inputbox'),
      statusbar: pick('.statusbar'),
      team: pick('.team'),
      bodyScroll: {
        scrollHeight: document.body.scrollHeight,
        clientHeight: document.body.clientHeight,
      },
      scrollBefore: before,
      scrollAfter: after,
      scrollable: scroll ? scroll.scrollHeight > scroll.clientHeight : false,
    }
  })

  await new Promise((r) => setTimeout(r, 300))
  await page.screenshot({ path: 'scripts/out-chat.png', fullPage: false })

  console.log('=== metrics ===')
  console.log(JSON.stringify(metrics, null, 2))
  console.log('=== pageerrors ===')
  console.log(errors.length ? errors.join('\n') : '(none)')
  await browser.close()
}

main().catch((e) => {
  console.error('[probe] FAILED:', e.message)
  process.exit(1)
})
