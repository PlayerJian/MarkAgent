import React from 'react'
import ReactDOM from 'react-dom/client'
import { ConfigProvider, App as AntApp, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
// 自托管字体（npm 包内 woff2，构建时打进产物，无外部网络依赖）
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import App from './App'
import './index.css'
import { registerSW } from 'virtual:pwa-register'

// PWA：新版本检测到即更新（skipWaiting + clientsClaim），下次刷新生效
registerSW({ immediate: true })

dayjs.locale('zh-cn')

// 设计语言：方向B AI-Native 极简光感（ui-sample-2b-light.html）
// 米白底 + 中性色 + AI 紫单强调 + 极简 chrome + 内容优先
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        algorithm: theme.defaultAlgorithm,
        token: {
          colorPrimary: '#6366f1',
          colorInfo: '#6366f1',
          colorSuccess: '#10b981',
          colorWarning: '#f59e0b',
          colorError: '#ef4444',
          colorLink: '#6366f1',
          colorBgLayout: '#f6f7f9',
          colorBgContainer: '#ffffff',
          colorBgBase: '#ffffff',
          colorTextBase: '#13151a',
          colorText: '#13151a',
          colorTextSecondary: '#5f646e',
          colorTextTertiary: '#9aa0aa',
          colorBorder: '#e7e9ee',
          colorBorderSecondary: '#d9dce3',
          borderRadius: 8,
          borderRadiusLG: 12,
          borderRadiusSM: 6,
          controlHeight: 32,
          boxShadow: '0 1px 2px rgba(16,24,40,.04)',
          boxShadowSecondary: '0 4px 16px rgba(16,24,40,.08)',
          fontFamily:
            "'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif",
          fontFamilyCode: "'IBM Plex Mono', 'SF Mono', Consolas, monospace",
        },
        components: {
          Layout: {
            headerBg: '#ffffff',
            siderBg: '#ffffff',
            bodyBg: '#f6f7f9',
            headerHeight: 53,
          },
          Menu: {
            itemBg: 'transparent',
            itemColor: '#5f646e',
            itemSelectedBg: '#eef0fe',
            itemSelectedColor: '#4f46e5',
            itemHoverBg: '#f1f2f6',
            itemHoverColor: '#13151a',
            itemBorderRadius: 8,
            activeBarBorderWidth: 0,
          },
          Card: {
            colorBgContainer: '#ffffff',
            colorBorderSecondary: '#e7e9ee',
            headerBg: '#ffffff',
          },
          Table: {
            colorBgContainer: '#ffffff',
            headerBg: '#fafbfc',
            headerColor: '#9aa0aa',
            borderColor: '#e7e9ee',
            rowHoverBg: '#fafbfc',
          },
          Modal: {
            contentBg: '#ffffff',
            headerBg: '#ffffff',
            borderRadiusLG: 16,
          },
          Drawer: {
            colorBgElevated: '#ffffff',
          },
          Input: {
            colorBgContainer: '#ffffff',
            colorBorder: '#d9dce3',
            activeShadow: '0 0 0 2px rgba(99,102,241,.12)',
          },
          Select: {
            colorBgContainer: '#ffffff',
            colorBgElevated: '#ffffff',
          },
          Tabs: {
            inkBarColor: '#6366f1',
            itemSelectedColor: '#4f46e5',
          },
          Tag: {
            defaultBg: '#f1f2f6',
            defaultColor: '#5f646e',
          },
          Tooltip: {
            colorBgSpotlight: '#13151a',
          },
        },
      }}
    >
      <AntApp>
        <App />
      </AntApp>
    </ConfigProvider>
  </React.StrictMode>,
)
