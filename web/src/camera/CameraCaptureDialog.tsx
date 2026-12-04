/**
 * 摄像头采集弹框：camera_see 工具广播 CAMERA_CAPTURE 事件入列后弹出。
 * 流程：getUserMedia 打开摄像头（后置优先，不支持回退默认）→ 预览 + 5 秒倒计时
 * （可点「立即拍摄」跳过）→ canvas 连拍 frameCount 张 JPEG 逐帧 POST
 * /tasks/{taskId}/camera/{callId}/frames → 全部投递后关摄像头、本地出列。
 * 三条收尾路（都会唤醒服务端阻塞的 camera_see 工具线程，任务不会悬挂）：
 * 1. 连拍完成：全部帧投递后本地 dismiss（服务端收齐帧自动继续视觉分析）；
 * 2. 关闭弹框（右上角 × / 点遮罩 / Esc）：POST .../decline，不视为采集成功、操作中止；
 * 3. 授权失败/无摄像头：同样走 decline，展示失败原因后自动关闭。
 * 服务端广播 CAMERA_CAPTURE_END 或任务终态（PAUSED/DONE/ERROR）出列时弹框无条件关闭。
 * 挂在 MainLayout：任务后台运行期间切到其他页面弹框仍然可见。
 */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal, Space, Tag, Typography } from 'antd'
import { CameraOutlined } from '@ant-design/icons'
import { useChatStore } from '../stores/chatStore'
import { post } from '../api/client'

const { Paragraph, Text } = Typography

/** 自动拍摄倒计时（秒）：用户摆放物品的时间窗口，可点「立即拍摄」跳过。
 *  语音唤起场景用户可能不在电脑前（要先拿东西再对准摄像头），留 8 秒更从容。 */
const COUNTDOWN_SECONDS = 8
/** 画面长边上限（px）：控制单帧体积，视觉模型 960px 已足够辨认细节 */
const MAX_WIDTH = 960

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 打开摄像头：展示物品优先后置（手机背面）摄像头，不支持时回退浏览器默认设备 */
async function openCamera(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    })
  } catch {
    return await navigator.mediaDevices.getUserMedia({ video: true, audio: false })
  }
}

/** 等视频流真正出画面（立即拍摄时避免抓到黑帧）；3 秒兜底超时 */
function waitReady(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('loadeddata', done)
      video.removeEventListener('playing', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, 3000)
    video.addEventListener('loadeddata', done)
    video.addEventListener('playing', done)
  })
}

/** 从视频画面抓一帧 JPEG（长边压到 MAX_WIDTH，质量 0.85） */
function captureFrame(video: HTMLVideoElement): string {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, MAX_WIDTH / (video.videoWidth || MAX_WIDTH))
  canvas.width = Math.max(1, Math.round((video.videoWidth || MAX_WIDTH) * scale))
  canvas.height = Math.max(1, Math.round((video.videoHeight || 720) * scale))
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.85)
}

export default function CameraCaptureDialog() {
  const pendingCaptures = useChatStore((s) => s.pendingCaptures)
  const taskId = useChatStore((s) => s.taskId)
  const declineCamera = useChatStore((s) => s.declineCamera)
  const dismissCamera = useChatStore((s) => s.dismissCamera)

  const capture = pendingCaptures[0] ?? null

  const [phase, setPhase] = useState<'opening' | 'ready' | 'error'>('opening')
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS)
  const [progress, setProgress] = useState(0)
  const [started, setStarted] = useState(false)
  const [error, setError] = useState('')

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const busyRef = useRef(false)
  const skipRef = useRef<(() => void) | null>(null)

  /** 无条件关摄像头（弹框所有收尾路径共用） */
  const closeCamera = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  /** 打开摄像头：capture 变化（新请求/出列）时执行；出列（服务端收尾/终态）时关闭 */
  useEffect(() => {
    if (!capture) {
      closeCamera()
      setPhase('opening')
      setProgress(0)
      setStarted(false)
      setError('')
      skipRef.current = null
      return
    }
    setPhase('opening')
    setProgress(0)
    setStarted(false)
    setError('')
    openCamera()
      .then((stream) => {
        if (pendingCaptures[0]?.callId !== capture.callId) {
          // 采集已被出列（服务端收尾/任务终态）：立即停流
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        streamRef.current = stream
        const video = videoRef.current
        if (video && video.srcObject !== stream) {
          video.srcObject = stream
          video.play().catch(() => {})
        }
        setPhase('ready')
      })
      .catch(() => {
        if (pendingCaptures[0]?.callId !== capture.callId) return
        // 未授权/无摄像头：弹框停留 2.5 秒展示失败原因，再走 decline 唤醒服务端工具线程
        setError('无法访问摄像头：未授权或没有可用摄像头设备')
        setPhase('error')
        setTimeout(() => {
          closeCamera()
          declineCamera(capture.callId)
        }, 2500)
      })
    return () => {
      // 请求切换/弹框关闭时停流（摄像头指示灯必须灭）
      closeCamera()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capture?.callId])

  /** 倒计时与连拍：phase=ready 时启动 5 秒自动拍摄，可点「立即拍摄」跳过 */
  useEffect(() => {
    if (phase !== 'ready' || !capture || !taskId) return
    let cancelled = false
    const timer = setTimeout(() => {
      void run()
    }, COUNTDOWN_SECONDS * 1000)
    skipRef.current = () => {
      clearTimeout(timer)
      void run()
    }

    const run = async () => {
      if (cancelled || busyRef.current) return
      busyRef.current = true
      setStarted(true)
      const video = videoRef.current
      try {
        if (!video) return
        await waitReady(video)
        for (let i = 0; i < capture.frameCount; i++) {
          if (cancelled) return
          const image = captureFrame(video)
          try {
            await post(`/tasks/${taskId}/camera/${capture.callId}/frames`, { image })
            setProgress(i + 1)
          } catch {
            // 400（服务端已收尾）或网络失败：停止后续帧，服务端按取消/超时收尾
            break
          }
          if (i < capture.frameCount - 1) await sleep(capture.intervalMs)
        }
      } finally {
        busyRef.current = false
      }
      if (!cancelled) {
        // 全部投递后本地出列；服务端收齐帧继续视觉分析，CAMERA_CAPTURE_END 是幂等去重
        closeCamera()
        dismissCamera(capture.callId)
      }
    }
    return () => {
      cancelled = true
      skipRef.current = null
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, capture?.callId, taskId, dismissCamera])

  /** 倒计时展示（仅 ready 且未开拍时） */
  useEffect(() => {
    if (phase !== 'ready' || started) return
    setCountdown(COUNTDOWN_SECONDS)
    let left = COUNTDOWN_SECONDS
    const t = setInterval(() => {
      left -= 1
      if (left <= 0) clearInterval(t)
      else setCountdown(left)
    }, 1000)
    return () => clearInterval(t)
  }, [phase, started, capture?.callId])

  /** 用户主动关闭（× / 遮罩 / Esc）：停流 + decline 中止采集 */
  const closeByUser = () => {
    if (!capture) return
    closeCamera()
    declineCamera(capture.callId)
  }

  return (
    <Modal
      open={!!capture}
      title={
        <Space>
          <CameraOutlined />
          智能体想看看画面
        </Space>
      }
      footer={null}
      onCancel={closeByUser}
      maskClosable
      keyboard
      centered
      width={560}
    >
      {capture && (
        <div>
          <Paragraph style={{ marginBottom: 10 }}>「{capture.question}」</Paragraph>
          {phase === 'error' ? (
            <Paragraph type="danger" style={{ marginBottom: 4 }}>{error}</Paragraph>
          ) : (
            <>
              <video
                ref={(el) => {
                  videoRef.current = el
                  if (el && streamRef.current && el.srcObject !== streamRef.current) {
                    el.srcObject = streamRef.current
                    el.play().catch(() => {})
                  }
                }}
                autoPlay
                muted
                playsInline
                style={{ width: '100%', borderRadius: 8, background: '#000', maxHeight: 320 }}
              />
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                {started || progress > 0 ? (
                  <Tag color="blue" style={{ marginInlineEnd: 0, fontFamily: 'var(--font-mono)' }}>
                    拍摄中 {progress}/{capture.frameCount}
                  </Tag>
                ) : (
                  <>
                    <Text type="secondary" style={{ fontFamily: 'var(--font-mono)' }}>
                      {countdown} 秒后自动拍摄
                    </Text>
                    <Button size="small" icon={<CameraOutlined />} onClick={() => skipRef.current?.()}>
                      立即拍摄
                    </Button>
                  </>
                )}
              </div>
            </>
          )}
          <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
            请把物品对准摄像头；连拍期间可转动/翻转物品展示不同角度。关闭弹框（× / 遮罩 / Esc）= 取消本次查看。
          </Paragraph>
        </div>
      )}
    </Modal>
  )
}
