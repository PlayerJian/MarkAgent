/**
 * 音频采集与播放：
 * - MicRecorder：getUserMedia → AudioWorklet 重采样 16kHz Int16 PCM，20ms 一帧回调（Base64）；
 * - VoicePlayer：qwen 输出 24kHz Int16 PCM → AudioContext(24k) 按时间轴无缝续播，支持打断 flush。
 */

/** Int16Array → Base64（PCM 帧数据传给后端） */
export function int16ToBase64(pcm: ArrayBuffer): string {
  const bytes = new Uint8Array(pcm)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.length)))
  }
  return btoa(binary)
}

/** Base64 → Float32Array（-1..1），16bit PCM 解码 */
export function base64ToF32(base64: string): Float32Array<ArrayBuffer> {
  const bytes = atob(base64)
  const pcm = new Int16Array(bytes.length / 2)
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8)
  }
  const floats = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) floats[i] = pcm[i] / 32768
  return floats
}

/** 麦克风启动参数：deviceId 指定输入设备，缺省用系统默认 */
export interface MicOptions {
  deviceId?: string
}

/** 枚举音频输入设备（首次授权前 label 可能为空，授权后会带设备名） */
export async function listAudioInputs(): Promise<{ deviceId: string; label: string }[]> {
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((d) => d.kind === 'audioinput')
    .map((d, i) => ({
      deviceId: d.deviceId,
      label: d.label || (d.deviceId === 'default' ? '系统默认' : `输入设备 ${i + 1}`),
    }))
}

/** 麦克风错误 → 可读提示（蓝牙耳机常见：NotReadableError=被占用、OverconstrainedError=约束不支持） */
export function micErrorMessage(e: unknown): string {
  if (e instanceof Error) {
    switch (e.name) {
      case 'NotAllowedError':
        return '麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问'
      case 'NotFoundError':
        return '未检测到麦克风设备'
      case 'NotReadableError':
        return '麦克风被其他应用占用（蓝牙耳机切换模式时常见），请断开重连或换设备'
      case 'AbortError':
        return '麦克风被其他应用独占（直播/录音软件常见），请关闭占用程序或在其中停用该设备'
      case 'OverconstrainedError':
        return '所选输入设备不可用，请更换设备'
      default:
        return `麦克风不可用（${e.name}）`
    }
  }
  return '麦克风不可用，请检查设备或更换输入设备'
}

export class MicRecorder {
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private node: AudioWorkletNode | null = null
  private onChunk: ((base64: string) => void) | null = null
  private running = false

  async start(onChunk: (base64: string) => void, options: MicOptions = {}): Promise<void> {
    if (this.running) return
    this.onChunk = onChunk
    // 优先带回声消除/降噪约束（防止外放时机器人把自己播报的声音拾回 → 模型重复作答）；
    // 蓝牙耳机等设备不支持这些约束（OverconstrainedError）时降级为最小约束。
    // 降级后若外放，机器人可能听到自己说话——建议戴耳机或用自带 AEC 的蓝牙耳机。
    const base: MediaTrackConstraints = {}
    if (options.deviceId) base.deviceId = { exact: options.deviceId }
    const enhanced: MediaTrackConstraints = {
      ...base,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: enhanced })
    } catch {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: Object.keys(base).length > 0 ? base : true,
      })
    }
    this.ctx = new AudioContext()
    // worklet 放 public/：以固定路径加载（Vite 内联 data: URL 在 Firefox 的 addModule 不可用）
    await this.ctx.audioWorklet.addModule('/mic-worklet.js')
    const source = this.ctx.createMediaStreamSource(this.stream)
    this.node = new AudioWorkletNode(this.ctx, 'mic-processor')
    let firstChunk = true
    this.node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
      if (!this.running || !this.onChunk) return
      if (firstChunk) {
        firstChunk = false
        console.log('[voice] 麦克风采集已启动，音频帧开始产出')
      }
      this.onChunk(int16ToBase64(e.data))
    }
    source.connect(this.node)
    // Web Audio 是拉流模型：不连到 destination 的节点不会被拉取，process() 永不执行。
    // 挂零增益节点到 destination：整条链被拉起来、扬声器不出声（worklet 本身也不输出）
    const mute = this.ctx.createGain()
    mute.gain.value = 0
    this.node.connect(mute)
    mute.connect(this.ctx.destination)
    await this.ctx.resume()
    this.running = true
  }

  stop() {
    this.running = false
    try {
      this.node?.port.close()
      this.node?.disconnect()
    } catch {
      /* 已释放 */
    }
    this.node = null
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.ctx?.close().catch(() => {})
    this.ctx = null
    this.onChunk = null
  }
}

/** 24kHz PCM Base64 → 粗略音频包络 0..1（全息形象脉冲驱动；抽 1/4 样本取峰值，×3 提灵敏度） */
export function pcmLevel(base64: string): number {
  const floats = base64ToF32(base64)
  let peak = 0
  for (let i = 0; i < floats.length; i += 4) {
    const a = Math.abs(floats[i])
    if (a > peak) peak = a
  }
  return Math.min(1, peak * 3)
}

export class VoicePlayer {
  private ctx: AudioContext | null = null
  private sources: AudioBufferSourceNode[] = []
  private nextTime = 0
  /** qwen 输出 PCM 采样率（AudioBuffer 自带采样率标签，Web Audio 会自动重采样到设备速率） */
  private readonly pcmRate = 24000
  private chunks = 0
  /** 死开关：stop() 后拒绝一切播放（防止迟到音频事件复活播放器） */
  private stopped = false

  start() {
    this.stopped = false
    if (this.ctx) return
    // 不指定 sampleRate：跟随系统输出设备（扬声器 48k / 蓝牙 A2DP 44.1k 等均可），
    // 固定 24k 在部分 Windows 音频驱动上开不出声
    this.ctx = new AudioContext()
    this.nextTime = this.ctx.currentTime + 0.05
    this.ctx.resume().catch(() => {})
    console.log('[voice] 播放器就绪 ctx.sampleRate=', this.ctx.sampleRate, 'state=', this.ctx.state)
  }

  /** 播放一段 24kHz Int16 PCM（Base64），与既有调度无缝续接 */
  playPcm(base64: string) {
    if (this.stopped) return
    this.start()
    const ctx = this.ctx
    if (!ctx || !base64) return
    // autoplay 策略下 ctx 可能被挂起：每次播放前确保 running
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {})
    }
    const floats = base64ToF32(base64)
    if (floats.length === 0) return
    const buffer = ctx.createBuffer(1, floats.length, this.pcmRate)
    buffer.copyToChannel(floats, 0)
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.connect(ctx.destination)
    const t = Math.max(ctx.currentTime, this.nextTime)
    src.start(t)
    this.nextTime = t + buffer.duration
    this.sources.push(src)
    src.onended = () => {
      this.sources = this.sources.filter((s) => s !== src)
    }
    this.chunks++
    if (this.chunks === 1) {
      console.log('[voice] 首帧音频已调度 samples=', floats.length, 'ctx.state=', ctx.state)
    }
  }

  /** 打断/新一轮回复开始：丢弃尚未播完的音频 */
  flush() {
    for (const s of this.sources) {
      try {
        s.stop()
      } catch {
        /* 已结束 */
      }
    }
    this.sources = []
    if (this.ctx) this.nextTime = this.ctx.currentTime + 0.02
  }

  stop() {
    this.stopped = true
    this.flush()
    this.ctx?.close().catch(() => {})
    this.ctx = null
  }
}
