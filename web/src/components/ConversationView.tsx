/**
 * 对话渲染共用组件：消息气泡 + 执行过程汇总块 + 工具调用卡片。
 * ChatPage（实时）与 SessionDetailPage（历史回放）共用，保证两处渲染完全一致。
 */
import { Fragment, useEffect, useRef, useState } from 'react'
import { Collapse, Space, Steps, Tag, Typography } from 'antd'
import { CheckCircleOutlined, CloseCircleOutlined, DownOutlined, LoadingOutlined, ToolOutlined } from '@ant-design/icons'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { AgentUi, PlanUi, TaskUiStatus, ToolCallUi, UiMessage } from '../stores/replay'

const { Text } = Typography

export const STATUS_BADGE: Record<string, { status: 'default' | 'processing' | 'success' | 'error' | 'warning'; text: string }> = {
  running: { status: 'processing', text: '执行中' },
  paused: { status: 'warning', text: '已暂停' },
  completed: { status: 'success', text: '已完成' },
  failed: { status: 'error', text: '失败' },
  cancelled: { status: 'default', text: '已停止' },
}

const PLAN_STEP_STATUS: Record<string, 'wait' | 'process' | 'finish' | 'error'> = {
  PENDING: 'wait',
  RUNNING: 'process',
  DONE: 'finish',
  FAILED: 'error',
  SKIPPED: 'wait',
}

const BOT_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" /></svg>
)
const USER_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
)
const CHECK_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
)
const CROSS_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
)

/** meta 行时间：HH:mm:ss */
const fmtMsgTime = (ts?: number) => {
  if (!ts) return ''
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 单个 worker 行：单行角色+状态+摘要，点击展开正文（完成自动折叠，手动可再开） */
function AgentRow({ agent }: { agent: AgentUi }) {
  const [open, setOpen] = useState(!agent.done)
  const prevDone = useRef(agent.done)
  useEffect(() => {
    if (!prevDone.current && agent.done) setOpen(false)
    prevDone.current = agent.done
  }, [agent.done])

  const preview = agent.done ? agent.text : agent.text.slice(-60)
  return (
    <div className="agent-row">
      <div
        onClick={() => setOpen(!open)}
        style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', minWidth: 0 }}
      >
        {agent.done ? <ToolOutlined /> : <LoadingOutlined spin />}
        <Text
          strong
          style={{ whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '42%', overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {agent.role}
        </Text>
        <Tag
          style={{ marginInlineEnd: 0, flexShrink: 0 }}
          color={agent.done ? (agent.ok ? 'green' : 'red') : 'processing'}
        >
          {agent.done ? (agent.ok ? '完成' : '失败') : '执行中'}
        </Tag>
        <span
          style={{
            flex: 1, minWidth: 0, fontSize: 12, color: 'var(--tx-3)',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}
        >
          {preview ? preview.replace(/\s+/g, ' ') : '（执行中…）'}
        </span>
        <DownOutlined rotate={open ? 180 : 0} style={{ fontSize: 10, color: 'var(--tx-3)', flexShrink: 0 }} />
      </div>
      {open && (
        <div style={{ marginTop: 6 }}>
          {agent.tools.length > 0 && (
            <Space size={4} wrap style={{ marginBottom: 6 }}>
              {agent.tools.map((t, i) => (
                <Tag key={i} color={t.ok ? 'blue' : 'red'} style={{ marginInlineEnd: 0 }}>{t.name}</Tag>
              ))}
            </Space>
          )}
          <div className="markdown-body" style={{ maxHeight: 200, overflowY: 'auto' }}>
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{agent.text || '（执行中…）'}</ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 执行过程汇总块：计划 + 多智能体合并为一个可折叠区块，内联在消息流中（随聊天滚动，
 * 不挤占消息区）。执行中展开看进度，任务结束自动收起为一行摘要，点击可手动展开。
 */
export function ProcessPanel({
  plan, agents, taskStatus,
}: {
  plan: PlanUi | null
  agents: AgentUi[]
  taskStatus: TaskUiStatus
}) {
  const running = taskStatus === 'running' || taskStatus === 'paused'
  const [open, setOpen] = useState(running)
  const prevRunning = useRef(running)
  useEffect(() => {
    if (running && !prevRunning.current) setOpen(true)
    if (!running && prevRunning.current) setOpen(false)
    prevRunning.current = running
  }, [running])

  const steps = plan?.steps ?? []
  if (!steps.length && agents.length === 0) return null

  const doneSteps = steps.filter((s) => s.status === 'DONE').length
  const doneAgents = agents.filter((a) => a.done).length

  return (
    <div style={{ marginBottom: 12 }}>
      <div className="process-head" onClick={() => setOpen(!open)}>
        {running ? <LoadingOutlined spin /> : <CheckCircleOutlined style={{ color: 'var(--green)' }} />}
        <span>执行过程</span>
        {steps.length > 0 && <Tag style={{ marginInlineEnd: 0 }}>计划 {doneSteps}/{steps.length}</Tag>}
        {agents.length > 0 && <Tag style={{ marginInlineEnd: 0 }}>智能体 {doneAgents}/{agents.length}</Tag>}
        <span style={{ flex: 1 }} />
        <Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{open ? '收起' : '展开'}</Text>
        <DownOutlined rotate={open ? 180 : 0} style={{ fontSize: 10 }} />
      </div>
      {open && (
        <div className="process-body">
          {steps.length > 0 && (
            <Steps
              direction="vertical"
              size="small"
              current={-1}
              items={steps.map((step) => ({
                title: step.title,
                description: step.detail || undefined,
                status: PLAN_STEP_STATUS[step.status] ?? 'wait',
              }))}
            />
          )}
          {agents.length > 0 && (
            <div style={{ marginTop: steps.length > 0 ? 8 : 0 }}>
              <Text type="secondary" style={{ fontSize: 12 }}>🤖 多智能体协作</Text>
              {agents.map((agent) => (
                <AgentRow key={agent.agentId} agent={agent} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 单条工具调用行（展开态）：状态图标 + 名称 + 结果摘要（超长可滚动） */
function ToolCallRow({ call }: { call: ToolCallUi }) {
  return (
    <div className="tool-row">
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        {call.running ? (
          <LoadingOutlined spin style={{ color: 'var(--acc)' }} />
        ) : call.ok ? (
          <CheckCircleOutlined style={{ color: 'var(--green)' }} />
        ) : (
          <CloseCircleOutlined style={{ color: 'var(--red)' }} />
        )}
        <Text code>{call.name}</Text>
        {!call.running && (
          <Tag style={{ marginInlineEnd: 0 }} color={call.ok ? 'green' : 'red'}>{call.ok ? '成功' : '失败'}</Tag>
        )}
        {call.running && <Text type="secondary" style={{ fontSize: 12 }}>执行中…</Text>}
      </div>
      {!call.running && (
        <div className="tool-result">
          {call.resultSummary || '（无输出）'}
        </div>
      )}
    </div>
  )
}

/**
 * 工具调用块：折叠态为参考稿胶囊 chip 行（每工具一枚：执行中旋转 / 成功 / 失败，
 * 超过 4 枚折叠为 +N），点击 chip 行展开逐条详情（结果摘要，超长可滚动）。
 * 不自动展开/收起，仅手动点击切换，避免一轮内连续调用多个工具时界面闪烁。
 */
function ToolCallsBlock({ calls }: { calls: ToolCallUi[] }) {
  const [open, setOpen] = useState(false)
  const anyRunning = calls.some((c) => c.running)

  if (calls.length === 0) return null
  const failedCount = calls.filter((c) => !c.running && !c.ok).length
  const MAX_CHIPS = 4
  const shown = calls.slice(0, MAX_CHIPS)
  const hidden = calls.length - shown.length

  return (
    <div style={{ marginTop: 10 }}>
      <div className="tools" onClick={() => setOpen(!open)} style={{ cursor: 'pointer' }}>
        <span className="chip">
          {anyRunning ? (
            <LoadingOutlined spin style={{ fontSize: 12 }} />
          ) : (
            <ToolOutlined style={{ color: failedCount > 0 ? 'var(--red)' : undefined, fontSize: 12 }} />
          )}
          工具 · {calls.length}
        </span>
        {shown.map((c) =>
          c.running ? (
            <span key={c.callId} className="chip run">
              <svg className="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7h-9" /><path d="M14 17H5" /><circle cx="17" cy="17" r="3" /><circle cx="7" cy="7" r="3" /></svg>
              {c.name}
            </span>
          ) : c.ok ? (
            <span key={c.callId} className="chip ok">{CHECK_ICON}{c.name}</span>
          ) : (
            <span key={c.callId} className="chip bad">{CROSS_ICON}{c.name}</span>
          ),
        )}
        {hidden > 0 && <span className="chip">+{hidden}</span>}
        <DownOutlined rotate={open ? 180 : 0} style={{ fontSize: 10, color: 'var(--tx-3)', alignSelf: 'center' }} />
      </div>
      {open && (
        <div style={{ padding: '2px 0 4px' }}>
          {calls.map((call) => (
            <ToolCallRow key={call.callId} call={call} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 单条消息渲染：assistant 顺序为 思考过程 → 工具调用（折叠块）→ 回答正文，
 * 模型回答始终输出在工具调用下方。参考稿气泡：头像 + 白卡片圆角气泡 + meta 等宽小字。
 */
export function MessageBubble({ message }: { message: UiMessage }) {
  const isUser = message.role === 'user'
  if (isUser) {
    return (
      <div className="msg user">
        <div className="av">{USER_ICON}</div>
        <div className="bubble">{message.content}</div>
      </div>
    )
  }
  return (
    <div className="msg bot">
      <div className="av">{BOT_ICON}</div>
      <div className="body">
        <div className="meta">M-0 主脑{fmtMsgTime(message.ts) && <> · {fmtMsgTime(message.ts)}</>}</div>
        <div className="bubble">
          {message.reasoning && (
            <Collapse
              ghost
              size="small"
              items={[{
                key: 'reasoning',
                label: <Text type="secondary" style={{ fontSize: 12 }}>🧠 思考过程</Text>,
                children: (
                  <Text type="secondary" style={{ fontSize: 12, whiteSpace: 'pre-wrap' }}>
                    {message.reasoning}
                  </Text>
                ),
              }]}
            />
          )}
          {message.toolCalls.length > 0 && <ToolCallsBlock calls={message.toolCalls} />}
          {message.content ? (
            <div className="markdown-body">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
            </div>
          ) : (
            message.streaming && (
              <div className="think" aria-label="思考中">
                <span /><span /><span />
              </div>
            )
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * 完整消息流（含执行过程块的插入位置：当前轮最后一条 assistant 消息之前（过程 → 结果）；
 * 还没有回复时追加在末尾）。ChatPage 与历史回放页共用。
 * compactNotice 非空时在消息流底部显示一条细小的系统提示行（上下文压缩状态）。
 */
export function ConversationList({
  messages, plan, agents, taskStatus, compactNotice,
}: {
  messages: UiMessage[]
  plan: PlanUi | null
  agents: AgentUi[]
  taskStatus: TaskUiStatus
  compactNotice?: { phase: string; note: string } | null
}) {
  if (messages.length === 0) return null

  let processAnchor = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      processAnchor = i
      break
    }
    if (messages[i].role === 'user') break
  }

  return (
    <>
      {messages.map((message, index) => (
        <Fragment key={message.id}>
          {index === processAnchor && (
            <ProcessPanel plan={plan} agents={agents} taskStatus={taskStatus} />
          )}
          <MessageBubble message={message} />
        </Fragment>
      ))}
      {processAnchor === messages.length && messages.length > 0 && (
        <ProcessPanel plan={plan} agents={agents} taskStatus={taskStatus} />
      )}
      {compactNotice && (
        <div
          style={{
            textAlign: 'center', padding: '2px 0 10px', fontSize: 12,
            color: 'var(--acc)', opacity: 0.75, fontFamily: 'var(--font-mono)',
          }}
        >
          {compactNotice.note}
        </div>
      )}
    </>
  )
}
