/** HoloCore 开发预览页：URL ?mode=idle&level=0 设定初始状态，页面上可切模式/触发表演/拖音量包络 */
import { StrictMode, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import HoloCore from './voice/HoloCore'
import type { BotMode, HoloCoreHandle } from './voice/HoloCore'

const q = new URLSearchParams(location.search)
const initialMode = (q.get('mode') || 'idle') as BotMode
const initialLevel = Number(q.get('level') || '0')

const MODES: { key: BotMode; label: string }[] = [
  { key: 'idle', label: '待机' },
  { key: 'connecting', label: '连接' },
  { key: 'listening', label: '聆听' },
  { key: 'speaking', label: '说话' },
  { key: 'working', label: '思考' },
  { key: 'error', label: '错误' },
]

function Stage() {
  const ref = useRef<HoloCoreHandle>(null)
  const [mode, setMode] = useState<BotMode>(initialMode)
  const [level, setLevel] = useState(initialLevel)

  return (
    <div>
      <div id="bot" style={{ width: 280, height: 380 }}>
        <HoloCore ref={ref} mode={mode} level={level} width={280} height={380} />
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' }}>
        {MODES.map((m) => (
          <button
            key={m.key}
            onClick={() => setMode(m.key)}
            style={{ background: mode === m.key ? 'rgba(56,225,255,0.3)' : 'rgba(255,255,255,0.06)', border: '1px solid rgba(56,225,255,0.4)', color: '#cfefff', borderRadius: 6, padding: '4px 10px', cursor: 'pointer' }}
          >
            {m.label}
          </button>
        ))}
        <span style={{ color: '#8899aa', fontSize: 12 }}>|</span>
        <button style={btn} onClick={() => ref.current?.playAction('wave')}>挥手</button>
        <button style={btn} onClick={() => ref.current?.playAction('dance')}>跳舞</button>
        <button style={btn} onClick={() => ref.current?.playAction('sing')}>唱歌</button>
        <button style={btn} onClick={() => ref.current?.blink()}>眨眼</button>
        <label style={{ color: '#8899aa', fontSize: 12 }}>
          音量包络 {level.toFixed(2)}
          <input type="range" min={0} max={1} step={0.01} value={level} onChange={(e) => setLevel(Number(e.target.value))} />
        </label>
      </div>
    </div>
  )
}

const btn: React.CSSProperties = {
  background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(56,225,255,0.4)',
  color: '#cfefff', borderRadius: 6, padding: '4px 10px', cursor: 'pointer',
}

createRoot(document.getElementById('stage')!).render(
  <StrictMode>
    <Stage />
  </StrictMode>,
)
