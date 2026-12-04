/**
 * 无头浏览器实测唤醒链路加载：复刻 wakeWord.ts 的 load() 步骤，
 * 捕获页面 console（含 emscripten abort 信息）与 Module 导出状态。
 */
const puppeteer = require('puppeteer-core')

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const BASE = process.argv[2] || 'http://localhost:8090'
const WAV_PATH = process.argv[3] || null

async function main() {
  const browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--use-fake-ui-for-media-stream'],
  })
  const page = await browser.newPage()
  const logs = []
  page.on('console', (msg) => logs.push(`[console.${msg.type()}] ${msg.text().slice(0, 300)}`))
  page.on('pageerror', (err) => logs.push(`[pageerror] ${String(err).slice(0, 300)}`))

  await page.goto(BASE + '/login', { waitUntil: 'networkidle2', timeout: 60000 })

  // 登录拿 token（无头直接 fetch）
  const token = await page.evaluate(async () => {
    const res = await fetch('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    })
    const j = await res.json()
    return j.token
  })
  console.log('[probe] token:', token ? `OK(${token.length})` : 'FAILED')

  // 测试音频（base64）注入页面（在 evaluate 内部窗口变量）
  if (WAV_PATH) {
    const fs = require('fs')
    const wavB64 = fs.readFileSync(WAV_PATH).toString('base64')
    await page.evaluate((b64) => {
      window.__wavB64 = b64
    }, wavB64)
    console.log('[probe] 测试音频已注入:', WAV_PATH)
  }

  // 复刻 wakeWord.ts load() 步骤
  const result = await page.evaluate(async () => {
    const out = { steps: [] }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const loadScript = (src) =>
      new Promise((resolve, reject) => {
        const s = document.createElement('script')
        s.src = src
        s.onload = resolve
        s.onerror = () => reject(new Error('load fail: ' + src))
        document.head.appendChild(s)
      })
    try {
      window.Module = { locateFile: (p) => '/wake/' + p }
      out.steps.push('Module={locateFile} 设置完成')
      await loadScript('/wake/sherpa-onnx-asr.js')
      out.steps.push('asr.js 加载完成')
      await loadScript('/wake/sherpa-onnx-wasm-main-vad-asr.js')
      out.steps.push('glue 加载完成')
      for (let i = 0; i < 1200; i++) {
        const m = window.Module
        if (m && m.calledRun === true) {
          out.steps.push(`waitForModule(calledRun) 通过（第 ${i * 100}ms），_malloc=${typeof m._malloc}，wasmExports=${typeof m.wasmExports}`)
          out.exports = Object.keys(m).filter((k) => k.startsWith('_')).slice(0, 25)
          try {
            // 构造识别器（复刻 wakeWord 行为）
            const r = new OfflineRecognizer(
              {
                modelConfig: {
                  debug: 0,
                  tokens: './tokens.txt',
                  transducer: {
                    encoder: './transducer-encoder.onnx',
                    decoder: './transducer-decoder.onnx',
                    joiner: './transducer-joiner.onnx',
                  },
                  modelType: 'transducer',
                },
              },
              m,
            )
            out.steps.push('OfflineRecognizer 构造成功')
            out.recognizer = 'OK'
            if (window.__wavB64) {
              try {
                const bytes = atob(window.__wavB64)
                const pcm = new Int16Array((bytes.length - 44) / 2)
                for (let i = 0; i < pcm.length; i++) {
                  pcm[i] = bytes.charCodeAt(44 + i * 2) | (bytes.charCodeAt(44 + i * 2 + 1) << 8)
                }
                const floats = new Float32Array(pcm.length)
                for (let i = 0; i < pcm.length; i++) floats[i] = pcm[i] / 32768
                const stream = r.createStream()
                stream.acceptWaveform(16000, floats)
                r.decode(stream)
                const result = r.getResult(stream)
                out.steps.push('解码结果: ' + JSON.stringify(result))
              } catch (e2) {
                out.steps.push('解码失败: ' + e2.message)
              }
            }
          } catch (e) {
            out.steps.push('OfflineRecognizer 构造失败: ' + e.message)
          }
          return out
        }
        await wait(100)
      }
      out.steps.push('waitForModule 超时（30s）')
      out.exports = window.Module ? Object.keys(window.Module).filter((k) => k.startsWith('_')).slice(0, 25) : []
    } catch (e) {
      out.steps.push('异常: ' + e.message)
    }
    return out
  })

  console.log('[probe] 步骤:')
  result.steps.forEach((s) => console.log('  -', s))
  if (result.exports) console.log('[probe] Module 的 _ 导出:', result.exports.join(', '))
  console.log('[probe] 页面日志:')
  logs.forEach((l) => console.log('  ', l))
  await browser.close()
}

main().catch((e) => {
  console.error('[probe] 失败:', e)
  process.exit(1)
})
