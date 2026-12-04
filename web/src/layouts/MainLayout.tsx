import { useEffect, useState } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Dropdown } from 'antd'
import {
  ApiOutlined,
  CommentOutlined,
  DatabaseOutlined,
  FolderOutlined,
  LogoutOutlined,
  SettingOutlined,
  ToolOutlined,
  UnorderedListOutlined,
} from '@ant-design/icons'
import { useAuthStore } from '../stores/authStore'
import { setToken, get } from '../api/client'
import { useChatStore } from '../stores/chatStore'
import SessionListPanel from '../components/SessionListPanel'
import TeamPanel from '../components/TeamPanel'
import AskDialog from '../components/AskDialog'
import CameraCaptureDialog from '../camera/CameraCaptureDialog'

/** 参考稿 stroke 风格图标（与 ui-sample-2b-light.html 一致） */
const ICONS: Record<string, JSX.Element> = {
  chat: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" /></svg>
  ),
  memory: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" /><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3" /></svg>
  ),
  skills: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" /><path d="M20 3v4" /><path d="M22 5h-4" /></svg>
  ),
  mcp: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 22v-5" /><path d="M9 8V2" /><path d="M15 8V2" /><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" /></svg>
  ),
  docs: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" /></svg>
  ),
  settings: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 7h-9" /><path d="M14 17H5" /><circle cx="17" cy="17" r="3" /><circle cx="7" cy="7" r="3" /></svg>
  ),
  bot: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" /></svg>
  ),
  user: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" /></svg>
  ),
}

const menuItems = [
  { key: '/', icon: 'chat', label: '对话' },
  { key: '/memory', icon: 'memory', label: '记忆' },
  { key: '/skills', icon: 'skills', label: '技能' },
  { key: '/mcp', icon: 'mcp', label: 'MCP' },
  { key: '/docs', icon: 'docs', label: '文档库' },
  { key: '/settings', icon: 'settings', label: '设置' },
]

/** 移动端底部导航：设置入口收进顶栏用户菜单；移动端无侧边栏历史面板，保留任务记录入口 */
const mobileItems = [
  ...menuItems.filter((m) => m.key !== '/settings').map((m) => ({ ...m, antd: m.key === '/' ? CommentOutlined : m.key === '/memory' ? DatabaseOutlined : m.key === '/skills' ? ToolOutlined : m.key === '/mcp' ? ApiOutlined : FolderOutlined })),
  { key: '/tasks', antd: UnorderedListOutlined, label: '任务' },
]

/** 路由 → 顶栏标题/面包屑（参考稿 topbar 结构） */
const TITLES: Record<string, string> = {
  '/': '对话',
  '/memory': '记忆库',
  '/skills': '技能',
  '/mcp': 'MCP 连接',
  '/docs': '文档库',
  '/tasks': '任务记录',
  '/settings': '设置',
}
const CRUMBS: Record<string, string> = {
  '/': '/ 主脑会话',
  '/memory': '/ 长期记忆',
  '/skills': '/ 技能列表',
  '/mcp': '/ 工具连接',
  '/docs': '/ 文档索引',
  '/tasks': '/ 执行记录',
  '/settings': '/ 系统配置',
}

interface ContextUsage {
  usedTokens: number
  budget: number
  percent: number
  windowSize: number
  lastCompactionAt: string | null
}

export default function MainLayout() {
  const navigate = useNavigate()
  const location = useLocation()
  const { user, logout } = useAuthStore()
  const sessionId = useChatStore((s) => s.sessionId)
  const taskStatus = useChatStore((s) => s.taskStatus)
  const [contextPct, setContextPct] = useState<number | null>(null)

  // /chat/:sessionId 属于「对话」分区
  const navKeys = [...menuItems.map((m) => m.key), '/tasks']
  const selectedKey = navKeys
    .filter((k) =>
      k === '/' ? location.pathname === '/' || location.pathname.startsWith('/chat') : location.pathname.startsWith(k))
    .sort((a, b) => b.length - a.length)[0] ?? '/'

  const routeKey = (location.pathname === '/' || location.pathname.startsWith('/chat')) ? '/' : selectedKey

  /** 当前会话上下文用量 → 侧边栏「算力负载」进度条 + 右栏「记忆占用」统计 */
  useEffect(() => {
    if (!sessionId) {
      setContextPct(null)
      return
    }
    let cancelled = false
    get<ContextUsage>(`/sessions/${sessionId}/context`)
      .then((u) => {
        if (!cancelled) setContextPct(Math.round(u.percent * 10000) / 100)
      })
      .catch(() => {
        if (!cancelled) setContextPct(null)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  return (
    <div className="app-shell">
      {/* 桌面侧边栏：Logo + 导航 + 历史会话面板 + 底部状态 */}
      <aside className="sidebar">
        <div className="logo">
          <svg className="logo-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8" /><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M2 14h2" /><path d="M20 14h2" /><path d="M15 13v2" /><path d="M9 13v2" /></svg>
          <div>
            <div className="logo-name">MarkAgent</div>
            <div className="logo-sub">AI 主脑工作台</div>
          </div>
        </div>
        <nav className="nav" aria-label="主导航">
          {menuItems.map((m) => (
            <button
              key={m.key}
              className={`mi${selectedKey === m.key ? ' active' : ''}`}
              onClick={() => navigate(m.key)}
            >
              {ICONS[m.icon]}
              <span>{m.label}</span>
              <b className="sel">▶</b>
            </button>
          ))}
        </nav>
        <SessionListPanel />
        <div className="side-foot">
          <div className="energy">
            <b>算力负载</b>
            <div className="bar">
              <i style={{ width: `${contextPct ?? 0}%` }} />
            </div>
            <span>{contextPct != null ? `${contextPct}%` : '--'}</span>
          </div>
          <div className="ver">VER 2.0.0 · BUILD 1203</div>
        </div>
      </aside>

      {/* 主区：顶栏 + 内容 */}
      <main className="main">
        <header className="topbar">
          <div className="t-left">
            <b className="t-title">{TITLES[routeKey] ?? '对话'}</b>
            <span className="t-crumb">{CRUMBS[routeKey] ?? '/ 主脑会话'}</span>
          </div>
          <div className="t-right">
            {taskStatus === 'running' && (
              <span className="t-chip"><span className="dot on" />执行中</span>
            )}
            {taskStatus === 'paused' && (
              <span className="t-chip warn"><span className="dot wait" />已暂停</span>
            )}
            {(taskStatus === 'idle' || taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled') && (
              <span className="t-chip"><span className="dot on" />已连接</span>
            )}
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'settings', icon: <SettingOutlined />, label: '设置' },
                  { key: 'logout', icon: <LogoutOutlined />, label: '退出登录', danger: true },
                ],
                onClick: ({ key }) => {
                  if (key === 'settings') {
                    navigate('/settings')
                  } else if (key === 'logout') {
                    setToken(null)
                    logout()
                    navigate('/login')
                  }
                },
              }}
            >
              <button className="userchip" aria-label="用户菜单">
                {ICONS.user}
                <span>{user?.displayName ?? user?.username ?? '用户'}</span>
                <b>▾</b>
              </button>
            </Dropdown>
          </div>
        </header>
        <div className="content-area">
          <Outlet />
        </div>
      </main>

      {/* 右侧队伍面板：主脑 + 智能体进度 + 统计 + 公告 */}
      <aside className="team">
        <TeamPanel contextPct={contextPct} />
      </aside>

      {/* 移动端底部导航（<768px） */}
      <div className="mobile-nav mobile-only">
        {mobileItems.map((m) => {
          const IconCmp = m.antd
          return (
            <button
              key={m.key}
              className={`mobile-nav-item${selectedKey === m.key ? ' active' : ''}`}
              onClick={() => navigate(m.key)}
            >
              <IconCmp />
              <span>{m.label}</span>
            </button>
          )
        })}
      </div>

      {/* 人工审批弹框：全局挂载，任务后台运行时切页仍可见 */}
      <AskDialog />
      {/* 摄像头采集弹框：全局挂载（camera_see 工具），任务后台运行时切页仍可见 */}
      <CameraCaptureDialog />
    </div>
  )
}
