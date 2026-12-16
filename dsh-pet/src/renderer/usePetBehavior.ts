/** 定点生活行为、拖拽与会话动画。真实交互优先于随机活动和群体场景。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { CharacterLines } from './character-manifest.js'
import { PET_WIDTH, STAGE_MARGIN, WANDER_RADIUS } from './pet-metrics.js'
import { subscribeTick } from './scene-clock.js'
import { initialInteraction, interactionProtected, reduceInteraction, type ConversationEvent, type InteractionEvent } from './pet-interaction.js'

const DRAG_MOVE_THRESHOLD = 6
/** 交互相位（由状态机管理完成时机）；之外的动作视为自定义/环境动作，播完一轮即收。 */
const INTERACTION_PHASES = new Set(['idle', 'drag', 'drop', 'sleep-in', 'sleep-loop', 'sleep-out', 'laptop-in', 'think', 'write', 'laptop-out'])
export type PetAction =
  | 'idle' | 'walk' | 'jump' | 'wave' | 'sleep' | 'happy' | 'sit' | 'read' | 'play' | 'lie' | 'write'
  | 'drop' | 'think' | 'laptop-in' | 'laptop-out'
  /** 走路收步（一次）：走姿 → 站定。走到目标时插在 walk 与 idle 之间 */
  | 'walk-stop'
  /** 插兜swagger走：行走类自定义动作，接窗口移动与翻面，素材朝左 */
  | 'swagger'
  /** swagger 收步（一次）：转身站定，姿势衔接不闪现 */
  | 'swagger-stop'
  /** 打盹三步（与 InteractionPhase 同名，直接投影成动作） */
  | 'sleep-in' | 'sleep-loop' | 'sleep-out'

let speechReservedUntil = 0
function requestSpeech(ms: number): boolean {
  const now = Date.now()
  if (now < speechReservedUntil) return false
  speechReservedUntil = now + ms
  return true
}
export function resetSpeechArbiter(): void { speechReservedUntil = 0 }
function pick<T>(list: readonly T[]): T { return list[Math.floor(Math.random() * list.length)] }

export interface PetBehavior {
  action: PetAction
  facing: 1 | -1
  x: number
  y: number
  bubble: string | null
  dragging: boolean
  frozen: boolean
  protected: boolean
  animationVersion: number
  completeAnimation: (action: string, version: number) => void
  conversation: (event: ConversationEvent) => void
  wake: () => void
  poke: () => void
  say: (text: string, ms?: number) => void
  chatter: (text: string, ms?: number) => boolean
  doWrite: () => void
  startDrag: () => void
  dragMove: (clientX: number, clientY: number) => void
  endDrag: () => boolean
  setPos: (x: number, y: number) => void
  /** 场景走位不更改家。 */
  walkTo: (x: number, y: number) => void
  freeze: () => void
  /** 冻结后仅供退场编排强制切换；其他调用不能抢交互动画。 */
  force: (action: PetAction) => void
}
export interface PetBehaviorOptions {
  assistantActive?: boolean
  lines: CharacterLines
  home?: { x: number; y: number }
  working?: boolean
  sceneBound?: boolean
  quiet?: boolean
  idleSleepMinutes?: number
  sleepMinutes?: number
  /** 用户勾选的随机动作；缺省用默认集合。只从勾选的动作里随机。 */
  randomActions?: readonly string[]
  /** 按形象指定的状态档循环动作（已按素材清单解析）；null/缺省 = 跟随默认生活态。 */
  loopOverride?: { working?: string | null; resting?: string | null }
  onPersist?: (x: number, y: number) => void
}

export function usePetBehavior({ assistantActive = false, lines, home, working = false, sceneBound = false,
  quiet = false, idleSleepMinutes = 2, sleepMinutes = 20, randomActions, loopOverride, onPersist }: PetBehaviorOptions): PetBehavior {
  const [action, setAction] = useState<PetAction>('idle')
  const [facing, setFacing] = useState<1 | -1>(1)
  const [x, setX] = useState(() => home?.x ?? Math.round(window.innerWidth * 0.7))
  const [y, setY] = useState(() => home?.y ?? Math.round(window.innerHeight - PET_WIDTH - STAGE_MARGIN))
  const [bubble, setBubble] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [frozen, setFrozen] = useState(false)
  const [interaction, setInteraction] = useState(() => initialInteraction(Date.now()))
  const interactionRef = useRef(interaction)
  const frozenRef = useRef(false)
  const actionRef = useRef(action)
  actionRef.current = action
  /** swagger 本轮步速：按路程反推，使走完≈一轮视频时长。 */
  const swaggerSpeedRef = useRef(0.5)
  // 编制外成员的台词对象可能每次重渲染都重建；只更新内容，不重置生活计时器。
  const linesRef = useRef(lines)
  linesRef.current = lines
  const optionsRef = useRef({ working, sceneBound, quiet, idleSleepMinutes, sleepMinutes, randomActions, loopOverride })
  optionsRef.current = { working, sceneBound, quiet, idleSleepMinutes, sleepMinutes, randomActions, loopOverride }
  /** 状态档循环覆盖：指定动作播完一轮立即重播，直到状态切换。 */
  const loopRef = useRef<string | null>(null)
  const [loopNonce, setLoopNonce] = useState(0)
  const xRef = useRef(x)
  xRef.current = x
  const yRef = useRef(y)
  yRef.current = y
  const homeRef = useRef({ x, y })
  const draggingRef = useRef(false)
  const dragMovedRef = useRef(false)
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null)
  const targetRef = useRef<{ x: number; y: number } | null>(null)
  const bubbleTimer = useRef<number>(0)
  const holdTimer = useRef<number>(0)
  /** 环境动作的最小占用时间：防止随机调度把只演了一半的动作切走。 */
  const busyUntilRef = useRef(0)

  const dispatch = useCallback((event: InteractionEvent) => {
    if (frozenRef.current) return
    const previous = interactionRef.current
    const next = reduceInteraction(previous, event, Date.now())
    if (next === previous) return
    interactionRef.current = next
    setInteraction(next)
    if (next.version !== previous.version) {
      window.clearTimeout(holdTimer.current)
      busyUntilRef.current = 0
      targetRef.current = null
      const nextAction = next.phase === 'drag' ? 'idle' : next.phase
      actionRef.current = nextAction
      setAction(nextAction)
      if (next.phase === 'sleep-in' || next.phase === 'sleep-loop' || next.phase === 'sleep-out') {
        window.clearTimeout(bubbleTimer.current)
        setBubble(null)
      }
    }
  }, [])
  const wake = useCallback(() => dispatch({ type: 'wake' }), [dispatch])
  const conversation = useCallback((event: ConversationEvent) => dispatch(event), [dispatch])
  const say = useCallback((text: string, ms = 3200) => {
    speechReservedUntil = Date.now() + ms
    setBubble(text)
    window.clearTimeout(bubbleTimer.current)
    bubbleTimer.current = window.setTimeout(() => setBubble(null), ms)
  }, [])
  const chatter = useCallback((text: string, ms = 3200): boolean => {
    if (optionsRef.current.quiet || interactionProtected(interactionRef.current) || frozenRef.current) return false
    if (!requestSpeech(ms)) return false
    setBubble(text)
    window.clearTimeout(bubbleTimer.current)
    bubbleTimer.current = window.setTimeout(() => setBubble(null), ms)
    return true
  }, [])
  const clampX = useCallback((v: number) => Math.min(Math.max(v, STAGE_MARGIN), window.innerWidth - PET_WIDTH - STAGE_MARGIN), [])
  const clampY = useCallback((v: number) => Math.min(Math.max(v, STAGE_MARGIN), window.innerHeight - PET_WIDTH - STAGE_MARGIN), [])
  const setPos = useCallback((nx: number, ny: number) => {
    const cx = clampX(nx), cy = clampY(ny)
    // 座位被外部状态强制改变（例如开始演讲）时，旧随机/场景行走目标不能继续把它拉走。
    targetRef.current = null
    if (actionRef.current === 'walk') setAction('walk-stop')
    else if (actionRef.current === 'swagger') setAction('swagger-stop')
    setX(cx)
    setY(cy)
    xRef.current = cx
    yRef.current = cy
    homeRef.current = { x: cx, y: cy }
  }, [clampX, clampY])
  const walkTo = useCallback((nx: number, ny: number) => {
    if (frozenRef.current || interactionProtected(interactionRef.current)) return
    targetRef.current = { x: clampX(nx), y: clampY(ny) }
    setAction('walk')
  }, [clampX, clampY])
  /** 随机徘徊落点：太近会 0.2 秒就"走到"，走路像被截断；保证至少 60px 路程。 */
  const wanderTarget = useCallback(() => {
    const max = window.innerWidth - PET_WIDTH - STAGE_MARGIN
    const lo = Math.max(STAGE_MARGIN, homeRef.current.x - WANDER_RADIUS)
    const hi = Math.min(max, homeRef.current.x + WANDER_RADIUS)
    let tx = Math.round(lo + Math.random() * (hi - lo))
    const MIN = 60
    if (Math.abs(tx - xRef.current) < MIN) {
      const dir = Math.random() < 0.5 ? -1 : 1
      tx = Math.round(Math.min(max, Math.max(STAGE_MARGIN, xRef.current + dir * MIN)))
      if (Math.abs(tx - xRef.current) < MIN) tx = Math.round(Math.min(max, Math.max(STAGE_MARGIN, xRef.current - dir * MIN)))
    }
    return { x: tx, y: yRef.current }
  }, [])
  const completeAnimation = useCallback((phase: string, version: number) => {
    dispatch({ type: 'complete', phase, version })
    // 走路类循环：收步演完接着走下一段，形成"来回走"的循环而不是站定。
    if ((phase === 'walk-stop' && loopRef.current === 'walk') || (phase === 'swagger-stop' && loopRef.current === 'swagger')) {
      const act = loopRef.current
      const t = wanderTarget()
      targetRef.current = t
      if (act === 'swagger') swaggerSpeedRef.current = Math.min(1.1, Math.max(0.3, Math.abs(t.x - xRef.current) / 219))
      setAction(act as PetAction)
      return
    }
    // 自定义动作（非交互相位）播完一整轮即收回 idle；被指定为循环动作时立即重播。
    if (!INTERACTION_PHASES.has(phase) && actionRef.current === phase) {
      busyUntilRef.current = 0
      window.clearTimeout(holdTimer.current)
      if (loopRef.current === phase) {
        setLoopNonce(n => n + 1)
        setAction(phase as PetAction)
        return
      }
      setAction('idle')
    }
  }, [dispatch, wanderTarget])

  /** 进入指定循环动作：行走类给 wander 目标，其余直接播（一次性素材靠完成回调重播）。 */
  const startLoop = useCallback((act: string) => {
    if (frozenRef.current || interactionProtected(interactionRef.current)) return
    busyUntilRef.current = 0
    window.clearTimeout(holdTimer.current)
    loopRef.current = act
    console.log('[dsh-pet] loop override working', act)
    if (act === 'walk' || act === 'swagger') {
      const t = wanderTarget()
      targetRef.current = t
      if (act === 'swagger') swaggerSpeedRef.current = Math.min(1.1, Math.max(0.3, Math.abs(t.x - xRef.current) / 219))
    }
    setAction(act as PetAction)
  }, [wanderTarget])
  const startActivity = useCallback((act: PetAction, minMs = 4500, maxMs = 9000) => {
    if (frozenRef.current || interactionProtected(interactionRef.current)) return
    const holdMs = minMs + Math.random() * (maxMs - minMs)
    busyUntilRef.current = Date.now() + holdMs
    setAction(act)
    window.clearTimeout(holdTimer.current)
    holdTimer.current = window.setTimeout(() => {
      busyUntilRef.current = 0
      if (!frozenRef.current && !interactionProtected(interactionRef.current)) setAction(c => c === act ? 'idle' : c)
    }, holdMs)
  }, [])
  const doWrite = useCallback(() => startActivity('write', 3000, 3000), [startActivity])

  useEffect(() => subscribeTick(() => {
    const cur = actionRef.current
    if (frozenRef.current || interactionProtected(interactionRef.current) || (cur !== 'walk' && cur !== 'swagger')) return
    const target = targetRef.current
    if (!target) return
    // swagger 速度按"走完恰好一轮视频（3.5s）"反推，动作演完整才收步；内置 walk 保持原速。
    const speed = cur === 'swagger' ? swaggerSpeedRef.current : 1.1
    const dx = target.x - xRef.current, dy = target.y - yRef.current
    if (Math.abs(dx) <= speed && Math.abs(dy) <= speed) {
      setX(target.x)
      setY(target.y)
      targetRef.current = null
      // 内置 walk 收步演 3 帧站定再回 idle；swagger 收步演转身站定一段，姿势衔接不闪现。
      setAction(cur === 'walk' ? 'walk-stop' : 'swagger-stop')
      return
    }
    if (Math.abs(dx) > speed) {
      const dir = dx > 0 ? 1 : -1
      // 内置 walk 素材朝右、swagger 视频朝左：翻面方向相反，保证脸朝着前进方向。
      setFacing(cur === 'swagger' ? (dir === 1 ? -1 : 1) : dir)
      setX(xRef.current + speed * dir)
    }
    if (Math.abs(dy) > speed) setY(yRef.current + speed * (dy > 0 ? 1 : -1))
  }), [])

  // 场景不是用户互动，不延长清醒期；进入躺下后舞台会把角色从场景编制中排除。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const opts = optionsRef.current
      const cur = actionRef.current
      const active = targetRef.current !== null || cur === 'happy' || cur === 'drop' || cur === 'walk-stop'
        || cur === 'swagger-stop' || cur === 'sit' || cur === 'read' || cur === 'play'
      dispatch({ type: 'tick', working: opts.working, idleMinutes: opts.idleSleepMinutes, sleepMinutes: opts.sleepMinutes, active })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [dispatch])

  // 状态档切换时落实循环覆盖：入睡循环段播指定休息动作；回到 idle 且在工作播指定工作动作。
  const phase = interaction.phase
  const overrideWorking = loopOverride?.working ?? null
  const overrideResting = loopOverride?.resting ?? null
  useEffect(() => {
    if (frozenRef.current) return
    if (phase === 'sleep-loop') {
      if (overrideResting) {
        console.log('[dsh-pet] loop override resting', overrideResting)
        loopRef.current = overrideResting
        busyUntilRef.current = 0
        window.clearTimeout(holdTimer.current)
        setAction(overrideResting as PetAction)
      } else loopRef.current = null
    } else if (phase === 'idle' && working) {
      if (overrideWorking) startLoop(overrideWorking)
      else loopRef.current = null
    } else if (phase !== 'sleep-in' && phase !== 'sleep-out') {
      loopRef.current = null
    }
  }, [phase, working, overrideWorking, overrideResting, startLoop])

  useEffect(() => {
    let alive = true
    let timer = 0
    const schedule = () => {
      timer = window.setTimeout(() => {
        if (!alive || frozenRef.current) return
        // 当前动作还没演完一轮：把这一拍让过去，等素材自己结束。
        if (Date.now() < busyUntilRef.current) {
          schedule()
          return
        }
        const cur = actionRef.current
        const inActivity = cur === 'sit' || cur === 'read' || cur === 'play' || cur === 'write'
        // 走到一半不能被随机调度截断：目标还在就先把这一步走完。
        const walking = (cur === 'walk' || cur === 'swagger') && targetRef.current !== null
        // happy / drop / walk-stop 都是**一次性演出**，各自带回落定时器，
        // 演出期间不能被这一拍换掉 —— 否则「摔到一半突然开始走路」。
        const oneShotPlaying = cur === 'happy' || cur === 'drop' || cur === 'walk-stop' || cur === 'swagger-stop'
        const currentLines = linesRef.current
        if (!interactionProtected(interactionRef.current) && !optionsRef.current.sceneBound && !inActivity && !walking && !oneShotPlaying) {
          if (optionsRef.current.working) {
            // 工作期间默认只循环 write；用户按形象指定了循环动作就照指定的循环。
            const workLoop = optionsRef.current.loopOverride?.working
            if (workLoop) startLoop(workLoop)
            else startActivity('write', 6000, 9000)
            if (Math.random() < 0.3) chatter(pick(currentLines.work))
          } else if (optionsRef.current.randomActions) {
            // 用户勾选了随机动作：只从勾选集合里挑；没勾选任何动作就安静站着。
            const list = optionsRef.current.randomActions.filter(a => a !== 'idle')
            const act = list.length > 0 ? pick(list) : 'idle'
            if (act === 'idle' || Math.random() < 0.25) setAction('idle')
            else if (act === 'walk') {
              targetRef.current = wanderTarget()
              setAction('walk')
            } else if (act === 'jump') startActivity('jump', 5000, 5000)
            else if (act === 'wave') {
              startActivity('wave', 5700, 5700)
              if (Math.random() < 0.5) chatter(pick(currentLines.greet))
            } else if (act === 'read') {
              startActivity('read', 6400, 6400)
              if (Math.random() < 0.3) chatter(pick(currentLines.activity))
            } else if (act === 'play') {
              startActivity('play', 6600, 6600)
              if (Math.random() < 0.3) chatter(pick(currentLines.activity))
            } else if (act === 'write') startActivity('write', 3000, 4500)
            else if (act === 'swagger') {
              // 行走类自定义动作：和内置 walk 一样在屏幕里走动，方向随机。
              const t = wanderTarget()
              targetRef.current = t
              // 3.5s ≈ 219 个 16ms tick：速度=路程/219，走完恰好一轮视频，不截断动作。
              swaggerSpeedRef.current = Math.min(1.1, Math.max(0.3, Math.abs(t.x - xRef.current) / 219))
              console.log('[dsh-pet] random action swagger', t.x >= xRef.current ? 'right' : 'left')
              setAction('swagger')
            }
            // 自定义动作（转身/呼吸/经典动作等帧序列或透明 webm）：通用播放一轮，
            // 素材缺失时 PetSprite 的 resolveAction 会优雅退到 idle。
            else { console.log('[dsh-pet] random action', act); startActivity(act as PetAction, 12000, 12000) }
            if (Math.random() < 0.22) chatter(pick(assistantActive ? currentLines.work : currentLines.idle))
          } else {
            const r = Math.random()
            if (r < 0.30) setAction('idle')
            else if (r < 0.55) {
              targetRef.current = wanderTarget()
              setAction('walk')
            } else if (r < 0.60) startActivity('jump', 5000, 5000)
            else if (r < 0.66) {
              startActivity('wave', 5700, 5700)
              if (Math.random() < 0.5) chatter(pick(currentLines.greet))
            } else {
              // sit 的素材是“坐下面对电脑”的静态图，属于对话里的 laptop-in 弧线，
              // 不适合当随机环境活动；这里只用 read/play 这类自洽的循环动作。
              const act = pick(['read', 'play'] as PetAction[])
              if (act === 'read') startActivity('read', 6400, 6400)
              else startActivity('play', 6600, 6600)
              if (Math.random() < 0.3) chatter(pick(currentLines.activity))
            }
            if (Math.random() < 0.22) chatter(pick(assistantActive ? currentLines.work : currentLines.idle))
          }
        }
        schedule()
      }, 2600 + Math.random() * 3800)
    }
    schedule()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [assistantActive, chatter, startActivity, startLoop])

  const poke = useCallback(() => {
    if (frozenRef.current) return
    wake()
    if (!interactionProtected(interactionRef.current)) startActivity('happy', 1100, 1100)
    say(pick(lines.poke))
  }, [wake, startActivity, say, lines])
  const startDrag = useCallback(() => {
    if (frozenRef.current) return
    draggingRef.current = true
    dragMovedRef.current = false
    dragOriginRef.current = null
    setDragging(true)
    dispatch({ type: 'grab' })
  }, [dispatch])
  const freeze = useCallback(() => {
    loopRef.current = null
    frozenRef.current = true
    setFrozen(true)
    draggingRef.current = false
    setDragging(false)
    targetRef.current = null
    busyUntilRef.current = 0
    window.clearTimeout(holdTimer.current)
    window.clearTimeout(bubbleTimer.current)
  }, [])
  const force = useCallback((act: PetAction) => {
    if (!frozenRef.current && interactionProtected(interactionRef.current)) return
    // 完成态和场景也会强制开心动作；它只演一轮，不能永久挡住随机调度。
    if (act === 'happy' && !frozenRef.current) {
      startActivity('happy', 1100, 1100)
      return
    }
    loopRef.current = null
    busyUntilRef.current = 0
    window.clearTimeout(holdTimer.current)
    setAction(act)
  }, [startActivity])
  const dragMove = useCallback((clientX: number, clientY: number) => {
    if (!draggingRef.current) return
    if (!dragOriginRef.current) dragOriginRef.current = { x: clientX, y: clientY }
    const dx = clientX - dragOriginRef.current.x, dy = clientY - dragOriginRef.current.y
    if (dx * dx + dy * dy > DRAG_MOVE_THRESHOLD * DRAG_MOVE_THRESHOLD) dragMovedRef.current = true
    xRef.current = clampX(clientX - PET_WIDTH / 2)
    yRef.current = clampY(clientY - PET_WIDTH / 2)
    setX(xRef.current)
    setY(yRef.current)
  }, [clampX, clampY])
  const endDrag = useCallback((): boolean => {
    const moved = dragMovedRef.current
    dragOriginRef.current = null
    if (draggingRef.current) {
      homeRef.current = { x: xRef.current, y: yRef.current }
      targetRef.current = null
      draggingRef.current = false
      setDragging(false)
      dispatch({ type: 'release', moved })
      onPersist?.(xRef.current, yRef.current)
    }
    return moved
  }, [onPersist, dispatch])
  useEffect(() => () => {
    window.clearTimeout(holdTimer.current)
    window.clearTimeout(bubbleTimer.current)
  }, [])

  return { action, facing, x, y, bubble, dragging, frozen, protected: frozen || interactionProtected(interaction),
    animationVersion: interaction.version + loopNonce, completeAnimation, conversation, wake,
    poke, say, chatter, doWrite, startDrag, dragMove, endDrag, setPos, walkTo, freeze, force }
}
