/**
 * 右侧「队伍 TEAM」面板（参考稿 ui-sample-2b-light.html 三栏结构）：
 * M-0 主脑卡片（当前任务状态 + 计划进度）+ 多智能体队员卡片（来自任务 SSE）+ 统计 + 公告跑马灯。
 * 无任务时显示待命状态；任务进行中随 chatStore 实时刷新。
 */
import { useEffect, useState } from 'react'
import { useChatStore } from '../stores/chatStore'
import { get } from '../api/client'
import type { AgentUi } from '../stores/replay'

interface TaskRecord {
  id: string
  sessionId: string
  goal: string
  status: string
  createdAt: string
  updatedAt: string
}

interface SessionRecord {
  id: string
  title: string
}

const BOT_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" /></svg>
)

/** 主脑状态徽标（颜色 + 文案 + 进度条样式） */
function brainMeta(taskStatus: string, planPct: number | null) {
  switch (taskStatus) {
    case 'running':
      return { cls: 'work', text: '工作中', barCls: '', width: planPct ?? 45 }
    case 'paused':
      return { cls: 'idle', text: '已暂停', barCls: 'warn', width: planPct ?? 45 }
    case 'completed':
      return { cls: 'done', text: '已完成', barCls: 'ok', width: 100 }
    case 'failed':
      return { cls: 'fail', text: '失败', barCls: 'warn', width: 100 }
    case 'cancelled':
      return { cls: 'idle', text: '已停止', barCls: '', width: 100 }
    default:
      return { cls: 'idle', text: '待命', barCls: '', width: 100 }
  }
}

export default function TeamPanel({ contextPct }: { contextPct: number | null }) {
  const taskStatus = useChatStore((s) => s.taskStatus)
  const plan = useChatStore((s) => s.plan)
  const agents = useChatStore((s) => s.agents)
  const [todayTasks, setTodayTasks] = useState<number | null>(null)
  const [sessionCount, setSessionCount] = useState<number | null>(null)

  const loadStats = async () => {
    try {
      const [tasks, sessions] = await Promise.all([
        get<TaskRecord[]>('/tasks'),
        get<SessionRecord[]>('/sessions'),
      ])
      const today = new Date().toDateString()
      setTodayTasks(tasks.filter((t) => new Date(t.createdAt).toDateString() === today).length)
      setSessionCount(sessions.length)
    } catch {
      /* 401 由 client 统一处理 */
    }
  }

  useEffect(() => {
    loadStats()
    const f = () => loadStats()
    window.addEventListener('focus', f)
    return () => window.removeEventListener('focus', f)
  }, [])

  // 任务状态变化（开始/结束）刷新统计
  useEffect(() => {
    if (taskStatus === 'running' || taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled') {
      loadStats()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskStatus])

  const steps = plan?.steps ?? []
  const doneSteps = steps.filter((s) => s.status === 'DONE').length
  const planPct = steps.length > 0 ? Math.round((doneSteps / steps.length) * 100) : null
  const brain = brainMeta(taskStatus, planPct)

  const memberCount = 1 + agents.length

  return (
    <>
      <div className="team-head">
        <b>队伍 TEAM</b>
        <span className="chip-tag">{memberCount} 队员</span>
      </div>

      {/* M-0 主脑：当前任务状态 */}
      <div className="agent">
        <div className="av">{BOT_ICON}</div>
        <div className="ainfo">
          <div className="aname">
            <span className="nm">M-0 主脑</span>
            <span className={`st ${brain.cls}`}>{brain.text}</span>
          </div>
          <div className="abar">
            <i className={brain.barCls} style={{ width: `${brain.width}%` }} />
          </div>
        </div>
      </div>

      {/* 多智能体队员：任务执行中由 SSE 派生，无任务时不显示 */}
      {agents.length === 0 && taskStatus !== 'running' && taskStatus !== 'paused' && (
        <div className="team-stats" style={{ color: 'var(--dim)' }}>
          <div><span>队员状态</span><b>待命中</b></div>
        </div>
      )}
      {agents.map((agent: AgentUi, i: number) => {
        const st = !agent.done ? { cls: 'work', text: '工作中', width: 45, barCls: '' }
          : agent.ok ? { cls: 'done', text: '完成', width: 100, barCls: 'ok' }
          : { cls: 'fail', text: '失败', width: 100, barCls: 'warn' }
        return (
          <div className="agent" key={agent.agentId}>
            <div className={`av${agent.done && !agent.ok ? ' amber' : ''}`}>{BOT_ICON}</div>
            <div className="ainfo">
              <div className="aname">
                <span className="nm">{agent.role || `W-${i + 1} 队员`}</span>
                <span className={`st ${st.cls}`}>{st.text}</span>
              </div>
              <div className="abar">
                <i className={st.barCls} style={{ width: `${st.width}%` }} />
              </div>
            </div>
          </div>
        )
      })}

      <div className="team-stats">
        <div><span>今日任务</span><b>{todayTasks ?? '--'}</b></div>
        <div><span>记忆占用</span><b>{contextPct != null ? `${contextPct}%` : '--'}</b></div>
        <div><span>会话总数</span><b>{sessionCount ?? '--'}</b></div>
      </div>

      <div className="ticker" role="marquee" aria-label="系统公告">
        <div className="ticker-track">
          ▲ 公告:MarkAgent 主脑工作台 ▲ 输入指令即可派发任务 ▲ 文档库持续索引中 ▲ 右上角可管理 MCP 工具 ▲
        </div>
      </div>
    </>
  )
}
