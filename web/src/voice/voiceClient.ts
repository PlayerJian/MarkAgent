/** 浏览器 ⇄ 后端语音代理的 WebSocket 客户端。qwen 事件透传 + voice.* 控制消息 */
import { getToken } from '../api/client'

export interface VoiceClientHandlers {
  /** qwen 服务端事件透传（音频增量/字幕/ASR 增量等） */
  onQwenEvent?: (evt: Record<string, unknown>) => void
  onReady?: (msg: { sessionId: string; model: string; voice: string }) => void
  onTaskStarted?: (msg: { taskId: string; sessionId: string; goal: string }) => void
  onTaskFinished?: (msg: { taskId: string; status: string; text: string }) => void
  onError?: (code: string, message: string) => void
  onClosed?: () => void
}

export class VoiceClient {
  private ws: WebSocket | null = null
  private closedByUser = false
  private readonly handlers: VoiceClientHandlers

  constructor(handlers: VoiceClientHandlers) {
    this.handlers = handlers
  }

  /** JWT 走 query 参数（浏览器 WS 无法带 Authorization 头，服务端握手拦截器校验） */
  connect() {
    const token = getToken()
    if (!token) return
    this.closedByUser = false
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
    this.ws = new WebSocket(`${proto}${location.host}/api/v1/voice/realtime?token=${encodeURIComponent(token)}`)
    this.ws.onmessage = (e) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(e.data as string)
      } catch {
        return
      }
      const type = msg.type as string
      if (type.startsWith('voice.')) {
        switch (type) {
          case 'voice.ready':
            this.handlers.onReady?.(msg as never)
            break
          case 'voice.task_started':
            this.handlers.onTaskStarted?.(msg as never)
            break
          case 'voice.task_finished':
            this.handlers.onTaskFinished?.(msg as never)
            break
          case 'voice.error':
            this.handlers.onError?.(msg.code as string, msg.message as string)
            break
          case 'voice.closed':
            this.handlers.onClosed?.()
            break
          default:
            break
        }
      } else {
        this.handlers.onQwenEvent?.(msg)
      }
    }
    this.ws.onclose = () => {
      if (!this.closedByUser) this.handlers.onClosed?.()
    }
    this.ws.onerror = () => {
      this.handlers.onError?.('WS_ERROR', '语音连接异常')
    }
  }

  get open(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  send(obj: unknown) {
    if (this.open) this.ws!.send(JSON.stringify(obj))
  }

  sendAudio(base64: string) {
    this.send({ type: 'input_audio_buffer.append', audio: base64 })
  }

  sendResponseCreate() {
    this.send({ type: 'response.create' })
  }

  sendCancel() {
    this.send({ type: 'response.cancel' })
  }

  /** 配置检索来源（库/上传文件），后端 run_task 时透传为任务 DocSource */
  configureSource(source: { libraryId?: string; uploadId?: string } | null) {
    this.send({ type: 'voice.configure', source })
  }

  close() {
    this.closedByUser = true
    this.ws?.close()
    this.ws = null
  }
}
