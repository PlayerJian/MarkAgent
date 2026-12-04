/**
 * 本地唤醒词检测（100% 本机，音频零上传）：
 * - sherpa-onnx WASM（离线 zipformer 中文 ASR，模型资源由后端 /wake/** 磁盘托管）
 * - 能量门控：静音时段不喂识别器；检测到语音段（结束静音 600ms / 最长 4s）后本地解码
 * - 转写文本归一化后匹配唤醒词「你好马克 / 嗨马克」
 */
import { MicRecorder } from './audio'

/**
 * sherpa-onnx-asr.js 以经典脚本加载：class 声明进入全局词法环境（跨 script 可见），
 * 但不会成为 window 属性。这里声明类型后直接按标识符引用。
 */
declare const OfflineRecognizer: new (config: unknown, module: unknown) => unknown

const WAKE_PATTERNS = ['你好马克', '你好，马克', '嗨马克', '嗨，马克']
/** 与语音会话共用同一个输入设备选择 */
const DEVICE_STORAGE_KEY = 'markagent-voice-input-device'

/** Base64 PCM16 → Float32（-1..1） */
function base64ToF32(base64: string): Float32Array {
  const bytes = atob(base64)
  const pcm = new Int16Array(bytes.length / 2)
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8)
  }
  const floats = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) floats[i] = pcm[i] / 32768
  return floats
}

const normalize = (text: string) => text.replace(/[\s，。！？、,.!?「」]/g, '')

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`)
    if (existing) {
      resolve()
      return
    }
    const s = document.createElement('script')
    s.src = src
    s.onload = () => resolve()
    s.onerror = () => reject(new Error(`加载 ${src} 失败`))
    document.head.appendChild(s)
  })
}

/**
 * 等待 glue 真正就绪。注意：Module._xxx 的 stub 在 glue 求值时就会定义（存在性检查会过早通过），
 * 但 wasmExports 是异步绑定的——stub 存在不代表可调用。正确信号是 emscripten 的 Module.calledRun。
 * 首次需拉 100MB 模型 + 编译 11MB wasm，放宽到 120s。
 */
async function waitForModule(module: Record<string, unknown>, timeoutMs = 120000): Promise<void> {
  const start = Date.now()
  while (!module.calledRun) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('sherpa-onnx WASM 加载超时（120s）')
    }
    await new Promise((r) => setTimeout(r, 100))
  }
}

/**
 * 页面级共享的 sherpa 运行时加载 + 识别器构造（所有 WakeWordDetector 实例共用）：
 * - 已就绪（calledRun=true）的 Module 直接复用，绝不替换——之前每次 load 都新建 {locateFile}
 *   替换 window.Module，脚本又因去重不再执行，导致拿到空壳 Module 而 _malloc 等导出缺失；
 * - 加载/构造全程只做一次（模块级 promise），多检测器并发/StrictMode 双调都走同一条路径。
 */
let sharedSherpa: Promise<unknown> | null = null
let sharedRecognizer: unknown = null

function ensureSherpa(onStatus?: (s: string) => void): Promise<unknown> {
  if (sharedRecognizer) return Promise.resolve(sharedRecognizer)
  if (!sharedSherpa) {
    sharedSherpa = (async () => {
      const w = window as unknown as Record<string, unknown>
      const existing = w.Module as Record<string, unknown> | undefined
      if (existing && existing.calledRun === true) {
        onStatus?.('复用已就绪的唤醒模型…')
      } else {
        onStatus?.('加载唤醒运行时…')
        w.Module = { locateFile: (p: string) => `/wake/${p}` }
        await loadScript('/wake/sherpa-onnx-asr.js')
        await loadScript('/wake/sherpa-onnx-wasm-main-vad-asr.js')
      }
      const module = w.Module as Record<string, unknown>
      onStatus?.('加载模型数据（首次较慢，约 100MB）…')
      await waitForModule(module)
      if (typeof module._malloc !== 'function') {
        console.error('[wake] 运行时导出异常: calledRun=', module.calledRun,
          'keys=', Object.keys(module).filter((k) => k.startsWith('_')).slice(0, 10))
        throw new Error('sherpa-onnx 运行时异常（_malloc 缺失），请刷新页面后重试')
      }
      onStatus?.('初始化本地识别模型…')
      // 模型为嵌入 FS 根目录的 transducer zipformer 中文 ASR（demo 同款配置）
      sharedRecognizer = new OfflineRecognizer(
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
        module,
      )
      console.log('[wake] 唤醒模型就绪')
      return sharedRecognizer // 必须显式返回：此前 IIFE 末句是 console.log，resolve 出 undefined，识别器被赋成 undefined → 解码被静默跳过
    })()
  }
  return sharedSherpa
}

interface WakeOptions {
  onWake: () => void
  onStatus?: (status: string) => void
}

export class WakeWordDetector {
  private recorder: MicRecorder | null = null
  private recognizer: unknown = null
  private running = false
  private loading: Promise<void> | null = null
  private starting: Promise<void> | null = null
  /** 上次命中时间戳：同一句唤醒词被多次解码时只触发一次 */
  private lastWakeAt = 0
  private chunkCount = 0
  private segment: Float32Array[] = []
  private speechMs = 0
  private silentMs = 0
  private readonly options: WakeOptions
  /** 能量门限（RMS），低于视为静音 */
  private readonly energyThreshold = 0.012
  private readonly silenceGapMs = 600
  private readonly maxSegmentMs = 4000

  constructor(options: WakeOptions) {
    this.options = options
  }

  /** 懒加载 WASM 运行时 + 模型（页面级共享单例：多实例并发/重复开关都走同一条加载路径） */
  load(): Promise<void> {
    if (this.loading) return this.loading
    this.loading = ensureSherpa((s) => this.options.onStatus?.(s))
      .then((recognizer) => {
        this.recognizer = recognizer
        this.options.onStatus?.('唤醒监听中（本地）')
      })
      .catch((e) => {
        this.loading = null
        this.options.onStatus?.(`唤醒模型加载失败：${e instanceof Error ? e.message : e}`)
        throw e
      })
    return this.loading
  }

  start(): Promise<void> {
    // 并发保护：running 同步占位（此前在 await load() 之后才置位，
    // StrictMode 双 effect 并发调用会开两个采集器 → 唤醒词双命中）
    if (this.running) return Promise.resolve()
    if (this.starting) return this.starting
    this.running = true
    this.starting = (async () => {
      await this.load()
      this.recorder = new MicRecorder()
      // 用与语音会话相同的输入设备（用户在机器人设置里选的），避免默认设备是静音/错误设备
      const deviceId = localStorage.getItem(DEVICE_STORAGE_KEY) || undefined
      await this.recorder.start((b64) => this.onChunk(b64), { deviceId })
    })()
      .catch((e) => {
        this.running = false
        throw e
      })
      .finally(() => {
        this.starting = null
      })
    return this.starting
  }

  stop() {
    this.running = false
    this.segment = []
    this.speechMs = 0
    this.silentMs = 0
    this.recorder?.stop()
    this.recorder = null
  }

  get isRunning() {
    return this.running
  }

  /** 20ms 一帧：能量门控 → 语音段累积 → 静音间隙触发本地解码 */
  private onChunk(base64: string) {
    if (!this.running) return
    const frame = base64ToF32(base64)
    let energy = 0
    for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i]
    const rms = Math.sqrt(energy / frame.length)

    // 诊断日志：前 10 帧 + 此后每 100 帧打一次真实电平（排查"采集了但全是静音"）
    this.chunkCount++
    if (this.chunkCount <= 10 || this.chunkCount % 100 === 0) {
      console.log(`[wake] 帧电平 rms=${rms.toFixed(4)} 阈值=${this.energyThreshold} 帧号=${this.chunkCount}`)
    }

    if (rms > this.energyThreshold) {
      if (this.segment.length === 0) {
        console.log('[wake] 检测到语音开始（能量门控通过）')
      }
      this.segment.push(frame)
      this.speechMs += 20
      this.silentMs = 0
      if (this.speechMs >= this.maxSegmentMs) {
        void this.decodeAndMatch()
      }
    } else if (this.segment.length > 0) {
      this.silentMs += 20
      if (this.speechMs > 300 && this.silentMs >= this.silenceGapMs) {
        console.log(`[wake] 语音段结束（${(this.speechMs / 1000).toFixed(1)}s），开始本地解码`)
        void this.decodeAndMatch()
      }
    }
  }

  /** 本地解码语音段，匹配唤醒词 */
  private async decodeAndMatch() {
    const seg = this.segment
    this.segment = []
    this.speechMs = 0
    this.silentMs = 0
    if (seg.length < 8 || !this.recognizer) return // 少于 160ms 忽略

    const recognizer = this.recognizer as {
      createStream: () => {
        acceptWaveform: (rate: number, samples: Float32Array) => void
        free?: () => void
      }
      decode: (stream: unknown) => void
      getResult: (stream: unknown) => { text?: string }
    }
    try {
      const stream = recognizer.createStream()
      for (const f of seg) {
        stream.acceptWaveform(16000, f)
      }
      recognizer.decode(stream)
      const result = recognizer.getResult(stream)
      stream.free?.()
      const text = normalize(result.text ?? '')
      console.log('[wake] 本地转写:', text || '(空)')
      if (!text) return
      if (WAKE_PATTERNS.some((w) => text.includes(normalize(w)))) {
        const now = Date.now()
        if (now - this.lastWakeAt < 2500) {
          console.log('[wake] 2.5s 内重复命中，忽略')
          return
        }
        this.lastWakeAt = now
        console.log('[wake] ✅ 命中唤醒词')
        this.options.onWake()
      }
    } catch (e) {
      console.warn('[wake] 解码失败', e)
    }
  }
}
