/**
 * 到点自动弹出的桌宠互动提醒气泡。
 *
 * 独立挂载于舞台层、锚定主角色头顶 —— 不侵入 TeamStage 内嵌的 proactive-bubble，
 * 也不碰 proactive-ui.ts（两者都有严格回归单测约束）。
 * 静默双闸门：主进程调度已经拦了一道，这里 quiet 再拦一道，防状态同步窗口期漏弹。
 * 提醒必须显式处置：不接 Esc 忽略，防误触把提醒弄丢。
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { TeamStageHandle } from '../TeamStage.js'
import { PET_WIDTH } from '../pet-metrics.js'
import { overlayPosition } from '../session-view.js'
import { registerPanelHitbox } from '../stage-layout.js'
import type { LifeAlert, LifeAlertActionId } from '../../shared/life-types.ts'
import { getLifeStore } from './useLifeStore.js'

const BUBBLE_HITBOX_KEY = '__life_reminder__'

interface Props {
  stageRef: React.RefObject<TeamStageHandle | null>
  chiefId: string
  /** 专注 / 演示 / 会议录音期间为 true：前端二次闸门，气泡绝不弹出。 */
  quiet: boolean
}

function actionLabel(alert: LifeAlert, action: LifeAlertActionId): string {
  switch (action) {
    case 'drink':
      return `已喝 +${alert.quickAmountMl ?? 250}ml`
    case 'complete':
      return alert.source === 'offwork' ? '收到了' : '已完成'
    case 'snooze10':
      return '稍后 10 分钟'
    case 'dismiss':
      return '忽略'
  }
}

export default function LifeReminderBubble({ stageRef, chiefId, quiet }: Props) {
  const store = getLifeStore()
  const alert = useSyncExternalStore(store.subscribeAlert, store.getAlert)
  const bubbleRef = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const visible = alert !== null && !quiet
  const alertId = alert?.id ?? null

  // 新提醒到达：唤醒 + 戳一下主角色，让表情动作把用户视线带过来。
  useEffect(() => {
    if (!visible || !alertId) return
    setError(null)
    setBusy(false)
    stageRef.current?.wakeOf(chiefId)
    stageRef.current?.pokeOf(chiefId)
  }, [visible, alertId, stageRef, chiefId])

  // 头顶锚定 + 命中盒：与 ChatOverlay 同一套跟随/注销纪律。
  useEffect(() => {
    const element = bubbleRef.current
    if (!visible || !element) return
    const place = () => {
      const anchor = stageRef.current?.anchorPosition(chiefId) ?? stageRef.current?.anchorPosition()
      if (!anchor) {
        element.style.visibility = 'hidden'
        element.style.pointerEvents = 'none'
        registerPanelHitbox(null, BUBBLE_HITBOX_KEY)
        return
      }
      element.style.visibility = ''
      element.style.pointerEvents = ''
      const position = overlayPosition(
        anchor,
        { width: element.offsetWidth, height: element.offsetHeight },
        PET_WIDTH,
        { width: innerWidth, height: innerHeight },
        'top',
      )
      element.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`
      const rect = element.getBoundingClientRect()
      const box = { x1: Math.max(0, rect.left), y1: Math.max(0, rect.top), x2: Math.min(innerWidth, rect.right), y2: Math.min(innerHeight, rect.bottom) }
      registerPanelHitbox(box.x2 > box.x1 && box.y2 > box.y1 ? box : null, BUBBLE_HITBOX_KEY)
    }
    place()
    const stop = stageRef.current?.subscribeAnchor(place)
    const observer = new ResizeObserver(place)
    observer.observe(element)
    window.addEventListener('resize', place)
    return () => { stop?.(); observer.disconnect(); window.removeEventListener('resize', place); registerPanelHitbox(null, BUBBLE_HITBOX_KEY) }
  }, [visible, alertId, stageRef, chiefId])

  const respond = useCallback(async (action: LifeAlertActionId) => {
    if (busy || !alert) return
    setBusy(true)
    setError(null)
    const payload = action === 'drink' ? { amountMl: alert.quickAmountMl ?? 250 } : undefined
    const result = await store.respondAlert(alert.id, action, payload)
    setBusy(false)
    if (result.ok) {
      if (action === 'drink') stageRef.current?.sayTo(chiefId, '咕咚咕咚～真棒！', 2600)
    } else {
      // ALREADY_HANDLED 等：主进程事件会清场，这里只如实提示。
      setError(result.error)
    }
  }, [busy, alert, store, stageRef, chiefId])

  if (!visible || !alert) return null
  return (
    <div ref={bubbleRef} className="life-reminder-bubble" data-interactive role="alertdialog" aria-label={alert.title}>
      <div className="life-reminder-title">
        {alert.title}
        {(alert.pendingCount ?? 0) > 0 && <span className="life-reminder-pending">还有 {alert.pendingCount} 条提醒</span>}
      </div>
      {alert.body && <div className="life-reminder-body">{alert.body}</div>}
      {error && <div className="life-dock-error" role="alert">{error}</div>}
      <div className="life-reminder-actions">
        {alert.actions.map(action => (
          <button
            key={action}
            type="button"
            className={`life-reminder-btn${action === 'drink' || action === 'complete' ? ' is-primary' : ''}`}
            disabled={busy}
            onClick={() => void respond(action)}
          >
            {actionLabel(alert, action)}
          </button>
        ))}
      </div>
    </div>
  )
}