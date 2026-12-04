/**
 * 无头浏览器样式断言：核对方向B 参考稿（ui-sample-2b-light.html）的关键设计值。
 * 注入假 token（后端未启动时 App 保留登录态）→ 注入消息/芯片 DOM → 读 computed style。
 */
const puppeteer = require('puppeteer-core')

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const BASE = process.argv[2] || 'http://localhost:5173'

async function main() {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--user-data-dir=C:/Temp/claude-chrome-probe'],
    defaultViewport: { width: 1440, height: 900 },
  })
  const page = await browser.newPage()
  await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 60000 })
  await page.evaluate(() => {
    localStorage.setItem(
      'markagent-auth',
      JSON.stringify({ state: { token: 'fake', user: { id: 'u1', username: 'probe', displayName: '探针用户', createdAt: new Date().toISOString() } }, version: 0 }),
    )
  })
  await page.reload({ waitUntil: 'networkidle2', timeout: 60000 })
  await new Promise((r) => setTimeout(r, 1200))

  // 注入消息气泡 + 工具 chip 行 + 输入区元素
  await page.evaluate(() => {
    const inner = document.querySelector('.chat-inner')
    const mk = (cls, html) => {
      const d = document.createElement('div')
      d.className = cls
      d.innerHTML = html
      inner.appendChild(d)
    }
    mk('msg user', '<div class="av"><svg viewBox="0 0 24 24"></svg></div><div class="bubble">用户消息</div>')
    mk('msg bot', '<div class="av"><svg viewBox="0 0 24 24"></svg></div><div class="body"><div class="meta">M-0 主脑 · 14:32:05</div><div class="bubble"><div class="markdown-body"><p>助手回复</p></div></div><div class="tools"><span class="chip">检索</span><span class="chip ok">匹配 3 条</span><span class="chip run">调用中</span><span class="chip bad">失败</span></div></div>')
    const head = document.createElement('div')
    head.className = 'process-head'
    head.innerHTML = '<span>执行过程</span>'
    inner.appendChild(head)
  })

  await new Promise((r) => setTimeout(r, 300))

  const out = await page.evaluate(() => {
    const g = (sel, prop) => {
      const el = document.querySelector(sel)
      if (!el) return 'MISSING:' + sel
      return getComputedStyle(el)[prop]
    }
    return {
      'body.bg': g('body', 'backgroundColor'),
      'body.font': g('body', 'fontFamily').slice(0, 40),
      'sidebar.bg': g('.sidebar', 'backgroundColor'),
      'sidebar.borderRight': g('.sidebar', 'borderRightColor'),
      'mi.active.bg': g('.mi.active', 'backgroundColor'),
      'mi.active.color': g('.mi.active', 'color'),
      'topbar.bg': g('.topbar', 'backgroundColor'),
      'userBubble.bg': g('.msg.user .bubble', 'backgroundColor'),
      'userBubble.color': g('.msg.user .bubble', 'color'),
      'userBubble.radius': g('.msg.user .bubble', 'borderRadius'),
      'botBubble.bg': g('.msg.bot .bubble', 'backgroundColor'),
      'botBubble.border': g('.msg.bot .bubble', 'borderColor'),
      'botBubble.radius': g('.msg.bot .bubble', 'borderRadius'),
      'meta.font': g('.msg.bot .meta', 'fontFamily').slice(0, 30),
      'meta.color': g('.msg.bot .meta', 'color'),
      'chipOk.color': g('.chip.ok', 'color'),
      'chipRun.color': g('.chip.run', 'color'),
      'chipBad.color': g('.chip.bad', 'color'),
      'inputbox.border': g('.inputbox', 'borderColor'),
      'inputbox.radius': g('.inputbox', 'borderRadius'),
      'inputbox.shadow': g('.inputbox', 'boxShadow').slice(0, 50),
      'ibLabel.font': g('.ib-label', 'fontFamily').slice(0, 30),
      'ibLabel.color': g('.ib-label', 'color'),
      'statusbar.font': g('.statusbar', 'fontFamily').slice(0, 30),
      'team.bg': g('.team', 'backgroundColor'),
      'team.borderLeft': g('.team', 'borderLeftColor'),
      'agent.bg': g('.agent', 'backgroundColor'),
      'agent.radius': g('.agent', 'borderRadius'),
      'btnPrimary.bg': g('.inputbox .ant-btn-primary', 'backgroundColor'),
      'fontInter.loaded': document.fonts.check('16px Inter'),
      'fontPlexMono.loaded': document.fonts.check('16px "IBM Plex Mono"'),
      'navBorderBottom': g('.nav', 'borderBottomColor'),
      'sendBtn': (() => {
        const b = document.querySelector('.inputbox .ant-btn-primary')
        return b ? b.textContent.trim() : 'MISSING'
      })(),
    }
  })
  console.log(JSON.stringify(out, null, 2))
  await browser.close()
}

main().catch((e) => {
  console.error('[probe] FAILED:', e.message)
  process.exit(1)
})
