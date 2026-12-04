/**
 * 全息机器人（three.js + GLB）：NOVA-01 形象（robot-web.glb，18 分件 PBR）
 * - 造型：NOVA-01 奶油白/蓝灰原质感 + 参考页同款灯光（PMREM RoomEnvironment + 半球/四向灯），
 *   关节 rig、表演动作与面屏表情系统均移植自参考实现 NOVA-01.html（D:\workspace\ds_workspace\1）
 * - 底座：高亮投影光环 + 体积全息雾云 + 上升星尘光点（全部 Additive，透明背景无 Bloom，
 *   沿用旧实现"发光贴图代替 Bloom"的方案，避免透明画布被后期处理染黑）
 * - 面屏：Canvas 动态表情经 shader 注入 part_16 面屏（在原面屏局部 UV 内重绘，外圈蓝灰框保留）
 * - 状态：idle=平静闭眼微笑+待机随机动作（idlePlay 开关由外部控制，唤醒/对话中关闭）；
 *   listening=前倾聆听睁眼；speaking=嘴随 PCM 包络开合+手势；working=思考脸；error=哀伤+红色调
 * - 外部控制：forwardRef 暴露 playAction（9 种表演）/ setExpression（12 种表情）/ blink
 */
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
// GLB 作为构建期资源打进 /assets/**（带内容哈希）：
// 走 public/ 时生产环境由 Spring 静态托管，/models/** 不在 SecurityConfig 放行名单 → 401 静默失败
import robotGlbUrl from './assets/nova-robot.glb?url'

export type BotMode = 'idle' | 'connecting' | 'listening' | 'speaking' | 'working' | 'error'

/** 肢体表演动作（NOVA-01 九套 + 挥手） */
export type BotAction =
  | 'dance' | 'sing' | 'wave'
  | 'kungfu' | 'play' | 'cool' | 'sad' | 'pain' | 'trick'

/** 面屏表情（与参考实现的 12 种一一对应） */
export type BotExpression =
  | 'happy' | 'angry' | 'sad' | 'surprised' | 'pain' | 'cool' | 'love' | 'sleepy'
  | 'singing' | 'determined' | 'playful' | 'calm'

export interface HoloCoreHandle {
  /** 触发一段肢体表演 */
  playAction(action: BotAction): void
  /** 临时覆盖面屏表情（数秒后回到状态自动表情） */
  setExpression(expr: BotExpression): void
  /** 手动眨眼一次 */
  blink(): void
}

interface Props {
  mode: BotMode
  /** 说话音频包络 0-1（真实 PCM 驱动嘴巴开合） */
  level?: number
  /** 待机随机动作开关：唤醒/对话中由外部置 false（唤醒后不做随机动作） */
  idlePlay?: boolean
  width?: number
  height?: number
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** 各状态的全息色调（只作用于底座光环/雾/星尘，机器人本体保持 NOVA 原质感） */
const MODE_TINT: Record<BotMode, THREE.Color> = {
  idle: new THREE.Color(1, 1, 1),
  connecting: new THREE.Color(0.72, 0.85, 1),
  listening: new THREE.Color(0.55, 1, 0.78),
  speaking: new THREE.Color(1, 1, 1),
  working: new THREE.Color(1, 0.75, 0.4),
  error: new THREE.Color(1, 0.45, 0.45),
}

/** 底座光环相对机器人的缩放（NOVA 机器人全高约 13.4 单位，光环直径 2.68，1.5 倍≈身高 1/3） */
const BASE_SCALE = 1.5

/** 模型整体缩放（参考实现常量：rig 关节坐标均按此缩放空间硬编码） */
const MODEL_SCALE = 4.2

/** 面屏表情键：公开 12 种 + 内部状态 3 种（listen/talk/thinking） */
type FaceKey = BotExpression | 'listen' | 'talk' | 'thinking'

const HoloCore = forwardRef<HoloCoreHandle, Props>(function HoloCore(
  { mode, level = 0, idlePlay = false, width = 140, height = 180 },
  ref,
) {
  const mountRef = useRef<HTMLDivElement>(null)
  const modeRef = useRef<BotMode>(mode)
  const levelRef = useRef(level)
  const idlePlayRef = useRef(idlePlay)
  modeRef.current = mode
  levelRef.current = level
  idlePlayRef.current = idlePlay

  /** 命令式 API（在 effect 里填充实际实现） */
  const apiRef = useRef<HoloCoreHandle | null>(null)
  /** 进行中的表演动作（外部触发或待机随机） */
  const actionRef = useRef<{ type: BotAction; start: number; until: number; auto: boolean } | null>(null)
  useImperativeHandle(
    ref,
    () => ({
      playAction: (a) => apiRef.current?.playAction(a),
      setExpression: (e) => apiRef.current?.setExpression(e),
      blink: () => apiRef.current?.blink(),
    }),
    [],
  )

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    let disposed = false

    // =========================================================================
    // 1. 场景 / 相机 / 渲染器（透明背景，无 Bloom：发光件用 Additive 自发光）
    // =========================================================================
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(width, height)
    renderer.setClearColor(0x000000, 0)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = 0.94
    mount.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.05, 120)
    const stage = new THREE.Group()
    scene.add(stage)

    /** 自适应取景：把 光环宽度 + 机器人高度 一起装进画布（加载后按实测包围盒调用） */
    const fitStage = (robotH: number) => {
      const dist = 3.0
      const halfH = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * dist
      const halfW = halfH * (width / height)
      const ringR = 1.34 * BASE_SCALE
      // 高度留 12% 余量：悬浮呼吸 + 特技起跳
      const contentTop = robotH * 1.12
      const contentBottom = -ringR * 0.85
      const s = Math.min(
        (halfW / (ringR + 0.06)) * 0.94,
        (halfH / ((contentTop - contentBottom) / 2)) * 0.96,
      )
      stage.scale.setScalar(s)
      const cy = ((contentTop + contentBottom) / 2) * s
      camera.position.set(0, cy, dist)
      camera.lookAt(0, cy, 0)
    }
    fitStage(6)

    // =========================================================================
    // 2. 灯光（参考实现同款：PMREM 环境 + 半球光 + 四向平行光）
    // =========================================================================
    const pmrem = new THREE.PMREMGenerator(renderer)
    const room = new RoomEnvironment()
    const envTex = pmrem.fromScene(room, 0.03).texture
    scene.environment = envTex
    scene.environmentIntensity = 0.42
    if (room.dispose) room.dispose()
    pmrem.dispose()

    scene.add(new THREE.HemisphereLight(0xffffff, 0xd1d8dd, 1.0))
    const keyLight = new THREE.DirectionalLight(0xfff7ec, 2.25)
    keyLight.position.set(3.6, 9.2, 4.6)
    scene.add(keyLight)
    const fillLight = new THREE.DirectionalLight(0xd2e7f4, 0.9)
    fillLight.position.set(-6.2, 4.2, 4.8)
    scene.add(fillLight)
    const rimLight = new THREE.DirectionalLight(0xffffff, 1.08)
    rimLight.position.set(-1.5, 6.5, -6.2)
    scene.add(rimLight)
    const frontFill = new THREE.DirectionalLight(0xffffff, 0.38)
    frontFill.position.set(0.4, 3.2, 8.5)
    scene.add(frontFill)

    // =========================================================================
    // 3. 脚底投影光环 + 体积全息雾云 + 上升星尘
    // =========================================================================
    const holoBaseGroup = new THREE.Group()
    holoBaseGroup.position.set(0, -0.02, 0)
    holoBaseGroup.scale.setScalar(BASE_SCALE)
    stage.add(holoBaseGroup)

    const floorRingMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uHover: { value: 0 },
        uTint: { value: new THREE.Color(1, 1, 1) },
      },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uHover;
        uniform vec3 uTint;
        varying vec2 vUv;

        void main() {
          vec2 p = (vUv - 0.5) * 2.0;
          float r = length(p);
          float a = atan(p.y, p.x);

          float coreRing = exp(-pow((r - 0.55) * 30.0, 2.0)) * 1.3;
          float coreHalo = exp(-pow((r - 0.55) * 6.5, 2.0)) * 0.36;
          float outerThin = exp(-pow((r - 0.74) * 52.0, 2.0)) * 0.5;
          float outerArc = exp(-pow((r - 0.66) * 38.0, 2.0)) *
            (0.25 + 0.75 * smoothstep(-0.1, 0.25, sin(a * 4.0 + uTime * (0.65 + uHover * 1.2))));
          float innerSeg = smoothstep(0.05, 0.35, sin(a * 16.0 - uTime * (1.0 + uHover * 1.5)));
          float innerRing = exp(-pow((r - 0.43) * 44.0, 2.0)) * (0.28 + 0.72 * innerSeg);
          float innerMist = smoothstep(0.55, 0.20, r) * 0.14;
          float outerFade = smoothstep(1.0, 0.80, r);

          float intensity = (coreRing + coreHalo + outerThin + outerArc + innerRing + innerMist) * (1.0 + uHover * 0.32);
          intensity *= outerFade;

          vec3 cyan = vec3(0.02, 0.88, 1.0);
          vec3 whiteCyan = vec3(0.82, 1.0, 1.0);
          vec3 col = mix(cyan, whiteCyan, clamp(coreRing * 0.55, 0.0, 1.0)) * uTint;
          gl_FragColor = vec4(col * intensity, clamp(intensity, 0.0, 1.0));
        }
      `,
    })
    const floorDisk = new THREE.Mesh(new THREE.PlaneGeometry(2.68, 2.68), floorRingMat)
    floorDisk.rotation.x = -Math.PI / 2
    floorDisk.renderOrder = 0
    holoBaseGroup.add(floorDisk)

    // 体积全息雾云贴图
    function createMistCloudTexture() {
      const c = document.createElement('canvas')
      c.width = 256
      c.height = 256
      const ctx = c.getContext('2d')
      if (!ctx) return new THREE.CanvasTexture(c)
      ctx.clearRect(0, 0, 256, 256)
      const blobs: [number, number, number, number][] = [
        [128, 136, 98, 0.28], [96, 118, 72, 0.22], [160, 122, 70, 0.2], [126, 98, 66, 0.18], [114, 152, 68, 0.18],
      ]
      blobs.forEach(([x, y, rad, alpha]) => {
        const g = ctx.createRadialGradient(x, y, 4, x, y, rad)
        g.addColorStop(0, `rgba(60, 238, 255, ${alpha})`)
        g.addColorStop(0.5, `rgba(12, 175, 225, ${alpha * 0.45})`)
        g.addColorStop(1, 'rgba(0, 120, 180, 0)')
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(x, y, rad, 0, Math.PI * 2)
        ctx.fill()
      })
      const tex = new THREE.CanvasTexture(c)
      tex.needsUpdate = true
      return tex
    }

    const mistTex = createMistCloudTexture()
    const mistSprites: THREE.Sprite[] = []
    for (let i = 0; i < 24; i++) {
      const ang = (i / 24) * Math.PI * 2 + (Math.random() - 0.5) * 0.25
      const rad = 0.36 + Math.random() * 0.44
      const sMat = new THREE.SpriteMaterial({
        map: mistTex,
        transparent: true,
        opacity: 0.24,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      })
      const sp = new THREE.Sprite(sMat)
      const baseScale = 0.52 + Math.random() * 0.42
      sp.scale.set(baseScale, baseScale * 0.85, 1)
      sp.position.set(Math.cos(ang) * rad, 0.08 + Math.random() * 0.38, Math.sin(ang) * rad)
      sp.userData = {
        ang,
        rad,
        baseScale,
        phase: Math.random() * Math.PI * 2,
        speed: 0.22 + Math.random() * 0.22,
      }
      sp.renderOrder = 0
      holoBaseGroup.add(sp)
      mistSprites.push(sp)
    }

    // 上升的青白星尘光点
    const SPARK_COUNT = 160
    const spPos = new Float32Array(SPARK_COUNT * 3)
    const spSeed = new Float32Array(SPARK_COUNT * 3)
    for (let i = 0; i < SPARK_COUNT; i++) {
      const ang = Math.random() * Math.PI * 2
      const rad = Math.random() < 0.72 ? 0.48 + Math.random() * 0.34 : 0.12 + Math.random() * 0.45
      spPos[i * 3] = Math.cos(ang) * rad
      spPos[i * 3 + 1] = Math.random() * 1.45
      spPos[i * 3 + 2] = Math.sin(ang) * rad
      spSeed[i * 3] = 0.14 + Math.random() * 0.34
      spSeed[i * 3 + 1] = Math.random() * Math.PI * 2
      spSeed[i * 3 + 2] = 0.55 + Math.random() * 1.45
    }
    const sparkGeo = new THREE.BufferGeometry()
    sparkGeo.setAttribute('position', new THREE.BufferAttribute(spPos, 3))
    sparkGeo.setAttribute('aSeed', new THREE.BufferAttribute(spSeed, 3))

    const sparkMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: Math.min(window.devicePixelRatio, 2) },
        uTint: { value: new THREE.Color(1, 1, 1) },
      },
      vertexShader: `
        attribute vec3 aSeed;
        uniform float uTime;
        uniform float uPixelRatio;
        varying float vAlpha;
        void main() {
          vec3 pos = position;
          float h = mod(pos.y + uTime * aSeed.x, 1.55);
          pos.y = h;
          pos.x += sin(uTime * 1.3 + aSeed.y) * 0.03;
          pos.z += cos(uTime * 1.1 + aSeed.y) * 0.03;
          vAlpha = smoothstep(0.0, 0.16, h) * smoothstep(1.55, 0.48, h);
          vec4 mv = modelViewMatrix * vec4(pos, 1.0);
          gl_PointSize = (15.0 * aSeed.z * uPixelRatio) / max(-mv.z, 0.5);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform vec3 uTint;
        varying float vAlpha;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float g = pow(smoothstep(0.5, 0.0, d), 2.4);
          gl_FragColor = vec4(vec3(0.75, 1.0, 1.0) * uTint * 0.95, g * vAlpha * 0.9);
        }
      `,
    })
    const sparkPoints = new THREE.Points(sparkGeo, sparkMat)
    sparkPoints.renderOrder = 1
    holoBaseGroup.add(sparkPoints)

    // =========================================================================
    // 4. 面屏表情（Canvas → 纹理 → shader 注入 part_16 面屏，移植自参考实现）
    // =========================================================================
    let faceCanvas: HTMLCanvasElement | null = null
    let faceCtx: CanvasRenderingContext2D | null = null
    let faceTexture: THREE.CanvasTexture | null = null

    const faceState = {
      expression: 'calm' as FaceKey,
      mouthOpen: 0.0,
      gazeX: 0,
      gazeY: 0,
      nextBlinkTime: 2.6,
      blinkProgress: -1,
    }

    interface FaceDrawOpts {
      mouthOpen?: number
      blink?: boolean
      gazeX?: number
      gazeY?: number
      time?: number
    }

    /** 面屏表情绘制（所有 12 种参考表情 + 内部 listen/talk/thinking，画布 1024x640） */
    function drawFaceExpression(key: FaceKey, opts: FaceDrawOpts = {}) {
      if (!faceCtx || !faceCanvas || !faceTexture) return
      const ctx = faceCtx
      const W = faceCanvas.width
      const H = faceCanvas.height
      const mo = clamp01(opts.mouthOpen ?? 0)
      const time = opts.time ?? 0
      const gx = (opts.gazeX ?? 0) * 26
      const gy = -(opts.gazeY ?? 0) * 18
      const blink = !!(opts.blink ?? false)
      ctx.clearRect(0, 0, W, H)

      const bg = ctx.createLinearGradient(0, 0, W, H)
      bg.addColorStop(0, '#40525c')
      bg.addColorStop(0.38, '#28363e')
      bg.addColorStop(1, '#172229')
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, W, H)

      const sheen = ctx.createRadialGradient(280, 120, 0, 280, 120, 620)
      sheen.addColorStop(0, 'rgba(190,225,235,.16)')
      sheen.addColorStop(0.5, 'rgba(190,225,235,.035)')
      sheen.addColorStop(1, 'rgba(190,225,235,0)')
      ctx.fillStyle = sheen
      ctx.fillRect(0, 0, W, H)

      const eyeY = 286
      const eyeLX = 380
      const eyeRX = 644
      const mouthX = 512
      const mouthY = 438
      const defaultColor = '#bdebf5'
      let color = defaultColor
      let shadow = 'rgba(129,220,238,.55)'
      if (key === 'angry') { color = '#ffb39f'; shadow = 'rgba(255,139,110,.5)' }
      else if (key === 'pain') { color = '#ffd0bd'; shadow = 'rgba(255,155,129,.5)' }
      else if (key === 'love') { color = '#ffbfd5'; shadow = 'rgba(255,150,190,.5)' }
      else if (key === 'sad') { color = '#a9dcef'; shadow = 'rgba(104,188,220,.45)' }
      else if (key === 'sleepy') { color = '#abd6e4'; shadow = 'rgba(110,180,200,.4)' }

      ctx.save()
      ctx.strokeStyle = color
      ctx.fillStyle = color
      ctx.lineWidth = 20
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.shadowColor = shadow
      ctx.shadowBlur = 24

      const stroke = (draw: (c: CanvasRenderingContext2D) => void, width = 20, useColor = color) => {
        ctx.save()
        ctx.strokeStyle = useColor
        ctx.lineWidth = width
        ctx.beginPath()
        draw(ctx)
        ctx.stroke()
        ctx.restore()
      }
      const fill = (draw: (c: CanvasRenderingContext2D) => void, useColor = color) => {
        ctx.save()
        ctx.fillStyle = useColor
        ctx.beginPath()
        draw(ctx)
        ctx.fill()
        ctx.restore()
      }
      const happyEye = (cx: number, cy = eyeY) => {
        stroke((c) => {
          c.moveTo(cx - 88, cy + 22)
          c.quadraticCurveTo(cx, cy - 82, cx + 88, cy + 22)
        }, 20)
      }
      const sadEye = (cx: number, cy = eyeY) => {
        stroke((c) => {
          c.moveTo(cx - 80, cy - 18)
          c.quadraticCurveTo(cx, cy + 44, cx + 80, cy - 18)
        }, 18)
      }
      const openEye = (cx: number, cy = eyeY, r = 39, px = 0, py = 0) => {
        ctx.save()
        ctx.fillStyle = 'rgba(190,236,246,.14)'
        ctx.strokeStyle = color
        ctx.lineWidth = 16
        ctx.shadowColor = shadow
        ctx.shadowBlur = 22
        ctx.beginPath()
        ctx.arc(cx, cy, r, 0, Math.PI * 2)
        ctx.stroke()
        ctx.fill()
        ctx.restore()
        fill((c) => c.arc(cx + px, cy + py, 10, 0, Math.PI * 2), '#f1fdff')
      }
      const brow = (x1: number, y1: number, x2: number, y2: number) => {
        stroke((c) => { c.moveTo(x1, y1); c.quadraticCurveTo((x1 + x2) / 2, (y1 + y2) / 2 - 10, x2, y2) }, 13)
      }
      const smile = (wide = 1, lift = 0) => {
        stroke((c) => {
          c.moveTo(mouthX - 68 * wide, mouthY - 10 + lift)
          c.quadraticCurveTo(mouthX, mouthY + 52 * wide + lift, mouthX + 68 * wide, mouthY - 10 + lift)
        }, 19)
      }
      const frown = (wide = 1) => {
        stroke((c) => {
          c.moveTo(mouthX - 62 * wide, mouthY + 24)
          c.quadraticCurveTo(mouthX, mouthY - 38 * wide, mouthX + 62 * wide, mouthY + 24)
        }, 19)
      }
      const openMouth = (rx: number, ry: number) => {
        fill((c) => c.ellipse(mouthX, mouthY + 16, rx, ry, 0, 0, Math.PI * 2), 'rgba(9,19,24,.92)')
        stroke((c) => c.ellipse(mouthX, mouthY + 16, rx, ry, 0, 0, Math.PI * 2), 13)
      }
      const blush = (cx: number, cy: number) => {
        ctx.save()
        ctx.fillStyle = 'rgba(255,143,125,.32)'
        ctx.beginPath()
        ctx.ellipse(cx, cy, 34, 12, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
      }
      const tear = (cx: number, cy: number) => {
        const grad = ctx.createLinearGradient(cx, cy - 30, cx, cy + 45)
        grad.addColorStop(0, 'rgba(163,226,246,.85)')
        grad.addColorStop(1, 'rgba(93,184,220,.12)')
        ctx.save()
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.moveTo(cx, cy - 30)
        ctx.bezierCurveTo(cx + 24, cy + 6, cx + 18, cy + 42, cx, cy + 42)
        ctx.bezierCurveTo(cx - 18, cy + 42, cx - 24, cy + 6, cx, cy - 30)
        ctx.fill()
        ctx.restore()
      }
      const heart = (cx: number, cy: number, s: number) => {
        fill((c) => {
          c.moveTo(cx, cy + s * 0.56)
          c.bezierCurveTo(cx - s * 1.1, cy - s * 0.24, cx - s * 0.48, cy - s * 0.98, cx, cy - s * 0.3)
          c.bezierCurveTo(cx + s * 0.48, cy - s * 0.98, cx + s * 1.1, cy - s * 0.24, cx, cy + s * 0.56)
        })
      }
      const note = (x: number, y: number, s = 1) => {
        stroke((c) => {
          c.moveTo(x, y)
          c.lineTo(x, y - 44 * s)
          c.quadraticCurveTo(x + 30 * s, y - 38 * s, x + 28 * s, y - 16 * s)
        }, 10)
        fill((c) => c.ellipse(x - 6 * s, y + 2 * s, 14 * s, 10 * s, -0.25, 0, Math.PI * 2))
      }
      // 睁眼系表情在眨眼瞬间换成闭眼弧
      const openEyeKeys: FaceKey[] = ['listen', 'talk', 'thinking', 'surprised']
      const drawEyesClosed = blink && openEyeKeys.includes(key)

      switch (key) {
        case 'calm':
          happyEye(eyeLX + gx * 0.6, eyeY + gy * 0.6)
          happyEye(eyeRX + gx * 0.6, eyeY + gy * 0.6)
          smile()
          break
        case 'happy':
          happyEye(eyeLX + gx * 0.6, eyeY + gy * 0.6)
          happyEye(eyeRX + gx * 0.6, eyeY + gy * 0.6)
          smile()
          blush(eyeLX + 88, eyeY + 82)
          blush(eyeRX - 88, eyeY + 82)
          break
        case 'singing':
          happyEye(eyeLX, eyeY)
          happyEye(eyeRX, eyeY)
          openMouth(48, 38)
          note(842, 160, 0.85)
          note(884, 138, 0.75)
          blush(320, 380)
          break
        case 'sad':
          brow(eyeLX - 84, eyeY - 68, eyeLX + 66, eyeY - 94)
          brow(eyeRX - 66, eyeY - 94, eyeRX + 84, eyeY - 68)
          sadEye(eyeLX + gx * 0.6, eyeY + gy * 0.6)
          sadEye(eyeRX + gx * 0.6, eyeY + gy * 0.6)
          frown(0.85)
          tear(eyeLX - 34, eyeY + 84)
          blush(320, 376)
          break
        case 'angry':
          brow(eyeLX - 88, eyeY - 88, eyeLX + 72, eyeY - 40)
          brow(eyeRX - 72, eyeY - 40, eyeRX + 88, eyeY - 88)
          stroke((c) => { c.moveTo(eyeLX - 56, eyeY + 4); c.lineTo(eyeLX + 54, eyeY - 16) }, 24)
          stroke((c) => { c.moveTo(eyeRX - 54, eyeY - 16); c.lineTo(eyeRX + 56, eyeY + 4) }, 24)
          frown(0.9)
          stroke((c) => { c.moveTo(836, 180); c.lineTo(866, 156) }, 8)
          break
        case 'surprised':
          brow(eyeLX - 80, eyeY - 84, eyeLX + 70, eyeY - 92)
          brow(eyeRX - 70, eyeY - 92, eyeRX + 80, eyeY - 84)
          if (drawEyesClosed) { happyEye(eyeLX); happyEye(eyeRX) } else { openEye(eyeLX, eyeY, 39, gx, gy); openEye(eyeRX, eyeY, 39, gx, gy) }
          openMouth(43, 56)
          break
        case 'pain':
          stroke((c) => { c.moveTo(eyeLX - 54, eyeY - 34); c.lineTo(eyeLX + 46, eyeY + 34); c.moveTo(eyeLX + 46, eyeY - 34); c.lineTo(eyeLX - 54, eyeY + 34) }, 18)
          stroke((c) => { c.moveTo(eyeRX - 46, eyeY - 34); c.lineTo(eyeRX + 54, eyeY + 34); c.moveTo(eyeRX + 54, eyeY - 34); c.lineTo(eyeRX - 46, eyeY + 34) }, 18)
          stroke((c) => {
            c.moveTo(mouthX - 70, mouthY + 8)
            c.lineTo(mouthX - 36, mouthY + 8)
            c.lineTo(mouthX - 36, mouthY + 36)
            c.lineTo(mouthX, mouthY + 36)
            c.lineTo(mouthX, mouthY + 8)
            c.lineTo(mouthX + 36, mouthY + 8)
            c.lineTo(mouthX + 36, mouthY + 36)
            c.lineTo(mouthX + 70, mouthY + 36)
          }, 13)
          tear(eyeRX + 80, eyeY + 54)
          break
        case 'cool':
          stroke((c) => { c.moveTo(eyeLX - 70, eyeY + 2); c.lineTo(eyeLX + 58, eyeY + 2) }, 22)
          stroke((c) => {
            c.moveTo(eyeRX - 64, eyeY + 18)
            c.quadraticCurveTo(eyeRX, eyeY - 36, eyeRX + 64, eyeY + 18)
          }, 20)
          stroke((c) => { c.moveTo(eyeRX - 70, eyeY + 38); c.lineTo(eyeRX + 66, eyeY + 38) }, 12)
          stroke((c) => {
            c.moveTo(mouthX - 72, mouthY + 4)
            c.quadraticCurveTo(mouthX + 18, mouthY + 46, mouthX + 78, mouthY - 20)
          }, 18)
          stroke((c) => { c.moveTo(842, 174); c.lineTo(878, 174); c.moveTo(860, 156); c.lineTo(860, 192) }, 8)
          break
        case 'love':
          heart(eyeLX, eyeY, 54)
          heart(eyeRX, eyeY, 54)
          smile()
          blush(eyeLX + 96, eyeY + 90)
          blush(eyeRX - 96, eyeY + 90)
          break
        case 'sleepy':
          happyEye(eyeLX, eyeY)
          happyEye(eyeRX, eyeY)
          openMouth(28, 22)
          ctx.save()
          ctx.font = '700 46px Bahnschrift, Arial, sans-serif'
          ctx.fillStyle = color
          ctx.shadowColor = shadow
          ctx.shadowBlur = 16
          ctx.fillText('Z', 826, 176)
          ctx.font = '700 30px Bahnschrift, Arial, sans-serif'
          ctx.fillText('Z', 878, 134)
          ctx.restore()
          break
        case 'determined':
          brow(eyeLX - 82, eyeY - 78, eyeLX + 70, eyeY - 52)
          brow(eyeRX - 70, eyeY - 52, eyeRX + 82, eyeY - 78)
          stroke((c) => { c.moveTo(eyeLX - 56, eyeY + 8); c.lineTo(eyeLX + 54, eyeY - 14) }, 22)
          stroke((c) => { c.moveTo(eyeRX - 54, eyeY - 14); c.lineTo(eyeRX + 56, eyeY + 8) }, 22)
          stroke((c) => { c.moveTo(mouthX - 62, mouthY + 18); c.lineTo(mouthX + 62, mouthY + 18) }, 16)
          break
        case 'playful':
          happyEye(eyeLX)
          if (drawEyesClosed) happyEye(eyeRX)
          else openEye(eyeRX, eyeY, 39, gx, gy)
          stroke((c) => {
            c.moveTo(mouthX - 64, mouthY + 10)
            c.quadraticCurveTo(mouthX, mouthY + 50, mouthX + 70, mouthY - 6)
          }, 18)
          stroke((c) => {
            c.moveTo(mouthX + 2, mouthY + 42)
            c.quadraticCurveTo(mouthX + 22, mouthY + 66, mouthX + 44, mouthY + 40)
          }, 13)
          break
        case 'listen':
          brow(eyeLX - 80, eyeY - 92, eyeLX + 70, eyeY - 98)
          brow(eyeRX - 70, eyeY - 98, eyeRX + 80, eyeY - 92)
          if (drawEyesClosed) { happyEye(eyeLX); happyEye(eyeRX) } else { openEye(eyeLX, eyeY, 41, gx, gy); openEye(eyeRX, eyeY, 41, gx, gy) }
          openMouth(17, 15)
          break
        case 'talk':
          if (drawEyesClosed) { happyEye(eyeLX); happyEye(eyeRX) } else { openEye(eyeLX, eyeY, 40, gx, gy); openEye(eyeRX, eyeY, 40, gx, gy) }
          openMouth(30 + mo * 14, 10 + mo * 34)
          break
        case 'thinking':
          if (drawEyesClosed) { happyEye(eyeLX); happyEye(eyeRX) } else {
            openEye(eyeLX, eyeY, 38, gx + 8, gy - 10)
            openEye(eyeRX, eyeY, 38, gx + 8, gy - 10)
          }
          stroke((c) => { c.moveTo(mouthX - 46, mouthY + 22); c.lineTo(mouthX + 46, mouthY + 22) }, 15)
          // 思考省略号依次浮现
          for (let i = 0; i < 3; i++) {
            const seq = (time * 1.4) % 3
            const a = clamp01(seq - i)
            if (a <= 0) continue
            ctx.save()
            ctx.globalAlpha = a
            fill((c) => c.arc(716 + i * 46, 466, 9, 0, Math.PI * 2))
            ctx.restore()
          }
          break
        default:
          happyEye(eyeLX)
          happyEye(eyeRX)
          smile()
      }

      ctx.restore()
      faceTexture.needsUpdate = true
    }

    // =========================================================================
    // 5. 模型加载：18 分件 → 关节 rig → 面屏 shader 注入（全部移植自参考实现）
    // =========================================================================
    let robotModel: THREE.Group | null = null
    /** 悬浮高度载体的基准 Y（把脚底放到光环平面） */
    let baseY = 0
    let bindHeight = 0
    const robotWrapper = new THREE.Group()
    stage.add(robotWrapper)

    const partMap = new Map<
      string,
      { pivot: THREE.Group; meshes: THREE.Mesh[]; material: THREE.MeshStandardMaterial }
    >()
    const rigs: Record<string, THREE.Group> = {}

    function buildRigHierarchy(root: THREE.Group, robot: THREE.Group) {
      const addJoint = (name: string, position: [number, number, number], parent: THREE.Object3D) => {
        const joint = new THREE.Group()
        joint.name = `rig-${name}`
        joint.position.set(position[0], position[1], position[2])
        parent.add(joint)
        rigs[name] = joint
        return joint
      }
      const attachPart = (joint: THREE.Group, id: string) => {
        const part = partMap.get(id)
        if (!part) return
        joint.updateWorldMatrix(true, false)
        joint.attach(part.pivot)
      }

      const head = addJoint('head', [0, 2.72, 0], root)
      root.updateMatrixWorld(true)
      for (const id of ['part_4', 'part_16', 'part_14', 'part_3']) attachPart(head, id)

      for (const side of [-1, 1]) {
        const tag = side < 0 ? 'L' : 'R'
        const shoulder = addJoint(`shoulder${tag}`, [side * 0.62, 2.50, 0], root)
        const elbow = addJoint(`elbow${tag}`, [side * 0.34, -0.47, 0], shoulder)
        const wrist = addJoint(`wrist${tag}`, [side * 0.32, -0.34, 0.03], elbow)
        root.updateMatrixWorld(true)
        attachPart(shoulder, side < 0 ? 'part_13' : 'part_5')
        attachPart(elbow, side < 0 ? 'part_7' : 'part_10')
        attachPart(wrist, side < 0 ? 'part_15' : 'part_17')

        const hip = addJoint(`hip${tag}`, [side * 0.38, 1.54, 0], root)
        const knee = addJoint(`knee${tag}`, [side * 0.08, -0.60, 0], hip)
        const ankle = addJoint(`ankle${tag}`, [side * 0.04, -0.54, 0.02], knee)
        root.updateMatrixWorld(true)
        attachPart(hip, side < 0 ? 'part_8' : 'part_2')
        attachPart(knee, side < 0 ? 'part_12' : 'part_9')
        attachPart(ankle, side < 0 ? 'part_0' : 'part_1')
      }

      root.updateMatrixWorld(true)

      // body 必须挂 robot 下（同参考实现）：attach(root) 会把 root 重新挂到 body 上，
      // 若 body 挂在 robot 外，robot 组会被掏空 → 包围盒测量得到空盒（Infinity）
      const body = new THREE.Group()
      body.name = 'rig-body'
      body.position.set(0, 2.25, 0)
      robot.add(body)
      body.updateWorldMatrix(true, false)
      body.attach(root)
      body.updateWorldMatrix(true, true)
      rigs.body = body
    }

    function buildFaceExpressionMaterial() {
      const face = partMap.get('part_16')
      if (!face) return

      faceCanvas = document.createElement('canvas')
      faceCanvas.width = 1024
      faceCanvas.height = 640
      faceCtx = faceCanvas.getContext('2d')
      if (!faceCtx) return
      faceTexture = new THREE.CanvasTexture(faceCanvas)
      faceTexture.colorSpace = THREE.SRGBColorSpace
      faceTexture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
      faceTexture.minFilter = THREE.LinearFilter
      faceTexture.magFilter = THREE.LinearFilter
      faceTexture.wrapS = THREE.ClampToEdgeWrapping
      faceTexture.wrapT = THREE.ClampToEdgeWrapping

      const faceUniforms = {
        uFaceExpression: { value: faceTexture },
        uFaceExprActive: { value: 1 },
        uFaceMin: { value: new THREE.Vector2(0, 0) },
        uFaceSize: { value: new THREE.Vector2(1, 1) },
      }

      const faceMesh = face.meshes.find((mesh) => mesh.geometry)
      if (!faceMesh) return
      faceMesh.geometry.computeBoundingBox()
      const bounds = faceMesh.geometry.boundingBox
      if (!bounds) return
      faceUniforms.uFaceMin.value.set(bounds.min.x, bounds.min.y)
      faceUniforms.uFaceSize.value.set(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y)

      const material = face.material
      material.onBeforeCompile = (shader) => {
        shader.uniforms.uFaceExpression = faceUniforms.uFaceExpression
        shader.uniforms.uFaceExprActive = faceUniforms.uFaceExprActive
        shader.uniforms.uFaceMin = faceUniforms.uFaceMin
        shader.uniforms.uFaceSize = faceUniforms.uFaceSize

        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vFaceLocal;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvFaceLocal = position;')

        shader.fragmentShader = shader.fragmentShader
          .replace(
            '#include <common>',
            `#include <common>
            uniform sampler2D uFaceExpression;
            uniform float uFaceExprActive;
            uniform vec2 uFaceMin;
            uniform vec2 uFaceSize;
            varying vec3 vFaceLocal;

            float faceExpressionMask() {
              if (uFaceExprActive < 0.5) return 0.0;
              vec2 faceNorm = (vFaceLocal.xy - uFaceMin) / max(uFaceSize, vec2(0.00001));
              vec2 fuv = vec2((faceNorm.x - 0.01) / 0.98, (faceNorm.y - 0.02) / 0.96);
              if (fuv.x < -0.08 || fuv.x > 1.08 || fuv.y < -0.08 || fuv.y > 1.08) return 0.0;
              vec2 p = abs(fuv - 0.5);
              vec2 q = p - vec2(0.37, 0.36);
              float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.16;
              return 1.0 - smoothstep(-0.012, 0.012, dist);
            }`
          )
          .replace(
            '#include <map_fragment>',
            `#include <map_fragment>
            float faceMask = faceExpressionMask();
            if (faceMask > 0.001) {
              vec2 faceNorm = (vFaceLocal.xy - uFaceMin) / max(uFaceSize, vec2(0.00001));
              vec2 fuv = vec2((faceNorm.x - 0.01) / 0.98, (faceNorm.y - 0.02) / 0.96);
              vec4 expressionColor = texture2D(uFaceExpression, clamp(fuv, 0.0, 1.0));
              diffuseColor.rgb = mix(diffuseColor.rgb, expressionColor.rgb, faceMask);
              totalEmissiveRadiance += expressionColor.rgb * faceMask * 0.22;
            }`
          )
          .replace(
            '#include <normal_fragment_maps>',
            `#include <normal_fragment_maps>
            {
              float faceMask = faceExpressionMask();
              normal = normalize(mix(normal, normalize(vNormal), faceMask));
            }`
          )
          .replace(
            '#include <roughnessmap_fragment>',
            `#include <roughnessmap_fragment>
            {
              float faceMask = faceExpressionMask();
              roughnessFactor = mix(roughnessFactor, 0.55, faceMask);
            }`
          )
          .replace(
            '#include <metalnessmap_fragment>',
            `#include <metalnessmap_fragment>
            {
              float faceMask = faceExpressionMask();
              metalnessFactor = mix(metalnessFactor, 0.0, faceMask);
            }`
          )
      }
      material.customProgramCacheKey = () => 'nova-face-expression-v1'
      material.needsUpdate = true
      drawFaceExpression('calm')
    }

    function bindRobotScene(gltfScene: THREE.Object3D) {
      if (robotModel) {
        robotWrapper.remove(robotModel)
        disposeObject3D(robotModel)
      }
      // 关键：构建期间 robot 保持游离（不挂到 stage 链上）。
      // pivot/joint 的 attach() 是"保持世界变换"的重新挂载，如果此时父链上有 stage 缩放
      // （fitStage(6) 已把 stage 设为 ~0.25），会把 1/缩放 烘焙进每个零件的局部变换，
      // 骨架整体被放大数倍（实测 4.65 → 19.3），取景只露出腿部。
      const robot = new THREE.Group()
      robot.name = 'nova-robot'
      robotModel = robot

      const source = gltfScene
      source.scale.setScalar(MODEL_SCALE)
      source.updateWorldMatrix(true, true)

      const root = new THREE.Group()
      robot.add(root)

      // 收集 18 个分件：每个分件建 pivot（视觉中心），整机材质按参考实现克隆（面屏 envMap 强度压低）
      const sourceParts = source.children.filter((child) => /^part_\d+$/.test(child.name))
      for (const node of sourceParts) {
        const box = new THREE.Box3().setFromObject(node)
        const center = box.getCenter(new THREE.Vector3())

        const pivot = new THREE.Group()
        pivot.position.copy(center)
        pivot.name = `pivot-${node.name}`
        root.add(pivot)
        pivot.updateWorldMatrix(true, false)
        pivot.attach(node)

        let material: THREE.MeshStandardMaterial | null = null
        const meshes: THREE.Mesh[] = []
        node.traverse((object) => {
          const mesh = object as THREE.Mesh
          if (!mesh.isMesh) return
          mesh.geometry.deleteAttribute('color')
          if (!material) {
            material = (mesh.material as THREE.Material).clone() as THREE.MeshStandardMaterial
            material.vertexColors = false
            material.envMapIntensity = node.name === 'part_16' ? 0.28 : 0.64
            material.needsUpdate = true
          }
          mesh.material = material
          meshes.push(mesh)
        })
        if (material) partMap.set(node.name, { pivot, meshes, material })
      }

      buildRigHierarchy(root, robot)
      buildFaceExpressionMaterial()

      // 脚底对齐光环平面 + 按实测包围盒取景（游离状态下 world == local，测到真实尺寸）
      robot.updateWorldMatrix(true, true)
      const box = new THREE.Box3().setFromObject(robot)
      const robotH = box.max.y - box.min.y
      bindHeight = +robotH.toFixed(3)
      baseY = -box.min.y + 0.03
      fitStage(robotH)
      console.info(
        `[holo] NOVA 机器人已加载：分件 ${partMap.size}/18，minY=${box.min.y.toFixed(2)} maxY=${box.max.y.toFixed(2)} 身高=${robotH.toFixed(2)}`,
      )
      // 搭好并测量完成后，才挂进舞台链；出场缩放从近乎不可见缓入（主循环里 lerp 到 1）
      robotWrapper.add(robot)
      robotWrapper.scale.setScalar(0.01)
    }

    function disposeObject3D(root: THREE.Object3D) {
      root.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (mesh.isMesh) {
          mesh.geometry?.dispose()
          const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
          mats.forEach((m) => m.dispose())
        }
      })
    }

    const loader = new GLTFLoader()
    loader.setMeshoptDecoder(MeshoptDecoder)
    function tryAutoLoad(idx = 0) {
      const candidates = [robotGlbUrl]
      if (idx >= candidates.length || disposed) return
      loader.load(
        candidates[idx],
        (gltf) => {
          if (disposed) {
            disposeObject3D(gltf.scene)
            return
          }
          bindRobotScene(gltf.scene)
        },
        undefined,
        (err) => {
          // 明确报出来：静默失败会导致只剩底座光环、机器人消失
          console.warn('[holo] 机器人模型加载失败', candidates[idx], err)
        },
      )
    }
    tryAutoLoad()

    // =========================================================================
    // 6. 姿态 / 动作系统（移植参考实现：目标姿态 → 指数平滑 → 施加到关节 rig）
    // =========================================================================
    const POSE_KEYS = [
      'headX', 'headY', 'headZ',
      'shLX', 'shLY', 'shLZ', 'elLX', 'elLY', 'elLZ', 'wrLX', 'wrLY', 'wrLZ',
      'shRX', 'shRY', 'shRZ', 'elRX', 'elRY', 'elRZ', 'wrRX', 'wrRY', 'wrRZ',
      'hipLX', 'hipLY', 'hipLZ', 'kneeLX', 'kneeLZ', 'ankleLX',
      'hipRX', 'hipRY', 'hipRZ', 'kneeRX', 'kneeRZ', 'ankleRX',
      'bodyX', 'bodyY', 'bodyZ', 'bodyRX', 'bodyRY', 'bodyRZ',
    ] as const
    type PoseParams = Record<(typeof POSE_KEYS)[number], number>
    function makePose(): PoseParams {
      const p = {} as PoseParams
      for (const key of POSE_KEYS) p[key] = 0
      return p
    }
    const pose = makePose()
    const targetPose = makePose()
    function resetTargetPose() {
      for (const key of POSE_KEYS) targetPose[key] = 0
    }
    /** 说话包络（'speak' 姿态用，避免 pose(t, P) 闭包读取 ref 的类型问题） */
    let speakLevel = 0

    interface ActionDef {
      id: string
      /** 动作自带的默认表情 */
      expr: FaceKey
      loop: boolean
      duration: number
      /** 表情切换时间点（相对动作开始） */
      cues?: { t: number; expr: FaceKey }[]
      pose: (t: number, P: PoseParams) => void
    }

    const ACTIONS: Record<string, ActionDef> = {
      idle: {
        id: 'idle', expr: 'calm', loop: true, duration: 0,
        pose(t, P) {
          P.bodyY = Math.sin(t * 1.1) * 0.006
          P.headY = Math.sin(t * 0.42) * 0.022
          P.headX = Math.sin(t * 0.3) * 0.007
        },
      },
      sing: {
        id: 'sing', expr: 'singing', loop: true, duration: 6,
        cues: [{ t: 0, expr: 'singing' }, { t: 3.2, expr: 'happy' }, { t: 4.4, expr: 'singing' }],
        pose(t, P) {
          const sway = Math.sin(t * 1.25)
          P.bodyY = 0.008 + Math.abs(Math.sin(t * 2.5)) * 0.012
          P.bodyRY = 0.09 * sway
          P.bodyRZ = 0.032 * Math.sin(t * 0.8)
          P.headY = 0.14 * sway
          P.headZ = 0.075 * Math.sin(t * 0.9)
          P.headX = -0.03
          P.shLX = -0.16
          P.shLZ = -0.56
          P.elLZ = 0.36
          P.elLX = -0.28
          P.wrLZ = -0.16
          P.shRZ = 0.64 + 0.08 * sway
          P.shRX = -0.14
          P.elRZ = 0.38
          P.elRX = -0.3
          P.wrRZ = 0.16 * Math.sin(t * 2.5)
          P.hipLZ = 0.03
          P.hipRZ = -0.03
          P.kneeLX = 0.035
          P.kneeRX = 0.035
        },
      },
      dance: {
        id: 'dance', expr: 'happy', loop: true, duration: 6,
        cues: [{ t: 0, expr: 'happy' }, { t: 2.2, expr: 'playful' }, { t: 4.4, expr: 'happy' }],
        pose(t, P) {
          const s = Math.sin(t * 2.1)
          P.bodyY = 0.02 + Math.abs(Math.sin(t * 2.1)) * 0.035
          P.bodyRY = 0.16 * Math.sin(t * 1.05)
          P.bodyRZ = 0.07 * Math.sin(t * 1.05 + 0.5)
          P.headY = 0.16 * s
          P.headZ = 0.09 * Math.sin(t * 1.05)
          P.shLZ = -1.05 + 0.35 * s
          P.shRZ = 1.05 - 0.35 * s
          P.elLX = 0.35
          P.elRX = 0.35
          P.elLZ = 0.25
          P.elRZ = -0.25
          P.hipLZ = 0.06 * s
          P.hipRZ = -0.06 * s
          P.kneeLX = 0.06 + 0.02 * Math.max(0, s)
          P.kneeRX = 0.06 - 0.02 * Math.min(0, s)
        },
      },
      kungfu: {
        id: 'kungfu', expr: 'determined', loop: false, duration: 6.2,
        cues: [{ t: 0, expr: 'determined' }, { t: 2.7, expr: 'angry' }, { t: 4.9, expr: 'determined' }],
        pose(t, P) {
          const pulseT = (st: number, en: number) => (t <= st || t >= en ? 0 : Math.sin(Math.PI * ((t - st) / (en - st))))
          const beat = Math.sin(t * 4.0)
          const kick = pulseT(2.8, 4.3)
          P.bodyY = 0.018
          P.bodyRY = 0.2 * Math.sin(t * 2.0)
          P.bodyRZ = 0.035 * Math.sin(t * 4.0)
          P.headY = 0.11 * Math.sin(t * 2.0)
          P.headX = 0.03
          P.shLX = -0.9 + 0.35 * beat
          P.shLZ = 0.34
          P.elLX = -0.32
          P.elLZ = 0.35
          P.shRX = -0.9 - 0.35 * beat
          P.shRZ = -0.34
          P.elRX = -0.32
          P.elRZ = -0.35
          P.hipLZ = 0.1
          P.hipRZ = -0.1
          P.kneeLX = 0.13
          P.kneeRX = 0.13
          P.hipRX = -1.0 * kick
          P.kneeRX += 0.45 * kick
          P.bodyRX = -0.08 * kick
        },
      },
      play: {
        id: 'play', expr: 'playful', loop: true, duration: 5,
        cues: [{ t: 0, expr: 'playful' }, { t: 2.3, expr: 'happy' }, { t: 3.6, expr: 'playful' }],
        pose(t, P) {
          const s = Math.sin(t * 3.0)
          P.bodyY = 0.022 + Math.abs(Math.sin(t * 3.0)) * 0.05
          P.bodyRY = 0.13 * Math.sin(t * 1.5)
          P.bodyRZ = 0.03 * Math.sin(t * 3.0)
          P.headY = 0.15 * Math.sin(t * 1.5)
          P.headZ = 0.13 * s
          P.shRZ = 0.62 + 0.12 * Math.sin(t * 6.0)
          P.shRX = -0.28
          P.elRZ = 0.38
          P.elRX = -0.28
          P.wrRZ = 0.4 * Math.sin(t * 6.0)
          P.shLZ = -0.56
          P.elLZ = 0.32
          P.hipLZ = 0.04 * s
          P.hipRZ = -0.04 * s
        },
      },
      cool: {
        id: 'cool', expr: 'cool', loop: true, duration: 4,
        pose(t, P) {
          P.bodyY = 0.02 + Math.sin(t * 1.6) * 0.005
          P.bodyRX = -0.06
          P.bodyRY = 0.13
          P.bodyRZ = -0.05
          P.headX = -0.08
          P.headY = -0.16
          P.headZ = -0.12
          P.shRZ = 0.48
          P.shRX = -0.36
          P.elRZ = 0.36
          P.elRX = -0.18
          P.wrRZ = 0.16
          P.shLZ = -0.26
          P.elLZ = 0.24
          P.hipLZ = 0.08
          P.hipRZ = -0.08
          P.kneeLX = 0.05
          P.kneeRX = 0.04
        },
      },
      sad: {
        id: 'sad', expr: 'sad', loop: true, duration: 6,
        pose(t, P) {
          P.bodyY = -0.018 + Math.sin(t * 1.0) * 0.004
          P.bodyRX = 0.16
          P.bodyRZ = -0.02
          P.headX = 0.32
          P.headZ = -0.06
          P.headY = Math.sin(t * 0.5) * 0.04
          P.shLZ = 0.18
          P.elLZ = 0.1
          P.shRZ = -0.18
          P.elRZ = -0.1
          P.hipLZ = 0.02
          P.kneeLX = 0.08
          P.kneeRX = 0.06
        },
      },
      pain: {
        id: 'pain', expr: 'pain', loop: false, duration: 5.2,
        pose(t, P) {
          const shake = Math.sin(t * 22)
          P.bodyY = -0.035
          P.bodyRX = 0.22
          P.bodyRZ = 0.022 * shake
          P.bodyRY = 0.07 * shake
          P.headX = 0.35
          P.headZ = 0.06 * shake
          P.headY = 0.04 * Math.sin(t * 3)
          P.shLX = -0.72
          P.shLZ = 0.34
          P.elLX = -1.0
          P.elLZ = 0.26
          P.shRX = -0.72
          P.shRZ = -0.34
          P.elRX = -1.0
          P.elRZ = -0.26
          P.hipLZ = 0.07
          P.kneeLX = 0.12
          P.kneeRX = 0.12
        },
      },
      trick: {
        id: 'trick', expr: 'surprised', loop: false, duration: 4.2,
        cues: [{ t: 0, expr: 'surprised' }, { t: 2.35, expr: 'cool' }],
        pose(t, P) {
          const pulseT = (st: number, en: number) => (t <= st || t >= en ? 0 : Math.sin(Math.PI * ((t - st) / (en - st))))
          const air = pulseT(0.55, 3.0)
          const u = Math.min(Math.max((t - 0.55) / 2.45, 0), 1)
          const easeInOutCubic = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2)
          P.bodyY = 0.58 * air
          P.bodyRY = Math.PI * 2 * easeInOutCubic(u)
          P.bodyRX = 0.15 * air
          P.bodyRZ = -0.1 * air
          P.headX = -0.18 * air
          P.headZ = 0.1 * air
          P.shLZ = -0.65 - 0.45 * air
          P.shRZ = 0.65 + 0.45 * air
          P.elLZ = 0.4 + 0.35 * air
          P.elRZ = -0.4 - 0.35 * air
          P.hipLX = -0.55 * air
          P.hipRX = 0.45 * air
          P.kneeLX = 0.75 * air
          P.kneeRX = 0.7 * air
          P.kneeLZ = 0.12 * air
          P.kneeRZ = -0.12 * air
          if (t > 3.0) {
            P.bodyY = 0.02
            P.bodyRY = 0
            P.bodyRX = -0.04
            P.headX = -0.08
            P.headZ = -0.1
            P.shLZ = -0.56
            P.elLZ = 0.32
            P.shRZ = 0.56
            P.shRX = -0.34
            P.elRZ = 0.34
            P.elRX = -0.2
          }
        },
      },
      // ---- 状态姿态（内部，不进待机随机池） ----
      listen: {
        id: 'listen', expr: 'listen', loop: true, duration: 1,
        pose(t, P) {
          P.bodyRX = 0.09
          P.headX = -0.08
          P.headY = 0.06 + 0.06 * Math.sin(t * 0.8)
          P.headZ = 0.04
          P.shLZ = -0.14
          P.shRZ = 0.14
          P.elLZ = 0.12
          P.elRZ = -0.12
          P.wrLZ = 0.06 * Math.sin(t * 1.4)
          P.wrRZ = -0.06 * Math.sin(t * 1.7)
        },
      },
      speak: {
        id: 'speak', expr: 'talk', loop: true, duration: 1,
        pose(t, P) {
          const l = speakLevel
          const g = Math.sin(t * 2.2)
          P.bodyRY = 0.05 * g
          P.bodyRZ = 0.025 * g
          P.headY = 0.07 * Math.sin(t * 1.3)
          P.headX = -0.02 + 0.02 * Math.sin(t * 2.6)
          P.shLZ = -0.2 + 0.16 * g
          P.shRZ = 0.2 - 0.16 * g
          P.elLZ = 0.28 + 0.3 * l
          P.elRZ = -0.28 - 0.3 * l
          P.elLX = -0.12
          P.elRX = -0.12
          P.wrLZ = 0.18 * Math.sin(t * 5.2)
          P.wrRZ = -0.18 * Math.sin(t * 5.2 + 1)
        },
      },
      working: {
        id: 'working', expr: 'thinking', loop: true, duration: 1,
        pose(t, P) {
          P.bodyRX = -0.03
          P.bodyRZ = 0.02 * Math.sin(t * 0.8)
          P.headX = 0.07
          P.headY = 0.05 * Math.sin(t * 0.5)
          P.headZ = 0.04
          P.shLZ = -0.34
          P.shRZ = 0.34
          P.elLZ = 0.55
          P.elRZ = -0.55
          P.elLX = -0.18
          P.elRX = -0.18
          P.wrLZ = 0.08 * Math.sin(t * 1.1)
          P.wrRZ = -0.08 * Math.sin(t * 1.3)
        },
      },
      // ---- 挥手（唤醒时"我来了"）：右臂举起摆动 ----
      wave: {
        id: 'wave', expr: 'happy', loop: false, duration: 2.8,
        pose(t, P) {
          const w = Math.sin(t * 7.0)
          P.bodyRX = -0.02
          P.bodyRZ = 0.05
          P.bodyY = 0.01 + 0.006 * Math.sin(t * 3.2)
          P.headX = -0.05
          P.headY = 0.05 + 0.07 * Math.sin(t * 3.4)
          P.headZ = 0.06
          P.shRZ = 1.28
          P.shRX = -0.2
          P.shRY = 0.35
          P.elRZ = 0.42
          P.elRX = -0.85
          P.wrRZ = 0.65 * w
          P.wrRY = 0.25 * w
          P.shLZ = -0.16
          P.elLZ = 0.14
          P.wrLZ = 0.05 * Math.sin(t * 2.2)
        },
      },
    }

    /** 待机随机动作池（全套动作，轻量权重更高；悲伤/痛苦也按用户要求进入） */
    const IDLE_POOL: Array<{ type: BotAction; weight: number }> = [
      { type: 'play', weight: 3 },
      { type: 'cool', weight: 2 },
      { type: 'wave', weight: 2 },
      { type: 'sing', weight: 1.5 },
      { type: 'dance', weight: 1.2 },
      { type: 'sad', weight: 1 },
      { type: 'kungfu', weight: 0.8 },
      { type: 'trick', weight: 0.6 },
      { type: 'pain', weight: 0.5 },
    ]
    function pickIdleAction(): BotAction {
      const total = IDLE_POOL.reduce((s, e) => s + e.weight, 0)
      let r = Math.random() * total
      for (const e of IDLE_POOL) {
        r -= e.weight
        if (r <= 0) return e.type
      }
      return 'play'
    }

    function applyPose() {
      if (!rigs.head || !rigs.body) return
      rigs.head.rotation.set(pose.headX, pose.headY, pose.headZ)
      rigs.shoulderL.rotation.set(pose.shLX, pose.shLY, pose.shLZ)
      rigs.elbowL.rotation.set(pose.elLX, pose.elLY, pose.elLZ)
      rigs.wristL.rotation.set(pose.wrLX, pose.wrLY, pose.wrLZ)
      rigs.shoulderR.rotation.set(pose.shRX, pose.shRY, pose.shRZ)
      rigs.elbowR.rotation.set(pose.elRX, pose.elRY, pose.elRZ)
      rigs.wristR.rotation.set(pose.wrRX, pose.wrRY, pose.wrRZ)
      rigs.hipL.rotation.set(pose.hipLX, pose.hipLY, pose.hipLZ)
      rigs.kneeL.rotation.set(pose.kneeLX, 0, pose.kneeLZ)
      rigs.ankleL.rotation.set(pose.ankleLX, 0, 0)
      rigs.hipR.rotation.set(pose.hipRX, pose.hipRY, pose.hipRZ)
      rigs.kneeR.rotation.set(pose.kneeRX, 0, pose.kneeRZ)
      rigs.ankleR.rotation.set(pose.ankleRX, 0, 0)
      rigs.body.position.set(0, 2.25 + pose.bodyY, 0)
      rigs.body.rotation.set(pose.bodyRX, pose.bodyRY, pose.bodyRZ)
    }

    // =========================================================================
    // 7. 命令式 API / 调试钩子 / 视线跟踪
    // =========================================================================
    let exprOverrideUntil = -1
    let overrideExpr: FaceKey = 'happy'
    const smoothMouseX = { value: 0 }
    const smoothMouseY = { value: 0 }
    const mouseTarget = { x: 0, y: 0 }

    const api: HoloCoreHandle = {
      playAction(action) {
        const now = clock.elapsedTime
        // dance 固定 12s；sing 最少 8s（说话中自动延长）；其余按动作自身时长
        const until =
          now + (action === 'dance' ? 12 : action === 'sing' ? 8 : ACTIONS[action]?.duration ?? 4)
        actionRef.current = { type: action, start: now, until, auto: false }
      },
      setExpression(expr) {
        overrideExpr = expr
        exprOverrideUntil = clock.elapsedTime + 4
      },
      blink() {
        faceState.blinkProgress = 0
      },
    }
    apiRef.current = api

    // 仅开发态：暴露运行状态给控制台/自动化验证（嘴张度、表情、mode、动作等）
    if (import.meta.env.DEV) {
      ;(window as unknown as Record<string, unknown>).__holoDebug = {
        get mouthOpen() { return faceState.mouthOpen },
        get mode() { return modeRef.current },
        get expression() { return faceState.expression },
        get level() { return levelRef.current },
        get action() { return actionRef.current?.type ?? null },
        get idlePlay() { return idlePlayRef.current },
        // 取景诊断
        get stageScale() { return stage.scale.x },
        get wrapperScale() { return robotWrapper.scale.x },
        get camY() { return camera.position.y },
        get camZ() { return camera.position.z },
        get camAspect() { return camera.aspect },
        get sceneScaleTotal() { return stage.scale.x * robotWrapper.scale.x },
        get parentChain() {
          const chain: string[] = []
          let o: THREE.Object3D | null = robotModel
          while (o) { chain.push(o.name || o.type); o = o.parent }
          return chain.join('<')
        },
        get robotBox() {
          if (!robotModel) return null
          robotModel.updateWorldMatrix(true, true)
          const b = new THREE.Box3().setFromObject(robotModel)
          return { minY: +b.min.y.toFixed(3), maxY: +b.max.y.toFixed(3), minX: +b.min.x.toFixed(3), maxX: +b.max.x.toFixed(3) }
        },
        get rigScales() {
          const sc = (o: THREE.Object3D | null | undefined) => (o ? +o.scale.x.toFixed(3) : null)
          let meshCount = 0
          let maxPartScale = 0
          robotModel?.traverse((o) => {
            if ((o as THREE.Mesh).isMesh) meshCount++
            if (o.name.startsWith('pivot-part_')) maxPartScale = Math.max(maxPartScale, o.scale.x)
          })
          return {
            robot: sc(robotModel),
            body: sc(rigs.body),
            head: sc(rigs.head),
            maxPartScale: +maxPartScale.toFixed(3),
            meshCount,
            bindH: bindHeight,
          }
        },
        get camViewAtZero() {
          const halfH = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * camera.position.z
          return { bottom: +(camera.position.y - halfH).toFixed(3), top: +(camera.position.y + halfH).toFixed(3) }
        },
      }
    }

    // 视线目标以「机器人自身窗口」为中心计算，而不是整个屏幕中心 ——
    // 悬浮窗被拖到屏幕任意角落时，指向的依然是「机器人 → 光标」的真实方向
    let lastPointerTs = -1e9
    const onPointerMove = (e: PointerEvent) => {
      lastPointerTs = performance.now()
      const rect = renderer.domElement.getBoundingClientRect()
      const dx = e.clientX - (rect.left + rect.width / 2)
      const up = rect.top + rect.height / 2 - e.clientY // 光标在机器人上方为正，沿用旧符号约定
      // tanh 饱和曲线：近处近似线性、远处平滑封顶，没有硬钳位的拐点
      mouseTarget.x = Math.tanh(dx / Math.max(rect.width * 1.2, 140))
      mouseTarget.y = Math.tanh(up / Math.max(rect.height * 1.2, 140))
    }
    window.addEventListener('pointermove', onPointerMove)
    // 指针离开窗口时目光回正，而不是卡在离开前的位置
    const onPointerLeave = () => {
      mouseTarget.x = 0
      mouseTarget.y = 0
    }
    document.addEventListener('pointerleave', onPointerLeave)

    // =========================================================================
    // 8. 主渲染循环
    // =========================================================================
    const clock = new THREE.Clock()
    let raf = 0
    let frame = 0
    let nextIdleAt = 8 + Math.random() * 12

    function animate() {
      raf = requestAnimationFrame(animate)
      frame++
      const dt = Math.min(clock.getDelta(), 0.05)
      const t = clock.elapsedTime
      const m = modeRef.current
      const lvl = clamp01(levelRef.current)

      // 待机 30fps 省电（动作/说话/思考全帧率）；鼠标跟踪期间保持全帧率，否则视线会一顿一顿
      const gazeBusy = performance.now() - lastPointerTs < 900
      if (m === 'idle' && !actionRef.current && !gazeBusy && frame % 2 === 0) return

      // ---- 状态解析 ----
      const error = m === 'error'
      const working = m === 'working'
      const listening = m === 'listening' || m === 'connecting'
      const speaking = m === 'speaking'

      let act = actionRef.current
      if (act && (t > act.until || error)) {
        actionRef.current = null
        act = null
      }
      // 唤醒/对话中不再做随机动作：正在播放的待机动作立即打断
      if (act?.auto && !(m === 'idle' && idlePlayRef.current)) {
        actionRef.current = null
        act = null
      }
      if (act?.type === 'sing' && !act.auto) {
        // 唱歌跟随语音：用户还在说或助手演唱中不断延长，最长 30s
        if ((speaking || listening) && t - act.start < 30) act.until = Math.max(act.until, t + 2.5)
      }

      // ---- 待机随机动作调度：仅 idle + 开关开启 + 无进行中动作时计时（8~20s 随机一次） ----
      if (m === 'idle' && idlePlayRef.current && !act && robotModel && t >= nextIdleAt) {
        const pick = pickIdleAction()
        const dur = ACTIONS[pick]?.duration ?? 5
        actionRef.current = { type: pick, start: t, until: t + dur, auto: true }
        nextIdleAt = t + dur + 8 + Math.random() * 12
        act = actionRef.current
      } else if (m !== 'idle' || !idlePlayRef.current) {
        // 回到待机后至少停顿 8~20s 再开始第一次随机动作
        nextIdleAt = t + 8 + Math.random() * 12
      }

      // ---- 表情解析：手动覆盖 > 动作 cue/默认 > 状态表情 ----
      let cueExpr: FaceKey | null = null
      if (act) {
        const def = ACTIONS[act.type]
        if (def?.cues) {
          const at = t - act.start
          let idx = -1
          for (let i = 0; i < def.cues.length; i++) if (at >= def.cues[i].t) idx = i
          if (idx >= 0) cueExpr = def.cues[idx].expr
        }
      }
      let exprKey: FaceKey
      if (t < exprOverrideUntil) exprKey = overrideExpr
      else if (act && ACTIONS[act.type]) exprKey = cueExpr ?? ACTIONS[act.type].expr
      else if (error) exprKey = 'sad'
      else if (working) exprKey = 'thinking'
      else if (listening) exprKey = 'listen'
      else if (speaking) exprKey = 'talk'
      else exprKey = 'calm'
      faceState.expression = exprKey

      // ---- 嘴巴开合（真实 PCM 包络驱动） ----
      const audioLive = lvl > 0.04
      let mouthTarget = 0
      if (speaking || audioLive) mouthTarget = THREE.MathUtils.clamp(lvl * 1.6, 0.05, 1)
      faceState.mouthOpen = lerp(faceState.mouthOpen, mouthTarget, dt * 9)

      // ---- 姿态：外部/随机动作优先，否则按状态姿态；目标姿态指数平滑到当前姿态 ----
      speakLevel = lvl
      if (act) {
        const def = ACTIONS[act.type]
        if (def) {
          const at = t - act.start
          const tt = def.loop ? at % Math.max(def.duration, 0.001) : Math.min(at, def.duration)
          resetTargetPose()
          def.pose(tt, targetPose)
        }
      } else {
        const modeAction = error ? 'sad' : working ? 'working' : listening ? 'listen' : speaking ? 'speak' : 'idle'
        resetTargetPose()
        ACTIONS[modeAction].pose(t, targetPose)
      }
      const k = 1 - Math.exp(-dt * 8)
      for (const key of POSE_KEYS) pose[key] += (targetPose[key] - pose[key]) * k
      applyPose()
      // 视线：叠加在姿态之上（头部小幅跟随光标）
      if (rigs.head) {
        rigs.head.rotation.x += -smoothMouseY.value * 0.05
        rigs.head.rotation.y += smoothMouseX.value * 0.09
      }

      // ---- 全息色调（状态色，只作用于底座元素） ----
      const tintTarget = MODE_TINT[m] ?? MODE_TINT.idle
      ;(floorRingMat.uniforms.uTint.value as THREE.Color).lerp(tintTarget, 0.06)
      ;(sparkMat.uniforms.uTint.value as THREE.Color).copy(floorRingMat.uniforms.uTint.value)

      // ---- 全局时间 uniform ----
      floorRingMat.uniforms.uTime.value = t
      sparkMat.uniforms.uTime.value = t
      floorRingMat.uniforms.uHover.value = lerp(
        floorRingMat.uniforms.uHover.value as number,
        act?.type === 'dance' ? 1 : speaking ? lvl * 0.8 : 0,
        dt * 5,
      )

      // ---- 底座雾云 / 星尘 ----
      mistSprites.forEach((sp) => {
        const u = sp.userData
        const cycle = (t * u.speed + u.phase) % 1.0
        const ang = u.ang + t * 0.12
        sp.position.set(Math.cos(ang) * u.rad, 0.04 + cycle * 0.44, Math.sin(ang) * u.rad)
        const fade = Math.sin(cycle * Math.PI)
        sp.material.opacity = fade * 0.24
        const sc = u.baseScale * (0.85 + cycle * 0.45)
        sp.scale.set(sc, sc * 0.82, 1)
      })

      // ---- 视线平滑跟随（全局鼠标，悬浮小窗同样适用） ----
      const gazeK = 1 - Math.exp(-dt * 10)
      smoothMouseX.value += (mouseTarget.x - smoothMouseX.value) * gazeK
      smoothMouseY.value += (mouseTarget.y - smoothMouseY.value) * gazeK
      faceState.gazeX = smoothMouseX.value
      faceState.gazeY = smoothMouseY.value

      // ---- 自动眨眼 ----
      if (faceState.blinkProgress >= 0) {
        faceState.blinkProgress += dt * 7.8
        if (faceState.blinkProgress >= 1) {
          faceState.blinkProgress = -1
          faceState.nextBlinkTime = t + 2.4 + Math.random() * 3.0
        }
      } else if (t > faceState.nextBlinkTime && exprKey !== 'singing') {
        faceState.blinkProgress = 0
      }

      drawFaceExpression(exprKey, {
        mouthOpen: faceState.mouthOpen,
        blink: faceState.blinkProgress >= 0,
        gazeX: faceState.gazeX,
        gazeY: faceState.gazeY,
        time: t,
      })

      // ---- 机器人悬浮 / 出场缩放 ----
      if (robotModel) {
        if (robotWrapper.scale.x < 0.999) {
          robotWrapper.scale.setScalar(THREE.MathUtils.lerp(robotWrapper.scale.x, 1.0, dt * 6.5))
        }
        // 悬浮呼吸（特技起跳时由姿态自身控制高度，不加呼吸）
        const bob = act?.type === 'trick' ? 0 : 0.1 + Math.sin(t * 1.6) * 0.05
        robotWrapper.position.y = baseY + bob
      }

      renderer.render(scene, camera)
    }
    animate()

    // =========================================================================
    // 9. 清理
    // =========================================================================
    return () => {
      disposed = true
      apiRef.current = null
      actionRef.current = null
      if (import.meta.env.DEV) {
        delete (window as unknown as Record<string, unknown>).__holoDebug
      }
      window.removeEventListener('pointermove', onPointerMove)
      document.removeEventListener('pointerleave', onPointerLeave)
      cancelAnimationFrame(raf)
      if (robotModel) disposeObject3D(robotModel)
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (mesh.isMesh || (obj as THREE.Points).isPoints) {
          mesh.geometry?.dispose()
          const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
          mats.forEach((mat) => mat.dispose())
        } else if ((obj as THREE.Sprite).isSprite) {
          ;((obj as THREE.Sprite).material as THREE.Material).dispose()
        }
      })
      mistTex.dispose()
      faceTexture?.dispose()
      envTex.dispose()
      renderer.dispose()
      mount.removeChild(renderer.domElement)
    }
  }, [width, height])

  return <div ref={mountRef} style={{ width, height, pointerEvents: 'none' }} />
})

export default HoloCore
