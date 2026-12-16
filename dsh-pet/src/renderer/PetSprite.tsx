/**
 * 参数化可动画宠物角色。
 * 各部件以 class 命名（p-body/p-leg-l/p-eye/…），由 pet-anim.css 按 data-action 驱动动画。
 * 通过 skin 切换形象：小熊猫 / 眼镜女生 / 眼镜男生。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { SkinImages, SkinImageKey, SkinVideos } from './usePetImage.js'
import { nextFrame, oneShot } from './pet-interaction.js'
import { customActionsFor, isCustomSkinId } from './custom-skin-registry.js'

export type PetSkin = 'panda' | 'girl-glasses' | 'boy-glasses'

type Pose =
  | { id: string; kind: 'walk'; src: string; action?: string }
  | { id: string; kind: 'img'; src: string; action?: string }
  | { id: string; kind: 'frames'; frames: string[]; fps: number; once: boolean; action?: string }
  | { id: string; kind: 'video'; src: string; loop: boolean; action?: string }

const DEFAULT_FPS = 10
/** 这些动作由环境调度整段播放一次，播完就切；循环会在结尾回绕成第一帧，视觉上闪一下。 */
const ONE_CYCLE_ACTIONS = new Set(['play', 'read', 'wave', 'jump'])
/**
 * 姿态差异大的切换（拖拽、落地、走停）用更短的过渡。
 * 两个不同姿势同时可见的时间越长越像残影，90ms 内人眼只读到“换姿势”。
 */
const FAST_SWITCH_ACTIONS = new Set(['grab', 'drop', 'walk'])
const FADE_MS = 140
const FAST_FADE_MS = 90
/** 本地视频承诺开始但没有实际推进时，不能永久停在第一帧。 */
const VIDEO_START_TIMEOUT_MS = 2500

/** 完成事件在计时器中发出，不在 React 状态更新器内发出，避免严格模式重复通知。 */
function FrameSequence({ frames, fps, once, active, onComplete }: {
  frames: string[]; fps: number; once: boolean; active: boolean; onComplete?: () => void
}) {
  const [idx, setIdx] = useState(0)
  const index = useRef(0)
  const completed = useRef(false)
  const callback = useRef(onComplete)
  callback.current = onComplete
  useEffect(() => {
    if (!active || completed.current) return
    const timer = window.setInterval(() => {
      const next = nextFrame(index.current, frames.length, once)
      index.current = next.index
      setIdx(next.index)
      if (next.complete) {
        if (once) { completed.current = true; window.clearInterval(timer) }
        callback.current?.()
      }
    }, 1000 / fps)
    return () => window.clearInterval(timer)
  }, [frames, fps, once, active])
  return <img className="pet-img pet-frame" src={frames[Math.min(idx, frames.length - 1)]} alt="" draggable={false} />
}

/**
 * 24fps 透明 WebM。旧层在淡出期间暂停在当前帧：
 * 继续播放会让淡出的残影自己动起来，比静止残影明显得多。
 * 一次性动作由 ended 驱动，循环动作交给 video 的 loop。
 */
function VideoSequence({ src, loop, active, fadeMs, onComplete, onReady, onFailure }: {
  src: string; loop: boolean; active: boolean; fadeMs: number; onComplete?: () => void; onReady?: () => void; onFailure?: () => void
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const completed = useRef(false)
  const callback = useRef(onComplete)
  const readyCallback = useRef(onReady)
  const failureCallback = useRef(onFailure)
  const activeRef = useRef(active)
  const failed = useRef(false)
  const playGeneration = useRef(0)
  const moved = useRef(false)
  const readyTimer = useRef<number>(0)
  const readySent = useRef(false)
  const [ready, setReady] = useState(false)
  callback.current = onComplete
  readyCallback.current = onReady
  failureCallback.current = onFailure
  activeRef.current = active
  const reportFailure = useCallback((generation?: number) => {
    if (!activeRef.current || failed.current || (generation !== undefined && generation !== playGeneration.current)) return
    failed.current = true
    failureCallback.current?.()
  }, [])
  const play = useCallback((el: HTMLVideoElement) => {
    if (!activeRef.current || failed.current) return
    const generation = ++playGeneration.current
    try { void el.play()?.catch(() => reportFailure(generation)) } catch { reportFailure(generation) }
  }, [reportFailure])
  const markReady = useCallback(() => {
    if (!activeRef.current || failed.current || readySent.current) return
    readySent.current = true
    // 先让新层以 opacity 0 挂一帧，再开始淡入；否则会瞬间满亮，看起来像闪一下。
    readyTimer.current = window.setTimeout(() => {
      if (!activeRef.current || failed.current) { readySent.current = false; return }
      setReady(true)
      readyCallback.current?.()
    }, 40)
  }, [])
  useEffect(() => {
    completed.current = false
    failed.current = false
    readySent.current = false
    setReady(false)
    const el = ref.current
    if (!el) return
    try { el.currentTime = 0 } catch { reportFailure() }
    if (activeRef.current) play(el)
    return () => {
      playGeneration.current++
      window.clearTimeout(readyTimer.current)
      el.pause()
    }
  }, [src, play, reportFailure])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (active) {
      if (el.readyState >= 2) markReady()
      play(el)
    } else {
      playGeneration.current++
      readySent.current = false
      window.clearTimeout(readyTimer.current)
      el.pause()
    }
  }, [active, markReady, play])
  useEffect(() => {
    const el = ref.current
    if (!active || !el) return
    moved.current = false
    let live = true
    const initialTime = el.currentTime
    const timer = window.setTimeout(() => {
      if (!live || !activeRef.current || failed.current || el.ended) return
      if (!moved.current && (el.paused || !Number.isFinite(el.currentTime) || Math.abs(el.currentTime - initialTime) < 0.02)) reportFailure()
    }, VIDEO_START_TIMEOUT_MS)
    return () => { live = false; window.clearTimeout(timer) }
  }, [src, active, reportFailure])
  return (
    <video
      ref={ref}
      className="pet-video"
      src={src}
      muted
      playsInline
      preload="auto"
      loop={loop}
      style={{ opacity: ready ? 1 : 0, transition: `opacity ${fadeMs}ms linear` }}
      onLoadedData={markReady}
      onPlaying={markReady}
      onTimeUpdate={() => {
        const el = ref.current
        if (activeRef.current && el && !el.paused && el.currentTime > 0.02) moved.current = true
      }}
      onCanPlay={() => {
        markReady()
        const el = ref.current
        if (el && activeRef.current) play(el)
      }}
      onError={() => reportFailure()}
      onEnded={() => {
        if (loop || !active || completed.current) return
        completed.current = true
        callback.current?.()
      }}
    />
  )
}

function renderPose(pose: Pose, active: boolean, fadeMs: number, onComplete?: () => void, onReady?: () => void, onFailure?: () => void) {
  if (pose.kind === 'video') {
    return <VideoSequence src={pose.src} loop={pose.loop} active={active} fadeMs={fadeMs} onComplete={onComplete} onReady={onReady} onFailure={onFailure} />
  }
  if (pose.kind === 'walk') {
    return <div className="pet-walk-frame"><img className="pet-walk-strip" src={pose.src} alt="" draggable={false} /></div>
  }
  if (pose.kind === 'frames') {
    return <FrameSequence frames={pose.frames} fps={pose.fps} once={pose.once} active={active} onComplete={onComplete} />
  }
  return <img className="pet-img" src={pose.src} alt="" draggable={false} />
}

/** 新层真正显示后才淡出旧层；避免切换时中间出现透明空档。 */
function AnimatedPose({ pose, onComplete, onVideoFailure }: { pose: Pose; onComplete?: () => void; onVideoFailure?: (src: string) => void }) {
  const [curr, setCurr] = useState(pose)
  const [prev, setPrev] = useState<Pose | null>(null)
  const [currReady, setCurrReady] = useState(true)
  const timer = useRef<number>(0)
  const readyRef = useRef(true)
  const isFast = FAST_SWITCH_ACTIONS.has(pose.action ?? '')
  const fadeMs = isFast || FAST_SWITCH_ACTIONS.has((prev ?? curr).action ?? '') ? FAST_FADE_MS : FADE_MS
  /**
   * 松手落地是物理切换：grab 悬空挣扎与 drop 趴地的轮廓完全不重合，
   * 任何交叉淡化都会留下两个身影。等新层就绪后直接换层，不留叠加。
   */
  const cut = prev?.action === 'grab' && pose.action === 'drop'
  useEffect(() => {
    if (pose.id === curr.id) return
    setPrev(curr)
    setCurr(pose)
    const ready = pose.kind !== 'video'
    readyRef.current = ready
    setCurrReady(ready)
    window.clearTimeout(timer.current)
  }, [pose, curr])
  const markReady = useCallback(() => {
    if (readyRef.current) return
    readyRef.current = true
    setCurrReady(true)
  }, [])
  useEffect(() => {
    if (!prev || !currReady) return
    window.clearTimeout(timer.current)
    if (cut) { setPrev(null); return }
    timer.current = window.setTimeout(() => setPrev(null), fadeMs + 60)
    return () => window.clearTimeout(timer.current)
  }, [prev, currReady, fadeMs, cut])
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const layers = [...(prev && !(cut && currReady) ? [prev] : []), curr]
  return (
    <div className="pose-stack">
      {layers.map(layer => {
        const isCurr = layer.id === pose.id
        const video = layer.kind === 'video'
        const className = isCurr
          ? `pose-layer pose-in${video ? ' pose-video' : ''}`
          : `pose-layer${currReady ? ' pose-out' : ''}${video ? ' pose-video' : ''}`
        return <div key={layer.id} className={className} data-pose-action={layer.action ?? ''}
          style={{ animationDuration: `${cut ? 0 : fadeMs}ms` }}>
          {renderPose(layer, isCurr, cut ? 0 : fadeMs, isCurr ? onComplete : undefined, isCurr ? markReady : undefined,
            isCurr && layer.kind === 'video' ? () => onVideoFailure?.(layer.src) : undefined)}
        </div>
      })}
    </div>
  )
}

interface Palette {
  body: string
  bodyDark: string
  belly: string
  skin: string
  hair: string
  blush: string
  outline: string
}

const PALETTES: Record<PetSkin, Palette> = {
  'panda': {
    body: '#E0784A',
    bodyDark: '#7A4028',
    belly: '#FFF3E4',
    skin: '#FFF3E4',
    hair: '#E0784A',
    blush: '#FF9E9E',
    outline: '#5C3320',
  },
  'girl-glasses': {
    body: '#7FC8C0',
    bodyDark: '#5BA8A0',
    belly: '#FFFDF7',
    skin: '#FFE0C7',
    hair: '#6B4A3A',
    blush: '#FF9E9E',
    outline: '#4A3628',
  },
  'boy-glasses': {
    body: '#7FA8D9',
    bodyDark: '#5F88B9',
    belly: '#FFFDF7',
    skin: '#FFE0C7',
    hair: '#2F2A26',
    blush: '#FF9E9E',
    outline: '#241F1C',
  },
}

const joint = (ox: string, oy: string) => ({
  transformBox: 'fill-box' as const,
  transformOrigin: `${ox} ${oy}`,
})

export default function PetSprite({
  skin, images, frames = {}, videos = {}, action, dragging = false, animationVersion = 0, onComplete,
}: {
  skin: PetSkin
  images: SkinImages
  frames?: Partial<Record<string, string[]>>
  videos?: SkinVideos
  action?: string
  dragging?: boolean
  animationVersion?: number
  onComplete?: (action: string, version: number) => void
}) {
  const [failedVideos, setFailedVideos] = useState<ReadonlySet<string>>(() => new Set())
  const onVideoFailure = useCallback((src: string) => {
    setFailedVideos(previous => previous.has(src) ? previous : new Set([...previous, src]))
  }, [])
  const p = PALETTES[skin]
  const isPanda = skin === 'panda'
  const grabVideo = videos['grab'] && !failedVideos.has(videos['grab']) ? videos['grab'] : undefined
  const canGrab = Boolean(grabVideo || frames['grab']?.length)
  const grabFallback = dragging && !canGrab
  const effective = dragging && canGrab ? 'grab' : action
  // 自定义皮肤的自有动作（帧序列/透明 webm）按"播一整轮"处理：不循环、播完触发完成回调，
  // 避免随机动作被 hold 定时器掐断或无限循环。
  // 敲键盘是工作期间的持续状态、走路是移动到目标前的持续状态：登记在皮肤里也要循环，
  // 播一轮就完成会提前收电脑 / 走到一半站住。
  const isCustomAction = Boolean(effective) && effective !== 'write' && effective !== 'walk' && isCustomSkinId(skin) && customActionsFor(skin).includes(effective as string)
  const frameList = effective ? frames[effective] : undefined
  const candidateVideo = effective ? videos[effective] : undefined
  // 缺挣扎素材时优先用静态/帧素材做降级动画；只有视频时也保留可见形象。
  const staticGrabFallback = grabFallback && Boolean(frameList?.length || images.idle)
  const videoSrc = candidateVideo && !failedVideos.has(candidateVideo) && !staticGrabFallback ? candidateVideo : undefined
  const callback = useRef(onComplete)
  callback.current = onComplete
  // 没有该动作素材的备用皮肤沿用静态降级，但不能让交互状态永远卡住。
  useEffect(() => {
    if (dragging || frameList?.length || videoSrc || !action || (!oneShot(action) && action !== 'write')) return
    const durations: Record<string, number> = { drop: 3900, lie: 5000, 'laptop-in': 3500, 'laptop-out': 2300, write: 1600,
      'sleep-in': 1800, 'sleep-out': 2500, 'walk-stop': 300, 'swagger-stop': 1700 }
    const timer = window.setInterval(() => callback.current?.(action, animationVersion), durations[action])
    return () => window.clearInterval(timer)
  }, [action, animationVersion, dragging, frameList, videoSrc])
  const pose: Pose | null = videoSrc
    ? { id: `video:${skin}:${effective}:${animationVersion}:${videoSrc}`, kind: 'video', src: videoSrc, loop: !oneShot(effective) && !(effective !== undefined && ONE_CYCLE_ACTIONS.has(effective)) && !isCustomAction, action: effective }
    : frameList?.length
    ? { id: `frames:${skin}:${effective}:${animationVersion}:${frameList.length}`, kind: 'frames', frames: frameList, fps: DEFAULT_FPS, once: (oneShot(effective) || isCustomAction) && effective !== 'swagger' }
    : effective === 'walk' && images.walk
      ? { id: `walk:${images.walk}`, kind: 'walk', src: images.walk }
      : (() => {
          const key = effective as SkinImageKey | undefined
          const src = (key && images[key]) || images.idle
          return src ? { id: `img:${src}`, kind: 'img', src } : null
        })()

  if (pose) {
    return (
      <div className={grabFallback ? 'pet-flip pet-grab-fallback' : 'pet-flip'} data-skin={skin}>
        <AnimatedPose pose={pose} onVideoFailure={onVideoFailure} onComplete={!dragging && action && action !== 'swagger' ? () => onComplete?.(action, animationVersion) : undefined} />
      </div>
    )
  }

  // 素材没到位就不显示，避免看到不匹配的默认形象。
  return null
  // eslint-disable-next-line no-unreachable
  return (
    <svg className="pet-svg" viewBox="0 0 200 200" width="150" height="150">
      <g className="pet-flip">
        {/* 影子 */}
        <ellipse cx="100" cy="190" rx="52" ry="8" fill="#000" opacity="0.12" />

        {/* 尾巴（小熊猫） */}
        {isPanda && (
          <g className="p-tail" style={joint('10%', '90%')}>
            <circle cx="152" cy="150" r="16" fill={p.body} />
            <circle cx="163" cy="134" r="13" fill={p.bodyDark} />
            <circle cx="168" cy="116" r="11" fill={p.body} />
            <circle cx="165" cy="100" r="9" fill={p.belly} />
          </g>
        )}

        {/* 后腿/腿 */}
        <g className="p-leg-l" style={joint('50%', '8%')}>
          <rect x="78" y="150" width="16" height="40" rx="8" fill={isPanda ? p.bodyDark : p.skin} />
        </g>
        <g className="p-leg-r" style={joint('50%', '8%')}>
          <rect x="106" y="150" width="16" height="40" rx="8" fill={isPanda ? p.bodyDark : p.skin} />
        </g>

        {/* 身体 */}
        <g className="p-body" style={joint('50%', '100%')}>
          <ellipse cx="100" cy="142" rx="36" ry="32" fill={p.body} />
          <ellipse cx="100" cy="152" rx="22" ry="20" fill={p.belly} />
        </g>

        {/* 手臂 */}
        <g className="p-arm-l" style={joint('50%', '10%')}>
          <rect x="60" y="118" width="14" height="36" rx="7" fill={isPanda ? p.bodyDark : p.skin} transform="rotate(18 67 122)" />
        </g>
        <g className="p-arm-r" style={joint('50%', '10%')}>
          <rect x="126" y="118" width="14" height="36" rx="7" fill={isPanda ? p.bodyDark : p.skin} transform="rotate(-18 133 122)" />
        </g>

        {/* 头 */}
        <g className="p-head" style={joint('50%', '90%')}>
          {/* 耳朵（小熊猫） */}
          {isPanda && (
            <>
              <polygon points="58,52 78,20 92,50" fill={p.body} />
              <polygon points="66,48 78,28 86,48" fill={p.belly} />
              <polygon points="142,52 122,20 108,50" fill={p.body} />
              <polygon points="134,48 122,28 114,48" fill={p.belly} />
            </>
          )}
          {/* 后发（人） */}
          {!isPanda && (
            <path d="M 52 84 Q 46 26 100 22 Q 154 26 148 84 L 148 108 Q 140 116 134 108 L 134 78 L 66 78 L 66 108 Q 60 116 52 108 Z" fill={p.hair} />
          )}
          <circle cx="100" cy="78" r="48" fill={isPanda ? p.body : p.skin} />
          {/* 刘海（人） */}
          {!isPanda && (
            <path d="M 56 74 Q 56 34 100 32 Q 144 34 144 74 Q 134 56 118 52 Q 124 62 118 68 Q 104 50 80 54 Q 62 60 60 76 Q 58 76 56 74 Z" fill={p.hair} />
          )}
          {/* 小熊猫脸部白斑 */}
          {isPanda && (
            <>
              <ellipse cx="76" cy="92" rx="16" ry="13" fill={p.belly} />
              <ellipse cx="124" cy="92" rx="16" ry="13" fill={p.belly} />
              <ellipse cx="100" cy="100" rx="20" ry="15" fill={p.belly} />
              <ellipse cx="84" cy="60" rx="8" ry="6" fill={p.belly} />
              <ellipse cx="116" cy="60" rx="8" ry="6" fill={p.belly} />
            </>
          )}

          {/* 睁眼 */}
          <g className="p-eye">
            <ellipse cx="82" cy="78" rx="7" ry="9" fill={p.outline} />
            <ellipse cx="118" cy="78" rx="7" ry="9" fill={p.outline} />
            <circle cx="84.5" cy="74.5" r="2.6" fill="#fff" />
            <circle cx="120.5" cy="74.5" r="2.6" fill="#fff" />
          </g>
          {/* 闭眼（睡觉） */}
          <g className="p-eye-closed">
            <path d="M 75 78 Q 82 84 89 78" stroke={p.outline} strokeWidth="3" strokeLinecap="round" fill="none" />
            <path d="M 111 78 Q 118 84 125 78" stroke={p.outline} strokeWidth="3" strokeLinecap="round" fill="none" />
          </g>

          {/* 眼镜 */}
          {skin === 'girl-glasses' && (
            <g className="p-glasses" stroke={p.outline} strokeWidth="3.5" fill="#fff" fillOpacity="0.25">
              <circle cx="82" cy="78" r="14" />
              <circle cx="118" cy="78" r="14" />
              <line x1="96" y1="78" x2="104" y2="78" />
            </g>
          )}
          {skin === 'boy-glasses' && (
            <g className="p-glasses" stroke={p.outline} strokeWidth="3.5" fill="#fff" fillOpacity="0.25">
              <rect x="68" y="66" width="28" height="24" rx="6" />
              <rect x="104" y="66" width="28" height="24" rx="6" />
              <line x1="96" y1="76" x2="104" y2="76" />
            </g>
          )}

          {/* 腮红 */}
          <ellipse cx="68" cy="94" rx="8" ry="5" fill={p.blush} opacity="0.55" />
          <ellipse cx="132" cy="94" rx="8" ry="5" fill={p.blush} opacity="0.55" />

          {/* 嘴 */}
          <g className="p-mouth">
            <path d="M 93 98 Q 100 104 107 98" stroke={p.outline} strokeWidth="3" strokeLinecap="round" fill="none" />
          </g>
          <g className="p-mouth-happy">
            <path d="M 90 96 Q 100 110 110 96 Q 100 102 90 96 Z" fill="#B0524A" />
          </g>
          {isPanda && <ellipse cx="100" cy="92" rx="6" ry="4.5" fill={p.outline} />}

          {/* Zzz（睡觉） */}
          <g className="p-zzz" fill="#8f9fe7" fontWeight="700">
            <text x="146" y="40" fontSize="20">Z</text>
            <text x="158" y="28" fontSize="14">z</text>
          </g>
        </g>

        {/* 开心星星 */}
        <g className="p-sparkle" fill="#FFD75E">
          <path d="M 40 60 l 4 8 8 4 -8 4 -4 8 -4 -8 -8 -4 8 -4 Z" />
          <path d="M 160 70 l 3 6 6 3 -6 3 -3 6 -3 -6 -6 -3 6 -3 Z" />
        </g>
      </g>
    </svg>
  )
}
