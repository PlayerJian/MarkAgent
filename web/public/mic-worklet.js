/**
 * 麦克风采集 AudioWorklet：设备采样率 → 16kHz Int16 PCM 单声道。
 * 每 20ms（320 样本 @16k）产出一帧，线性插值重采样后经 port.postMessage 传输（transferable）。
 * 不连接 destination：只采集、不外放。
 */
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.targetRate = 16000
    this.frameSamples = 320
    this.buffer = []
  }

  process(inputs) {
    const input = inputs[0]
    if (input && input.length) {
      const channels = input.length
      const len = input[0].length
      // 多声道混为单声道（蓝牙耳机/立体声设备可能送多声道）
      if (channels === 1) {
        for (let i = 0; i < len; i++) this.buffer.push(input[0][i])
      } else {
        for (let i = 0; i < len; i++) {
          let s = 0
          for (let c = 0; c < channels; c++) s += input[c][i]
          this.buffer.push(s / channels)
        }
      }
    }
    const ratio = sampleRate / this.targetRate
    // 一帧输出对应的输入样本数（含 2 个插值余量）
    const srcLen = this.frameSamples * ratio
    while (this.buffer.length >= srcLen + 2) {
      const out = new Int16Array(this.frameSamples)
      for (let i = 0; i < this.frameSamples; i++) {
        const pos = i * ratio
        const i0 = Math.floor(pos)
        const i1 = Math.min(i0 + 1, this.buffer.length - 1)
        const frac = pos - i0
        const sample = this.buffer[i0] * (1 - frac) + this.buffer[i1] * frac
        out[i] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)))
      }
      this.buffer.splice(0, Math.floor(srcLen))
      this.port.postMessage(out.buffer, [out.buffer])
    }
    return true
  }
}

registerProcessor('mic-processor', MicProcessor)
