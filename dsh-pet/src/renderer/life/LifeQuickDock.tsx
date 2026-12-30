/**
 * 点击宠物弹出的快捷操作栏：对话 / 喝水 / 下班倒计时 / 速记 / 设置。
 *
 * 锚定与命中盒完全复刻 ChatOverlay 的成熟模式（anchorPosition + subscribeAnchor +
 * ResizeObserver + registerPanelHitbox），不侵入 TeamStage 与 proactive-ui。
 * 秒级徽标只在打开期间挂共享时钟，重渲染止步于这个叶子 —— App 与舞台全程不动。
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { TeamStageHandle } from '../TeamStage.js'
import { registerPanelHitbox } from '../stage-layout.js'
import { getSecondNow, subscribeSecondTick } from './life-clock.js'
import { quickDockButtons, quickDockPosition, quickPopoverPosition, parseCustomAmount, type QuickDockButtonId } from './quick-dock.js'
import { getLifeStore } from './useLifeStore.js'

const DOCK_HITBOX_KEY = '__life_quick_dock__'
const POPOVER_HITBOX_KEY = '__life_quick_popover__'

export type LifeSettingsPage = 'water' | 'offwork' | 'schedule' | 'memo'

interface Props {
  open: boolean
  stageRef: React.RefObject<TeamStageHandle | null>
  /** 当前选中角色：喝水反馈说给谁听。 */
  anchorId: string
  onClose(): void
  onOpenChat(): void
  /** 不传页码进设置中心列表；传页码直达对应详情页；view='all' 要求落地在「全部」视图（右键看全量）。 */
  onOpenSettings(page?: LifeSettingsPage, view?: 'all'): void
}

/** 打开期间每秒醒一次的叶子时钟；关闭即退订，共享时钟随最后一个订阅者停表。 */
function useSecondNow(active: boolean): number {
  const [now, setNow] = useState(getSecondNow)
  useEffect(() => {
    if (!active) return
    setNow(getSecondNow())
    return subscribeSecondTick(() => setNow(getSecondNow()))
  }, [active])
  return now
}

/** datetime-local 输入框的本地格式：YYYY-MM-DDTHH:MM。 */
function localInputValue(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function LifeQuickDock({ open, stageRef, anchorId, onClose, onOpenChat, onOpenSettings }: Props) {
  const store = getLifeStore()
  const water = useSyncExternalStore(store.subscribeWater, store.getWater)
  const offwork = useSyncExternalStore(store.subscribeOffwork, store.getOffwork)
  const secondNow = useSecondNow(open)
  const dockRef = useRef<HTMLDivElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [popover, setPopover] = useState<'schedule' | 'memo' | 'drink' | null>(null)
  const [draft, setDraft] = useState('')
  const [time, setTime] = useState('')
  const [customAmount, setCustomAmount] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 收起时清掉速记态，下次打开是干净的。
  useEffect(() => {
    if (!open) { setPopover(null); setDraft(''); setCustomAmount(''); setError(null); setBusy(false) }
  }, [open])

  // Esc 收起。
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // 锚定 + 命中盒：与 ChatOverlay 同一套跟随/注销纪律。
  useEffect(() => {
    const element = dockRef.current
    if (!open || !element) return
    const place = () => {
      const anchor = stageRef.current?.anchorPosition(anchorId) ?? stageRef.current?.anchorPosition()
      if (!anchor) {
        element.style.visibility = 'hidden'
        element.style.pointerEvents = 'none'
        registerPanelHitbox(null, DOCK_HITBOX_KEY)
        return
      }
      element.style.visibility = ''
      element.style.pointerEvents = ''
      const position = quickDockPosition(
        anchor,
        { width: element.offsetWidth, height: element.offsetHeight },
        { width: innerWidth, height: innerHeight },
      )
      element.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`
      const rect = element.getBoundingClientRect()
      const box = { x1: Math.max(0, rect.left), y1: Math.max(0, rect.top), x2: Math.min(innerWidth, rect.right), y2: Math.min(innerHeight, rect.bottom) }
      registerPanelHitbox(box.x2 > box.x1 && box.y2 > box.y1 ? box : null, DOCK_HITBOX_KEY)
    }
    place()
    const stop = stageRef.current?.subscribeAnchor(place)
    const observer = new ResizeObserver(place)
    observer.observe(element)
    window.addEventListener('resize', place)
    return () => { stop?.(); observer.disconnect(); window.removeEventListener('resize', place); registerPanelHitbox(null, DOCK_HITBOX_KEY) }
  }, [open, stageRef, anchorId])

  // 速记浮框：贴着快捷栏下沿，夹回视口，独立命中盒。
  useEffect(() => {
    const element = popoverRef.current
    if (!popover || !element) return
    const place = () => {
      const dock = dockRef.current?.getBoundingClientRect()
      const desired = { x: dock?.left ?? 8, y: (dock?.bottom ?? 0) + 8 }
      const position = quickPopoverPosition(desired, { width: element.offsetWidth, height: element.offsetHeight }, { width: innerWidth, height: innerHeight })
      element.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`
      const rect = element.getBoundingClientRect()
      const box = { x1: Math.max(0, rect.left), y1: Math.max(0, rect.top), x2: Math.min(innerWidth, rect.right), y2: Math.min(innerHeight, rect.bottom) }
      registerPanelHitbox(box.x2 > box.x1 && box.y2 > box.y1 ? box : null, POPOVER_HITBOX_KEY)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(element)
    window.addEventListener('resize', place)
    return () => { observer.disconnect(); window.removeEventListener('resize', place); registerPanelHitbox(null, POPOVER_HITBOX_KEY) }
  }, [popover])

  /** 记一杯指定容量：右键菜单选档位/自定义，左键走默认杯量。 */
  const drinkAmount = useCallback(async (amountMl: number) => {
    if (busy) return
    setBusy(true)
    setError(null)
    const result = await store.dispatch({ type: 'water.log', amountMl })
    setBusy(false)
    if (result.ok) {
      stageRef.current?.sayTo(anchorId, `咕咚咕咚～+${amountMl}ml`, 2600)
      // 菜单里选完就收场；菜单没开（左键默认杯）则保持快捷栏不动。
      setPopover(v => v === 'drink' ? null : v)
    } else setError(result.error)
  }, [busy, store, stageRef, anchorId])

  const addCustomDrink = useCallback(() => {
    const ml = parseCustomAmount(customAmount)
    if (ml === null) { setError('填 100–2000 的整数毫升'); return }
    void drinkAmount(ml)
  }, [customAmount, drinkAmount])

  const savePopover = useCallback(async () => {
    if (busy) return
    const text = draft.trim()
    if (!text) { setError('先写点内容再保存'); return }
    setBusy(true)
    setError(null)
    let result
    if (popover === 'schedule') {
      const startAt = new Date(time).getTime()
      if (!Number.isFinite(startAt)) { setBusy(false); setError('时间格式不对'); return }
      result = await store.dispatch({ type: 'schedule.upsert', input: { title: text, startAt } })
    } else {
      result = await store.dispatch({ type: 'memo.upsert', input: { content: text } })
    }
    setBusy(false)
    if (result.ok) { setPopover(null); setDraft('') }
    else setError(result.error)
  }, [busy, draft, popover, time, store])

  const onButton = useCallback((id: QuickDockButtonId) => {
    switch (id) {
      case 'chat':
        onOpenChat()
        onClose()
        return
      case 'drink':
        void drinkAmount(water?.config.defaultDrinkMl ?? 250)
        return
      case 'offwork':
        onOpenSettings('offwork')
        onClose()
        return
      case 'schedule':
        setError(null)
        setDraft('')
        setTime(localInputValue(Date.now() + 60 * 60 * 1000))
        setPopover('schedule')
        return
      case 'memo':
        setError(null)
        setDraft('')
        setPopover('memo')
        return
      case 'settings':
        onOpenSettings()
        onClose()
        return
    }
  }, [drinkAmount, water, onClose, onOpenChat, onOpenSettings])

  if (!open) return null
  const buttons = quickDockButtons(water, offwork, secondNow)
  return (
    <>
      <div ref={dockRef} className="life-quick-dock" data-interactive role="toolbar" aria-label="快捷操作">
        {buttons.map(button => (
          <button
            key={button.id}
            type="button"
            className={`life-dock-btn${button.primary ? ' is-primary' : ''}`}
            disabled={button.disabled || (button.id === 'drink' && busy)}
            onClick={() => onButton(button.id)}
            onContextMenu={button.id === 'drink' ? event => {
              // 右键选其他杯量；阻止 Electron 默认右键菜单。
              event.preventDefault()
              if (button.disabled) return
              setError(null)
              setCustomAmount('')
              setPopover(v => v === 'drink' ? null : 'drink')
            } : (button.id === 'schedule' || button.id === 'memo') ? event => {
              // 右键速记按钮：不弹速记框，直达详情页「全部」视图看全量内容。
              event.preventDefault()
              onOpenSettings(button.id as 'schedule' | 'memo', 'all')
              onClose()
            } : undefined}
          >
            <span className="life-dock-label">{button.label}</span>
            {button.badge && <span className="life-dock-badge">{button.badge}</span>}
          </button>
        ))}
        {error && !popover && <div className="life-dock-error" role="alert">{error}</div>}
      </div>
      {popover === 'drink' ? (
        <div ref={popoverRef} className="life-quick-popover" data-interactive role="dialog" aria-label="选择杯量">
          <div className="life-drink-title">喝多少？选一个杯量</div>
          <div className="life-drink-grid">
            {(water?.config.quickAmounts ?? []).map(amount => (
              <button key={amount} type="button" className="life-drink-chip" disabled={busy} onClick={() => void drinkAmount(amount)}>+{amount}ml</button>
            ))}
          </div>
          <div className="life-popover-actions">
            <input
              autoFocus
              className="life-popover-input"
              value={customAmount}
              placeholder="自定义 100–2000ml"
              onChange={event => setCustomAmount(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') addCustomDrink() }}
            />
            <button type="button" className="life-popover-save" disabled={busy} onClick={addCustomDrink}>添加</button>
          </div>
          {error && <div className="life-dock-error" role="alert">{error}</div>}
        </div>
      ) : popover ? (
        <div ref={popoverRef} className="life-quick-popover" data-interactive role="dialog" aria-label={popover === 'schedule' ? '记日程' : '记备忘'}>
          <input
            autoFocus
            className="life-popover-input"
            value={draft}
            placeholder={popover === 'schedule' ? '日程标题，回车保存' : '备忘内容，回车保存'}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') void savePopover() }}
          />
          {popover === 'schedule' && (
            <input className="life-popover-time" type="datetime-local" value={time} onChange={event => setTime(event.target.value)} />
          )}
          {error && <div className="life-dock-error" role="alert">{error}</div>}
          <div className="life-popover-actions">
            <button type="button" className="life-popover-cancel" onClick={() => { setPopover(null); setError(null) }}>取消</button>
            <button type="button" className="life-popover-save" disabled={busy} onClick={() => void savePopover()}>保存</button>
          </div>
        </div>
      ) : null}
    </>
  )
}