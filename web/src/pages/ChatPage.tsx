import { useEffect, useRef, useState } from 'react'
import {
  Alert, Badge, Button, Empty, Select, Space, Spin, Tag, Tooltip, Typography, Upload, message,
} from 'antd'
import {
  ArrowDownOutlined, CaretRightOutlined, PauseOutlined, PaperClipOutlined, PlusOutlined, StopOutlined,
} from '@ant-design/icons'
import { useNavigate, useParams } from 'react-router-dom'
import { useChatStore } from '../stores/chatStore'
import { ConversationList, STATUS_BADGE } from '../components/ConversationView'
import { get, upload } from '../api/client'

const { Text } = Typography

interface LibraryItem {
  id: string
  name: string
}

/** 对话工作台：模型选择 + 流式消息 + 任务控制（pause/resume/stop），居中 AI-Native 布局 */
export default function ChatPage() {
  const { sessionId: paramSessionId } = useParams()
  const navigate = useNavigate()
  const messages = useChatStore((s) => s.messages)
  const taskStatus = useChatStore((s) => s.taskStatus)
  const model = useChatStore((s) => s.model)
  const planning = useChatStore((s) => s.planning)
  const thinking = useChatStore((s) => s.thinking)
  const plan = useChatStore((s) => s.plan)
  const agents = useChatStore((s) => s.agents)
  const error = useChatStore((s) => s.error)
  const compactNotice = useChatStore((s) => s.compactNotice)
  const send = useChatStore((s) => s.send)
  const setModel = useChatStore((s) => s.setModel)
  const setPlanning = useChatStore((s) => s.setPlanning)
  const setThinking = useChatStore((s) => s.setThinking)
  const pauseTask = useChatStore((s) => s.pauseTask)
  const resumeTask = useChatStore((s) => s.resumeTask)
  const stopTask = useChatStore((s) => s.stopTask)
  const reset = useChatStore((s) => s.reset)
  const sessionLoading = useChatStore((s) => s.sessionLoading)
  const loadSession = useChatStore((s) => s.loadSession)

  // /chat/:sessionId 历史会话：store 中不是该会话时拉取记录加载进工作台（续聊由服务端按 sessionId 继承上下文）。
  // / 路由不自动清空：保留全局状态，与既有「切页再回来对话还在」的导航行为一致。
  useEffect(() => {
    if (paramSessionId && useChatStore.getState().sessionId !== paramSessionId) {
      loadSession(paramSessionId)
    }
  }, [paramSessionId, loadSession])

  const [input, setInput] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  /** 是否粘底跟随：用户上翻查看历史后置 false，回到底部（或发新消息）后恢复 */
  const stickRef = useRef(true)
  const [showJump, setShowJump] = useState(false)

  // 文档检索来源（库 / 单文件，二选一互斥；会话级绑定由服务端跨轮次继承）
  const docSource = useChatStore((s) => s.docSource)
  const setDocSource = useChatStore((s) => s.setDocSource)
  const [libraries, setLibraries] = useState<LibraryItem[]>([])
  const [uploading, setUploading] = useState(false)
  const [messageApi, contextHolder] = message.useMessage()

  // 状态栏时钟
  const [clock, setClock] = useState('')
  useEffect(() => {
    const p = (n: number) => String(n).padStart(2, '0')
    const tick = () => {
      const d = new Date()
      setClock(`${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`)
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    get<LibraryItem[]>('/docs/libraries')
      .then((list) => setLibraries(list))
      .catch(() => { /* 401 由 client 统一处理 */ })
  }, [])

  const scrollToBottom = () => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }

  // 新内容到达时仅在粘底状态下跟随。直接设 scrollTop（瞬时）而不是 scrollIntoView(smooth)：
  // 后者会滚动所有可滚动祖先（外层 Content），且 streaming 高频事件会不断打断/重启动画，
  // 造成视图抖动并持续抢占用户滚动
  useEffect(() => {
    if (stickRef.current) scrollToBottom()
  }, [messages, plan, agents])

  const onListScroll = () => {
    const el = listRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const stick = dist < 80
    stickRef.current = stick
    setShowJump(!stick)
  }

  const badge = STATUS_BADGE[taskStatus]

  const onSend = async () => {
    const goal = input.trim()
    if (!goal) return
    setInput('')
    // 发新消息：回到粘底跟随，立即滚到新消息处
    stickRef.current = true
    setShowJump(false)
    try {
      await send(goal)
    } catch {
      /* 错误已在 store.error 展示 */
    }
  }

  /** 单文件上传 → 临时上传 ID（发起任务时经 source.uploadId 引用） */
  const onFileUpload = async (file: File) => {
    setUploading(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await upload<{ uploadId: string; fileName: string }>('/docs/temp-uploads', form)
      setDocSource({ kind: 'file', uploadId: res.uploadId, fileName: res.fileName })
      messageApi.success(`已上传 ${res.fileName}，发送提问时即绑定该文档`)
    } catch (e) {
      messageApi.error(e instanceof Error ? e.message : '上传失败')
    } finally {
      setUploading(false)
    }
  }

  /** 检索范围标签（当前绑定 + 清除） */
  const sourceLabel = (() => {
    if (docSource.kind === 'library' && docSource.libraryId) {
      return `文档库:${docSource.libraryName ?? docSource.libraryId}`
    }
    if (docSource.kind === 'file' && docSource.uploadId) {
      return `文件:${docSource.fileName ?? docSource.uploadId}`
    }
    return null
  })()
  const sourceTag = sourceLabel && (
    <Tag
      closable
      color="blue"
      onClose={() => setDocSource({ kind: 'none' })}
      style={{ marginInlineEnd: 0 }}
    >
      {sourceLabel}
    </Tag>
  )

  const agentsWorking = agents.filter((a) => !a.done).length

  return (
    <div className="chat-col" style={{ height: '100%' }}>
      {/* 工具栏：模型 + 思考/规划 + 任务控制 + 新对话 */}
      <div className="chat-toolbar">
        <Select
          value={model}
          onChange={setModel}
          style={{ width: 190 }}
          disabled={taskStatus === 'running'}
          options={[
            { value: 'deepseek-flash', label: 'deepseek-flash（极速）' },
            { value: 'deepseek-pro', label: 'deepseek-pro（旗舰）' },
          ]}
        />
        <Tooltip title="开启后模型先输出思考过程再作答（速度慢、消耗大，适合数学/逻辑/深度分析）">
          <Space size={4}>
            <Text type="secondary">思考</Text>
            <Badge dot={thinking} color="purple">
              <Button
                size="small"
                type={thinking ? 'primary' : 'default'}
                onClick={() => setThinking(!thinking)}
                disabled={taskStatus === 'running'}
              >
                {thinking ? '开启' : '关闭'}
              </Button>
            </Badge>
          </Space>
        </Tooltip>
        <Tooltip title="复杂任务先规划再执行">
          <Space size={4}>
            <Text type="secondary">规划</Text>
            <Badge dot={planning === 'auto'} color="blue">
              <Button
                size="small"
                type={planning === 'auto' ? 'primary' : 'default'}
                onClick={() => setPlanning(planning === 'auto' ? 'off' : 'auto')}
              >
                {planning === 'auto' ? '自动' : '关闭'}
              </Button>
            </Badge>
          </Space>
        </Tooltip>
        {taskStatus !== 'idle' && (
          <Space size={8}>
            <Badge status={badge.status} text={badge.text} />
            {taskStatus === 'running' && (
              <Button size="small" icon={<PauseOutlined />} onClick={pauseTask}>暂停</Button>
            )}
            {taskStatus === 'paused' && (
              <Button size="small" type="primary" icon={<CaretRightOutlined />} onClick={resumeTask}>继续</Button>
            )}
            {(taskStatus === 'running' || taskStatus === 'paused') && (
              <Button size="small" danger icon={<StopOutlined />} onClick={stopTask}>停止</Button>
            )}
          </Space>
        )}
        <div style={{ flex: 1 }} />
        {messages.length > 0 && (
          <Button
            size="small"
            icon={<PlusOutlined />}
            onClick={() => {
              reset()
              navigate('/')
            }}
          >
            新对话
          </Button>
        )}
      </div>

      {error && (
        <Alert type="error" showIcon closable message={error} style={{ marginBottom: 8 }} />
      )}

      {/* 消息流（内部滚动；用户上翻时暂停跟随，右下角出现回到底部按钮） */}
      <div className="chat-scroll" ref={listRef} onScroll={onListScroll}>
        <div className="chat-inner">
          <div className="sysline">会话已建立 · 输入指令开始派发任务</div>
          {sessionLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 80 }}>
              <Spin />
            </div>
          ) : messages.length === 0 ? (
            <Empty
              style={{ marginTop: 80 }}
              description={<Text type="secondary">向 MarkAgent 描述你的任务，例如：「调研 AgentScope 与 Spring AI 的集成方式并给出对比报告」</Text>}
            />
          ) : (
            <ConversationList messages={messages} plan={plan} agents={agents} taskStatus={taskStatus} compactNotice={compactNotice} />
          )}
        </div>
        {showJump && (
          <Button
            size="small"
            shape="circle"
            icon={<ArrowDownOutlined />}
            title="回到底部"
            style={{ position: 'sticky', right: 16, bottom: 12, float: 'right', boxShadow: '0 2px 8px rgba(0,0,0,0.15)' }}
            onClick={() => {
              stickRef.current = true
              setShowJump(false)
              scrollToBottom()
            }}
          />
        )}
      </div>

      {/* 输入区 */}
      <div className="inputbox">
        {contextHolder}
        <label className="ib-label" htmlFor="chat-input">指令输入 INPUT</label>
        <textarea
          id="chat-input"
          rows={2}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="输入你的指令…"
          aria-label="指令输入"
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              onSend()
            }
          }}
        />
        <div className="ib-row">
          {/* 检索范围：文档库 / 上传文件 二选一互斥；无则普通任务（胶囊 chip 组） */}
          <div className="src-switch">
            <button
              className={`src-opt${docSource.kind === 'none' ? ' active' : ''}`}
              disabled={taskStatus === 'running'}
              onClick={() => setDocSource({ kind: 'none' })}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /></svg>
              普通问答
            </button>
            <button
              className={`src-opt${docSource.kind === 'library' ? ' active' : ''}`}
              disabled={taskStatus === 'running'}
              onClick={() => setDocSource({ kind: 'library' })}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
              文档库
            </button>
            <button
              className={`src-opt${docSource.kind === 'file' ? ' active' : ''}`}
              disabled={taskStatus === 'running'}
              onClick={() => setDocSource({ kind: 'file' })}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" /></svg>
              上传文件
            </button>
          </div>
          {docSource.kind === 'library' && (
            <Select
              size="small"
              placeholder="选择文档库"
              style={{ minWidth: 160 }}
              value={docSource.libraryId}
              disabled={taskStatus === 'running'}
              onChange={(id, opt) => {
                const item = Array.isArray(opt) ? opt[0] : opt
                setDocSource({
                  kind: 'library',
                  libraryId: id,
                  libraryName: (item as { label?: unknown } | undefined)?.label as string | undefined,
                })
              }}
              options={libraries.map((l) => ({ value: l.id, label: l.name }))}
            />
          )}
          {docSource.kind === 'file' && (
            <Upload
              showUploadList={false}
              accept=".txt,.md,.csv,.json,.pdf,.docx,.xlsx,.pptx"
              disabled={taskStatus === 'running' || uploading}
              customRequest={({ file, onSuccess, onError }) => {
                onFileUpload(file as File)
                  .then(() => onSuccess?.(null))
                  .catch((e) => onError?.(e as Error))
              }}
            >
              <Button size="small" className="src-opt" icon={<PaperClipOutlined />} loading={uploading}
                disabled={taskStatus === 'running'}>
                选择文件
              </Button>
            </Upload>
          )}
          {sourceTag}
          <span className="spacer" />
          <span className="ib-hint">CTRL+ENTER 发送 · 选库/传文件后自动沿用检索范围</span>
          <Button type="primary" onClick={onSend} loading={taskStatus === 'running'} disabled={!input.trim()}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: 6, verticalAlign: '-2px' }}><path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" /><path d="m21.854 2.147-10.94 10.939" /></svg>
            发送
          </Button>
        </div>
      </div>

      {/* 状态栏 */}
      <div className="statusbar">
        <span>
          <span className={`dot ${taskStatus === 'paused' ? 'wait' : 'on'}`} />
          {taskStatus === 'running' ? '执行中' : taskStatus === 'paused' ? '已暂停' : '在线'}
        </span>
        {agents.length > 0 && <span>队员 {agents.filter((a) => a.done).length}/{agents.length} 完成</span>}
        {agentsWorking > 0 && <span>{agentsWorking} 工作中</span>}
        <span>模型 {model}</span>
        <span className="spacer" />
        <span id="clock">{clock}</span>
      </div>
    </div>
  )
}
