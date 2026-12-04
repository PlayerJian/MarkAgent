/**
 * 悬浮全息机器人：全局常驻（登录后）。
 * - 点击：开始/结束语音对话（点击唤起）
 * - 拖动：随意摆放（位置记忆 localStorage）
 * - 收起：隐藏至屏幕边缘，留小圆点，点击唤回
 * - 气泡：即时字幕（用户转写 / 助手回复 / 任务执行状态 / 错误）
 * - 设置：输入设备选择 / 机器人大小三档 / 语音唤起开关（P2 接入）
 */
import { SettingOutlined, DoubleRightOutlined } from '@ant-design/icons'
import { Button, Switch, Tooltip } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'
import { listAudioInputs } from './audio'
import HoloCore from './HoloCore'
import type { BotExpression, BotMode, HoloCoreHandle } from './HoloCore'
import { useVoice } from './useVoice'
import { WakeWordDetector } from './wakeWord'
import { useChatStore } from '../stores/chatStore'

const POS_KEY = 'markagent-bot-pos'
const WAKE_KEY = 'markagent-voice-wake'
const SIZE_KEY = 'markagent-bot-size'

/** 三档尺寸（7:9 同比例）：canvas 为视觉尺寸，box 为容器拖拽尺寸（沿用 +8/+10 边距） */
const BOT_SIZES = {
  small: { canvasW: 140, canvasH: 180, boxW: 148, boxH: 190, label: '小' },
  medium: { canvasW: 175, canvasH: 225, boxW: 183, boxH: 235, label: '中' },
  large: { canvasW: 210, canvasH: 270, boxW: 218, boxH: 280, label: '大' },
} as const
type BotSize = keyof typeof BOT_SIZES
const BOT_SIZE_ORDER: BotSize[] = ['small', 'medium', 'large']
// HoloCore 恒以最大档分辨率渲染，小/中档用 CSS 缩放下采样：
// 换挡不重建 three 场景（不闪屏、不重新加载 GLB），小档反而因超采样更清晰
const RENDER_W = BOT_SIZES.large.canvasW
const RENDER_H = BOT_SIZES.large.canvasH

interface BotPos {
  x: number
  y: number
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

export default function FloatingBot() {
  const voice = useVoice()
  const { phase, active, error, partial, subtitle, working, taskGoal, level, deviceId, switchDevice, start, stop } = voice

  const [hidden, setHidden] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [pos, setPos] = useState<BotPos | null>(() => {
    try {
      const raw = localStorage.getItem(POS_KEY)
      if (raw) {
        const p = JSON.parse(raw) as BotPos
        if (typeof p.x === 'number' && typeof p.y === 'number') return p
      }
    } catch {
      /* 非法位置回退默认 */
    }
    return null
  })
  const posRef = useRef(pos)
  posRef.current = pos
  /** 机器人大小三档（默认小 = 原有尺寸），localStorage 记忆 */
  const [botSize, setBotSize] = useState<BotSize>(() => {
    const v = localStorage.getItem(SIZE_KEY)
    return v === 'medium' || v === 'large' ? v : 'small'
  })
  const changeSize = (s: BotSize) => {
    setBotSize(s)
    localStorage.setItem(SIZE_KEY, s)
  }
  const sizeCfg = BOT_SIZES[botSize]
  const BOT_W = sizeCfg.boxW
  const BOT_H = sizeCfg.boxH
  const canvasScale = sizeCfg.canvasW / RENDER_W
  const [devices, setDevices] = useState<{ deviceId: string; label: string }[]>([])
  /** 语音唤起开关（本地唤醒词检测） */
  const [wakeEnabled, setWakeEnabled] = useState(() => localStorage.getItem(WAKE_KEY) === '1')
  const [wakeStatus, setWakeStatus] = useState<string | null>(null)
  const detectorRef = useRef<WakeWordDetector | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active

  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)
  /** 全息机器人命令句柄：跳舞 / 唱歌等肢体表演 */
  const holoRef = useRef<HoloCoreHandle | null>(null)

  // 语音指令 → 肢体表演：用户转写里出现「跳舞/唱歌」等词时触发对应动作（每条语音只触发一次）
  const actionFiredRef = useRef(false)
  useEffect(() => {
    if (!partial) {
      actionFiredRef.current = false
      return
    }
    if (actionFiredRef.current) return
    if (/跳.{0,4}舞|蹦个?迪|dance/i.test(partial)) {
      actionFiredRef.current = true
      holoRef.current?.playAction('dance')
    } else if (/唱.{0,4}歌|唱.{0,4}曲|来一[首段曲]|sing/i.test(partial)) {
      actionFiredRef.current = true
      holoRef.current?.playAction('sing')
    } else if (/功夫|武术|打拳/i.test(partial)) {
      actionFiredRef.current = true
      holoRef.current?.playAction('kungfu')
    } else if (/后空翻|特技|转个圈/i.test(partial)) {
      actionFiredRef.current = true
      holoRef.current?.playAction('trick')
    } else if (/挥挥手|打个招呼|say hi/i.test(partial)) {
      actionFiredRef.current = true
      holoRef.current?.playAction('wave')
    }
  }, [partial])

  // ==================== 助手回复 → 表情 ====================
  // 只分析助手回复内容（打字/语音都进 chatStore，v_ 前缀为语音），命中关键词才做表情；
  // 带全局冷却（6s）+ 逐消息去重，不会每句都做。动作（跳舞/唱歌等）仍由用户语音触发。
  const EMOTION_RULES: Array<[RegExp, BotExpression]> = [
    [/好疼|疼死|难受|痛苦/, 'pain'],
    [/抱歉|对不起|不好意思|遗憾|sorry/i, 'sad'],
    [/难过|伤心|哭了|呜呜|失落/, 'sad'],
    [/爱你|喜欢你|比心|么么/, 'love'],
    [/生气|可恶|过分|太气人/, 'angry'],
    [/好困|困了|累了|晚安|早点休息/, 'sleepy'],
    [/天哪|天呐|居然|竟然|哇塞|没想到/, 'surprised'],
    [/好酷|真酷|耍酷|太帅|真帅/, 'cool'],
    [/太棒|太好了|真好|好极了|开心|高兴|恭喜|成功|搞定|完成|没问题|不错/, 'happy'],
  ]
  const emoStateRef = useRef({ lastHit: 0, analyzed: new Map<string, number>() })
  const chatMessages = useChatStore((s) => s.messages)
  useEffect(() => {
    const now = Date.now()
    const st = emoStateRef.current
    // 防止超长会话下 Map 无界增长
    if (st.analyzed.size > 400) st.analyzed.clear()
    if (now - st.lastHit < 6000) {
      for (const m of chatMessages) if (m.role === 'assistant') st.analyzed.set(m.id, m.content.length)
      return
    }
    for (const m of chatMessages) {
      if (m.role !== 'assistant') continue
      const start = st.analyzed.get(m.id) ?? 0
      const text = m.content.slice(start)
      st.analyzed.set(m.id, m.content.length)
      if (!text) continue
      const hit = EMOTION_RULES.find(([re]) => re.test(text))
      if (hit) {
        st.lastHit = now
        holoRef.current?.setExpression(hit[1])
        break
      }
    }
  }, [chatMessages])

  const ensureDetector = useCallback(() => {
    if (!detectorRef.current) {
      detectorRef.current = new WakeWordDetector({
        onWake: () => {
          console.log('[voice] 语音唤醒触发')
          // 双保险：会话已在运行（点击/重复唤醒）时忽略
          if (activeRef.current) return
          setHidden(false)
          detectorRef.current?.stop()
          holoRef.current?.playAction('wave') // 唤醒挥手：「我在」
          void start(true) // greet：就绪后应一声「我在」
        },
        onStatus: (s) => setWakeStatus(s),
      })
    }
    return detectorRef.current
  }, [start])

  // 开关联动：开 → 启动本地监听（会话占用麦克风时延后到会话结束）；关 → 停止并清状态。
  // 必须带清理函数：StrictMode 双挂载时首次挂载的监听器（常开麦克风）要随卸载停掉，
  // 否则两个检测器同时监听 → 唤醒词双命中 → 两条语音会话 → 两个声音
  useEffect(() => {
    localStorage.setItem(WAKE_KEY, wakeEnabled ? '1' : '0')
    if (wakeEnabled) {
      if (!activeRef.current) {
        ensureDetector()
          .start()
          .catch((e) => setWakeStatus(`唤醒监听启动失败：${e instanceof Error ? e.message : e}`))
      }
    } else {
      detectorRef.current?.stop()
      setWakeStatus(null)
    }
    return () => {
      detectorRef.current?.stop()
    }
  }, [wakeEnabled, ensureDetector])

  // 语音会话结束后自动恢复唤醒监听
  useEffect(() => {
    if (!active && wakeEnabled && detectorRef.current && !detectorRef.current.isRunning) {
      detectorRef.current.start().catch(() => {})
    }
  }, [active, wakeEnabled])

  const reloadDevices = useCallback(() => {
    listAudioInputs()
      .then(setDevices)
      .catch(() => setDevices([]))
  }, [])

  useEffect(() => {
    reloadDevices()
  }, [reloadDevices])

  const savePos = useCallback((p: BotPos) => {
    localStorage.setItem(POS_KEY, JSON.stringify(p))
  }, [])

  // 换挡后把位置收进屏幕：放大可能让机器人探出边缘
  useEffect(() => {
    const { boxW, boxH } = BOT_SIZES[botSize]
    setPos((p) =>
      p
        ? { x: clamp(p.x, 0, window.innerWidth - boxW), y: clamp(p.y, 0, window.innerHeight - boxH) }
        : p,
    )
  }, [botSize])

  // ==================== 拖动 / 点击 ====================
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return
    const rect = e.currentTarget.getBoundingClientRect()
    dragRef.current = { sx: e.clientX, sy: e.clientY, ox: rect.left, oy: rect.top, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d) return
    const dx = e.clientX - d.sx
    const dy = e.clientY - d.sy
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true
    if (d.moved) {
      setPos({
        x: clamp(d.ox + dx, 0, window.innerWidth - BOT_W),
        y: clamp(d.oy + dy, 0, window.innerHeight - BOT_H),
      })
    }
  }

  const onPointerUp = () => {
    const d = dragRef.current
    dragRef.current = null
    if (!d) return
    if (!d.moved) {
      // 点击（非拖动）：切换语音会话；点击唤起同样挥手
      if (active) stop()
      else {
        holoRef.current?.playAction('wave')
        void start()
      }
      return
    }
    if (posRef.current) savePos(posRef.current)
  }

  // ==================== 状态映射 ====================
  // 打字对话也驱动机器人：助手消息流式输出 = speaking（嘴动），文字任务执行中 = working（面屏 loading）。
  // 语音消息（v_ 前缀）同样进 chatStore，与 phase 的映射结果一致，不冲突。
  const chatTaskRunning = useChatStore((s) => s.taskStatus === 'running')
  const chatStreaming = useChatStore((s) => s.messages.some((m) => m.role === 'assistant' && m.streaming))
  const mode: BotMode = error
    ? 'error'
    : working || (chatTaskRunning && !chatStreaming)
      ? 'working'
      : phase === 'connecting'
        ? 'connecting'
        : phase === 'listening'
          ? 'listening'
          : phase === 'speaking' || chatStreaming
            ? 'speaking'
            : 'idle'

  /** 待机随机动作开关：唤醒（语音会话中）/ 打字对话进行中一律关闭 */
  const idlePlay = !active && !chatTaskRunning && !chatStreaming

  const bubbleText = (() => {
    if (error) return error
    if (working) return taskGoal ? `执行任务中：${taskGoal.length > 22 ? taskGoal.slice(0, 22) + '…' : taskGoal}` : '执行任务中…'
    if (phase === 'connecting') return '连接中…'
    if (phase === 'listening') return partial || '在听，请说…'
    if (phase === 'speaking') return subtitle ? subtitle.slice(-40) : '…'
    if (active) return '语音对话中，点击结束'
    if (wakeEnabled) return wakeStatus ?? '喊「你好，马克」唤醒'
    return '点击开始语音对话'
  })()
  const showBubble = active || !!error || working || (wakeEnabled && wakeStatus !== null)

  // ==================== 隐藏（屏幕边缘小圆点） ====================
  if (hidden) {
    return (
      <Tooltip title="展开机器人" placement="left">
        <div
          onClick={() => setHidden(false)}
          style={{
            position: 'fixed', right: 0, top: '50%', zIndex: 1000,
            width: 26, height: 40, borderTopLeftRadius: 26, borderBottomLeftRadius: 26,
            background: 'linear-gradient(180deg, rgba(56,225,255,0.9), rgba(56,225,255,0.5))',
            boxShadow: '0 0 14px rgba(56,225,255,0.8)', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <DoubleRightOutlined style={{ fontSize: 10, color: 'rgba(0,40,60,0.85)' }} />
        </div>
      </Tooltip>
    )
  }

  return (
    <div
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      style={{
        position: 'fixed',
        zIndex: 1000,
        width: BOT_W,
        height: BOT_H,
        cursor: 'grab',
        userSelect: 'none',
        ...(pos ? { left: pos.x, top: pos.y } : { right: 20, bottom: 16 }),
      }}
    >
      {/* 字幕气泡 */}
      {showBubble && (
        <div
          style={{
            // 气泡整体浮在机器人上方（不压住头和天线）
            position: 'absolute', bottom: BOT_H + 4, left: '50%', transform: 'translateX(-50%)',
            maxWidth: 220, minWidth: 90, padding: '6px 10px',
            background: 'rgba(8,24,40,0.9)', borderRadius: 10,
            border: '1px solid rgba(56,225,255,0.35)', color: '#cfefff', fontSize: 12,
            lineHeight: 1.5, textAlign: 'center', pointerEvents: 'none',
            boxShadow: '0 4px 16px rgba(0,0,0,0.4)', wordBreak: 'break-word',
          }}
        >
          {bubbleText}
        </div>
      )}

      {/* 全息核心：恒以最大档分辨率渲染，CSS 缩放呈现所选档位（换挡不重建场景） */}
      <div style={{ position: 'absolute', bottom: 20, left: '50%', transform: 'translateX(-50%)' }}>
        <div
          style={{
            width: sizeCfg.canvasW,
            height: sizeCfg.canvasH,
            transform: `scale(${canvasScale})`,
            transformOrigin: 'bottom center',
            transition: 'transform 0.22s ease',
          }}
        >
          <HoloCore ref={holoRef} mode={mode} level={level} idlePlay={idlePlay} width={RENDER_W} height={RENDER_H} />
        </div>
      </div>

      {/* 操作按钮（悬停显现） */}
      <div
        style={{
          position: 'absolute', top: 0, right: 0, display: 'flex', gap: 2, opacity: 0.25,
          transition: 'opacity 0.2s',
        }}
        onMouseEnter={(e) => { e.currentTarget.style.opacity = '1' }}
        onMouseLeave={(e) => { e.currentTarget.style.opacity = '0.25' }}
      >
        <Tooltip title="设置" placement="left">
          <Button
            size="small"
            type="text"
            icon={<SettingOutlined style={{ color: 'rgba(160,220,255,0.9)', fontSize: 12 }} />}
            style={{ width: 22, height: 22, padding: 0 }}
            onClick={(e) => {
              e.stopPropagation()
              setSettingsOpen((o) => !o)
            }}
          />
        </Tooltip>
        <Tooltip title="隐藏至屏幕边缘" placement="left">
          <Button
            size="small"
            type="text"
            icon={<DoubleRightOutlined style={{ color: 'rgba(160,220,255,0.9)', fontSize: 12 }} />}
            onClick={(e) => {
              e.stopPropagation()
              setHidden(true)
            }}
            style={{ width: 22, height: 22, padding: 0 }}
          />
        </Tooltip>
      </div>

      {/* 设置面板（内联渲染，不用弹窗/下拉：无 portal、无"点击外部关闭"，事件与机器人拖动/点击完全隔离） */}
      {settingsOpen && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'absolute', top: 30, right: 0, width: 230, padding: 10, zIndex: 1100,
            background: 'rgba(11,18,32,0.97)', border: '1px solid rgba(57,230,255,0.35)',
            borderRadius: 8, cursor: 'default', boxShadow: '0 6px 20px rgba(0,0,0,0.5)',
          }}
        >
          <div style={{ color: '#8899aa', fontSize: 12, marginBottom: 6 }}>输入设备</div>
          {[{ deviceId: '', label: '默认设备' },
            ...devices.filter((d) => d.deviceId !== 'default')].map((d) => (
            <button
              key={d.deviceId || 'default'}
              onClick={() => void switchDevice(d.deviceId)}
              style={{
                display: 'block', width: '100%', textAlign: 'left', padding: '5px 8px', marginBottom: 4,
                background: deviceId === d.deviceId ? 'rgba(57,230,255,0.18)' : 'transparent',
                border: `1px solid ${deviceId === d.deviceId ? 'rgba(57,230,255,0.5)' : 'rgba(57,230,255,0.12)'}`,
                borderRadius: 6, color: '#cfefff', fontSize: 12, cursor: 'pointer',
              }}
            >
              {deviceId === d.deviceId ? '✓ ' : ''}{d.label}
            </button>
          ))}
          <div style={{ color: '#8899aa', fontSize: 12, margin: '10px 0 6px' }}>机器人大小</div>
          <div style={{ display: 'flex', gap: 6 }}>
            {BOT_SIZE_ORDER.map((s) => {
              const sel = botSize === s
              return (
                <button
                  key={s}
                  onClick={() => changeSize(s)}
                  style={{
                    flex: 1, padding: '5px 0', textAlign: 'center',
                    background: sel ? 'rgba(57,230,255,0.18)' : 'transparent',
                    border: `1px solid ${sel ? 'rgba(57,230,255,0.5)' : 'rgba(57,230,255,0.12)'}`,
                    borderRadius: 6, color: sel ? '#cfefff' : '#7e9bbd', fontSize: 12, cursor: 'pointer',
                  }}
                >
                  {BOT_SIZES[s].label}
                </button>
              )
            })}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 }}>
            <span style={{ color: '#8899aa', fontSize: 12 }}>语音唤起（你好，马克）</span>
            <Switch
              size="small"
              checked={wakeEnabled}
              onChange={(on) => {
                setWakeEnabled(on)
                if (on) setHidden(false)
              }}
            />
          </div>
          {wakeEnabled && wakeStatus && (
            <div style={{ marginTop: 6, color: '#8899aa', fontSize: 12 }}>{wakeStatus}</div>
          )}
          <button
            onClick={() => setSettingsOpen(false)}
            style={{
              marginTop: 10, width: '100%', padding: '4px 0', background: 'transparent',
              border: '1px solid rgba(57,230,255,0.2)', borderRadius: 6,
              color: '#7e9bbd', fontSize: 12, cursor: 'pointer',
            }}
          >
            关闭
          </button>
        </div>
      )}
    </div>
  )
}
