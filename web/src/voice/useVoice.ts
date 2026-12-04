/**
 * 实时语音会话 React hook：麦克风 → 后端 WS 代理 → qwen 实时模型 → 扬声器。
 * - 用户转写【实时流式】上屏（边说边出字，completed 到达时以终稿覆盖定格）→ 修复消息顺序问题
 * - 助手字幕/音频包络暴露给悬浮机器人（气泡 + 全息脉冲）
 * - run_task 桥接：任务执行态（working）+ 切换到任务 SSE 流
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useChatStore } from '../stores/chatStore'
import { MicRecorder, VoicePlayer, micErrorMessage, pcmLevel } from './audio'
import { VoiceClient } from './voiceClient'

export type VoicePhase = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error'

let voiceMsgSeq = 0
const nextVoiceId = () => `v_${Date.now()}_${voiceMsgSeq++}`

const isVoiceMsg = (id: string) => id.startsWith('v_')

const DEVICE_STORAGE_KEY = 'markagent-voice-input-device'
/** 跨标签页语音会话单例锁：多开页面时只有先占用的页面能开语音，防止双页同时唤醒/播放 */
const VOICE_CLAIM_KEY = 'markagent-voice-active'
const VOICE_CLAIM_STALE_MS = 60000

export function useVoice() {
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [active, setActive] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 用户说话中的实时转写（气泡显示） */
  const [partial, setPartial] = useState('')
  /** 助手当前回复字幕（气泡显示） */
  const [subtitle, setSubtitle] = useState('')
  /** 助手语音音频包络 0-1（全息形象脉冲，真实 PCM 驱动） */
  const [level, setLevel] = useState(0)
  /** 智能体任务执行中（run_task 桥接态） */
  const [working, setWorking] = useState(false)
  const [taskGoal, setTaskGoal] = useState<string | null>(null)
  /** 选中的输入设备（'' = 系统默认；localStorage 记住选择） */
  const [deviceId, setDeviceId] = useState<string>(() => localStorage.getItem(DEVICE_STORAGE_KEY) ?? '')

  const clientRef = useRef<VoiceClient | null>(null)
  const recorderRef = useRef<MicRecorder | null>(null)
  const playerRef = useRef<VoicePlayer | null>(null)
  const activeRef = useRef(false)
  /** qwen 会话就绪（session.update 已发出）前不上行音频：
   *  否则音频先于配置到达，turn_detection 等参数报「cannot update after session has start processing audio」 */
  const readyRef = useRef(false)
  /** 唤醒词唤起：就绪后先让模型开口应一声（「我在，啥子事」），点击唤起不触发 */
  const greetRef = useRef(false)
  /** 本会话持有的跨页锁令牌（stop 时凭此释放） */
  const claimRef = useRef<string | null>(null)
  /** 用户转写 item_id → 气泡消息 id（qwen 转写是 item 级覆盖语义，同一 item 的事件更新同一条气泡） */
  const userItemMsgRef = useRef<Map<string, string>>(new Map())
  /** 已收到终稿的 item_id：迟到的 delta 不再覆盖终稿 */
  const completedItemsRef = useRef<Set<string>>(new Set())
  /** 当前说话的 item_id（个别事件缺 item_id 时兜底） */
  const activeItemRef = useRef('')
  const deviceIdRef = useRef(deviceId)
  const levelRef = useRef(0)
  const levelTimerRef = useRef<number | null>(null)
  useEffect(() => {
    deviceIdRef.current = deviceId
  }, [deviceId])

  /** 包络节流上报（音频增量高频到达，100ms 最多一次 setState） */
  const pushLevel = useCallback((v: number) => {
    levelRef.current = v
    if (levelTimerRef.current != null) return
    levelTimerRef.current = window.setTimeout(() => {
      levelTimerRef.current = null
      setLevel(levelRef.current)
    }, 100)
  }, [])

  /**
   * 用户转写流式更新（覆盖语义）：qwen 的 delta 事件给「已确认前缀 text + 临时草稿 stash」，
   * 整句预览 = text + stash；同一 item_id 的事件是整句替换，不是增量拼接。
   * 按 item_id 定位到同一条气泡（而不是"最后一条 user 消息"），空预览不建气泡。
   */
  const upsertVoiceUser = useCallback((itemId: string, preview: string) => {
    const key = itemId || activeItemRef.current
    useChatStore.setState((s) => {
      const messages = [...s.messages]
      const msgId = key ? userItemMsgRef.current.get(key) : undefined
      const idx = msgId ? messages.findIndex((m) => m.id === msgId) : -1
      if (idx < 0) {
        if (!preview) return { messages: s.messages } // 噪音/静音不建空气泡
        const id = nextVoiceId()
        if (key) userItemMsgRef.current.set(key, id)
        messages.push({ id, role: 'user', content: preview, reasoning: '', toolCalls: [], streaming: true })
      } else {
        const cur = messages[idx]
        messages[idx] = { ...cur, content: preview || cur.content, streaming: true }
      }
      return { messages }
    })
  }, [])

  /** 定格进行中的用户流式消息（下一个 speech_started / response.done 兜底调用） */
  const finalizeVoiceUser = useCallback(() => {
    useChatStore.setState((s) => ({
      messages: s.messages.map((m) =>
        isVoiceMsg(m.id) && m.role === 'user' && m.streaming ? { ...m, streaming: false } : m),
    }))
  }, [])

  /**
   * ASR 终稿：按 item_id 覆盖对应气泡并定格。不要求气泡仍 streaming——
   * 终稿可能晚于 response.done/speech_started 的定格到达（抢话时几乎必然晚到），
   * 旧实现只匹配 streaming 消息，晚到的终稿被丢弃，只留下空气泡。
   */
  const commitVoiceUser = useCallback((itemId: string, text: string) => {
    const key = itemId || activeItemRef.current
    if (key) completedItemsRef.current.add(key)
    useChatStore.setState((s) => {
      const messages = [...s.messages]
      const msgId = key ? userItemMsgRef.current.get(key) : undefined
      const idx = msgId ? messages.findIndex((m) => m.id === msgId) : -1
      if (idx >= 0) {
        messages[idx] = { ...messages[idx], content: text || messages[idx].content, streaming: false }
      } else if (text) {
        // 没收到任何增量（极短语音/增量丢失）：补建一条终稿用户消息
        const id = nextVoiceId()
        if (key) userItemMsgRef.current.set(key, id)
        messages.push({ id, role: 'user', content: text, reasoning: '', toolCalls: [], streaming: false })
      }
      return { messages }
    })
  }, [])

  /** 追加/续写一条助手消息（仅管理 v_ 前缀的语音消息，不与智能体任务的 SSE 消息串行） */
  const appendVoiceAssistant = useCallback((delta: string, streaming: boolean) => {
    useChatStore.setState((s) => {
      const messages = [...s.messages]
      let last = messages[messages.length - 1]
      if (!last || last.role !== 'assistant' || !last.streaming || !isVoiceMsg(last.id)) {
        last = { id: nextVoiceId(), role: 'assistant', content: '', reasoning: '', toolCalls: [], streaming: true }
        messages.push(last)
      }
      messages[messages.length - 1] = { ...last, content: last.content + delta, streaming }
      return { messages }
    })
  }, [])

  const finalizeVoiceMessages = useCallback(() => {
    useChatStore.setState((s) => ({
      messages: s.messages.map((m) => (isVoiceMsg(m.id) && m.streaming ? { ...m, streaming: false } : m)),
    }))
  }, [])

  const start = useCallback(async (greet = false) => {
    // 重入保护：双击/点击+唤醒词竞态下只允许一条语音会话（否则双会话双播放器=两个声音）
    if (activeRef.current) {
      console.warn('[voice] start 重入被忽略')
      return
    }
    const { taskStatus, docSource } = useChatStore.getState()
    if (taskStatus === 'running' || taskStatus === 'paused') {
      setError('有任务正在执行，暂停或完成后才能开始语音对话')
      return
    }
    // 跨标签页单例：另一个页面正在用语音（含唤醒监听触发的会话）时让出，避免双页双声。
    // localStorage 写后读回校验原子性：并发竞争时读到自己值的一方胜出；60s 未刷新的旧锁视为失效
    const now = Date.now()
    const existing = localStorage.getItem(VOICE_CLAIM_KEY)
    if (existing) {
      if (existing === claimRef.current) {
        // 本页自己的会话已持有锁（重复唤醒/双击）：静默忽略，不给误导性报错
        console.warn('[voice] 会话已在运行，重复启动忽略')
        return
      }
      const ts = Number(existing.split(':')[1])
      if (Number.isFinite(ts) && ts > now - VOICE_CLAIM_STALE_MS) {
        console.warn('[voice] 其他标签页正在使用语音，本次启动让出')
        setError('另一个页面正在使用语音对话，请先在那里结束')
        return
      }
    }
    const claim = `${Math.random().toString(36).slice(2)}:${now}`
    localStorage.setItem(VOICE_CLAIM_KEY, claim)
    if (localStorage.getItem(VOICE_CLAIM_KEY) !== claim) {
      console.warn('[voice] 语音锁竞争失败（另一个页面抢先）')
      setError('另一个页面正在使用语音对话，请先在那里结束')
      return
    }
    claimRef.current = claim
    setError(null)
    setPartial('')
    setSubtitle('')
    setPhase('connecting')
    activeRef.current = true
    readyRef.current = false
    greetRef.current = greet
    setActive(true)

    const player = new VoicePlayer()
    playerRef.current = player
    player.start()

    const client = new VoiceClient({
      onReady: (msg) => {
        console.log('[voice] 会话就绪', msg.sessionId, msg.model)
        // 语音会话 = 新会话：走 reset() 中止旧 SSE 订阅并清空工作台，再接入语音 sessionId
        useChatStore.getState().reset()
        userItemMsgRef.current.clear()
        completedItemsRef.current.clear()
        activeItemRef.current = ''
        useChatStore.setState({ sessionId: msg.sessionId })
        readyRef.current = true // 配置已下发，开始放行音频
        if (greetRef.current) {
          greetRef.current = false
          // 唤醒确认：注入一条「用户唤了你」的消息，让模型用自己的口吻应一声。
          // 给多个范例但要求自己发挥，每次都不一样，显得更鲜活（川普叔味）
          client.send({
            type: 'conversation.item.create',
            item: {
              type: 'message',
              role: 'user',
              content: [{
                type: 'input_text',
                text: '（系统通知）用户刚刚喊「你好，马克」把你唤醒了。请用你的口吻随便应一声，表示你已就位在听。要简短活泼、口语化，每次尽量换着花样说，不要照搬例句，比如可以参考「我在，啥子事？」「来喽来喽」「又有啥子事嘛」「你说，我听着」「咋子了嘛」。一句就够，不要多话。',
              }],
            },
          })
          client.send({ type: 'response.create' })
        }
        setPhase('idle')
      },
      onQwenEvent: (evt) => {
        // 旧会话的迟到事件一律丢弃：stop() 后旧 WS 可能仍在流音频，
        // 若继续喂给已停止的 player，playPcm 会重建 AudioContext 复活播放 → 与新会话叠加成双声
        if (!activeRef.current) return
        const type = evt.type as string
        switch (type) {
          case 'input_audio_buffer.speech_started': {
            // 用户开口（打断）：丢弃未播完的语音；上一轮用户消息若无终稿先定格
            const itemId = (evt.item_id as string) ?? ''
            if (itemId) activeItemRef.current = itemId
            player.flush()
            finalizeVoiceUser()
            setPartial('')
            setSubtitle('')
            setPhase('listening')
            break
          }
          case 'conversation.item.input_audio_transcription.delta': {
            // DashScope 实时协议字段是 text（已确认前缀）+ stash（临时草稿），覆盖式整句替换；
            // 不是 OpenAI 的 delta 增量字段（老代码读 delta 恒为空 → 每句话只剩空气泡）
            const itemId = (evt.item_id as string) ?? ''
            if (itemId) activeItemRef.current = itemId
            if (itemId && completedItemsRef.current.has(itemId)) break // 终稿已到，迟到增量丢弃
            const preview = `${(evt.text as string) ?? ''}${(evt.stash as string) ?? ''}`
            setPartial(preview)
            upsertVoiceUser(itemId, preview)
            break
          }
          case 'input_audio_buffer.speech_stopped':
          case 'input_audio_buffer.committed':
            setPartial('')
            break
          case 'conversation.item.input_audio_transcription.completed': {
            const itemId = (evt.item_id as string) ?? ''
            if (itemId) activeItemRef.current = itemId
            const text = ((evt.transcript ?? evt.text) as string) ?? ''
            setPartial('')
            commitVoiceUser(itemId, text)
            break
          }
          case 'response.audio_transcript.delta': {
            const d = (evt.delta as string) ?? ''
            setPhase('speaking')
            setSubtitle((s) => s + d)
            appendVoiceAssistant(d, true)
            break
          }
          case 'response.audio.delta': {
            const b64 = (evt.delta as string) ?? ''
            player.playPcm(b64)
            pushLevel(pcmLevel(b64))
            break
          }
          case 'response.created':
            // 每轮回复计数日志：排查"问一句答两遍"时数这个（正常每次提问只应出现一次）
            console.log('[voice] 新一轮回复开始 response_id=', (evt.response as Record<string, unknown> | undefined)?.id)
            break
          case 'response.done': {
            // 一轮回复结束（正常/被打断都收尾字幕与用户流式消息）
            finalizeVoiceMessages()
            finalizeVoiceUser()
            if (activeRef.current) setPhase('idle')
            break
          }
          case 'error':
            // qwen 协议级错误透传展示（server_error 会随后断连走 onError）
            setError(((evt.error as Record<string, unknown> | undefined)?.message as string | undefined) ?? null)
            break
          default:
            break
        }
      },
      onTaskStarted: (msg) => {
        // run_task 桥接：任务执行态 + 切换到新任务的事件流（智能体执行过程照常显示在对话窗）
        console.log('[voice] 智能体任务已启动', msg.taskId, msg.goal)
        setWorking(true)
        setTaskGoal(msg.goal)
        useChatStore.setState({
          taskId: msg.taskId,
          sessionId: msg.sessionId,
          taskStatus: 'running',
          plan: null,
          agents: [],
          error: null,
          lastSeq: 0,
          compactNotice: null,
          pendingAsks: [],
          pendingCaptures: [],
        })
        useChatStore.getState()._subscribe(msg.taskId, 0)
      },
      onTaskFinished: (msg) => {
        // 任务终态由任务自身 SSE 的 DONE 事件收尾；结果摘要随后由语音回灌播报
        console.log('[voice] 智能体任务结束', msg.taskId, msg.status)
        setWorking(false)
        setTaskGoal(null)
      },
      onError: (_code, message) => {
        // 连接失败/服务端错误/WS 异常：语音会话终止，状态面板展示原因
        console.warn('[voice] 会话错误', _code, message)
        setError(message)
        setPhase('error')
        stop()
      },
      onClosed: () => {
        if (activeRef.current) {
          setError('语音连接已断开')
          setPhase('error')
          stop()
        }
      },
    })
    clientRef.current = client
    client.connect()

    const recorder = new MicRecorder()
    recorderRef.current = recorder
    try {
      await recorder.start((b64) => {
        // 会话配置未就绪前丢弃音频帧（等 voice.ready），避免 turn_detection 配置竞态
        if (readyRef.current) client.sendAudio(b64)
      }, { deviceId: deviceIdRef.current || undefined })
    } catch (e) {
      // 权限拒绝/设备不可用等：回退，关闭已建立的连接
      setError(micErrorMessage(e))
      setPhase('error')
      activeRef.current = false
      setActive(false)
      client.close()
      clientRef.current = null
      player.stop()
      playerRef.current = null
      return
    }
    // 检索来源透传：语音说「查一下这份文档」与打字绑定同一套库/文件
    const src =
      docSource.kind === 'library' && docSource.libraryId
        ? { libraryId: docSource.libraryId }
        : docSource.kind === 'file' && docSource.uploadId
          ? { uploadId: docSource.uploadId }
          : null
    client.configureSource(src)
  }, [appendVoiceAssistant, commitVoiceUser, finalizeVoiceMessages, finalizeVoiceUser, pushLevel, upsertVoiceUser])

  const stop = useCallback(() => {
    console.log('[voice] 会话结束')
    // 释放跨页锁（仅当仍是本会话持有）
    if (claimRef.current && localStorage.getItem(VOICE_CLAIM_KEY) === claimRef.current) {
      localStorage.removeItem(VOICE_CLAIM_KEY)
    }
    claimRef.current = null
    activeRef.current = false
    setActive(false)
    setWorking(false)
    setTaskGoal(null)
    setPhase('idle')
    setPartial('')
    setSubtitle('')
    userItemMsgRef.current.clear()
    completedItemsRef.current.clear()
    activeItemRef.current = ''
    recorderRef.current?.stop()
    recorderRef.current = null
    clientRef.current?.close()
    clientRef.current = null
    playerRef.current?.stop()
    playerRef.current = null
    finalizeVoiceMessages()
  }, [finalizeVoiceMessages])

  /** 切换输入设备：记录选择；语音会话进行中时只热换麦克风采集，不动 WS 会话 */
  const switchDevice = useCallback(async (id: string) => {
    setDeviceId(id)
    localStorage.setItem(DEVICE_STORAGE_KEY, id)
    const recorder = recorderRef.current
    const client = clientRef.current
    if (!recorder || !client || !activeRef.current) return
    try {
      recorder.stop()
      await recorder.start((b64) => client.sendAudio(b64), { deviceId: id || undefined })
      setError(null)
      if (phase !== 'error') setPhase('idle')
    } catch (e) {
      setError(micErrorMessage(e))
      setPhase('error')
    }
  }, [phase])

  useEffect(() => stop, [stop])

  return {
    phase, active, error, partial, subtitle, level, working, taskGoal,
    deviceId, switchDevice, start, stop,
  }
}
