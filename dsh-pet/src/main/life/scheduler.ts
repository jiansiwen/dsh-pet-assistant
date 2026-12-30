/**
 * 统一生活提醒调度引擎：单一 setTimeout 驱动 + 插件化提醒源 + 静默闸门 + 休眠防风暴。
 * 不直接依赖 Electron，可注入时钟与定时器供 node --test 确定性单测。
 */
import { randomUUID } from 'node:crypto'
import { addLocalDays, formatLocalDateKey, isWorkday } from '../../shared/cn-holidays.ts'
import {
  REMINDER_LATE_WINDOW_MS,
  computeNextScheduleFireAt,
  computeNextWaterFireAt,
  localTimeAt,
  nextLocalMidnightAt,
  waterAvailableWindows,
} from '../../shared/life-calc.ts'
import type { LifeAlert, LifeAlertActionId } from '../../shared/life-types.ts'
import { LifeStoreError, type LifeStore, type StoredLifeAlert } from './store.ts'

const MINUTE_MS = 60_000
/** 单次最长睡眠上限（30 分钟），兼顾系统时钟跳变、夏令时与 32-bit setTimeout 溢出保护。 */
export const MAX_GUARD_MS = 30 * MINUTE_MS
const SCHEDULER_CURSOR_ID = '__scheduler__'

export interface TimerHandle {
  unref?: () => void
}

export interface AlertRespondPayload {
  amountMl?: number
}

export interface SchedulerContext {
  store: LifeStore
  quiet: boolean
}

export interface ReminderSource {
  readonly id: string
  readonly priority: number
  /** 检查当前时刻应触发或合并的提醒，并在事务内更新游标与提醒账本。 */
  collectDue(now: number, ctx: SchedulerContext): void
  /** 计算本提醒源下一次可能触发的绝对时间戳（毫秒），无计划返回 null。 */
  computeNext(now: number, ctx: SchedulerContext): number | null
  /** 校验待展示提醒对应的底层记录是否仍有效且未过期/未修改。 */
  isAlertValid?(stored: StoredLifeAlert, now: number, ctx: SchedulerContext): boolean
  /** 响应用户互动操作（已喝 / 已完成 / 稍后 10 分钟 / 忽略）。 */
  onRespond(stored: StoredLifeAlert, action: LifeAlertActionId, payload: AlertRespondPayload | undefined,
    now: number, ctx: SchedulerContext): void
  /** 本地跨午夜回调。 */
  onMidnight?(newDayKey: string, now: number, ctx: SchedulerContext): void
}

export interface LifeSchedulerDeps {
  store: LifeStore
  now(): number
  isQuiet(): boolean
  onAlertChange?(alert: LifeAlert | null): void
  onDayRoll?(dayKey: string): void
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}

function summarizeMemoBody(title: string, content: string): string {
  const trimmed = content.trim()
  if (!trimmed || trimmed === title) return '备忘录提醒时间到了。'
  return trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed
}

function formatClock(ts: number): string {
  const date = new Date(ts)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function createWaterSource(): ReminderSource {
  return {
    id: 'water',
    priority: 40,
    collectDue(now, ctx) {
      const config = ctx.store.getWaterConfig()
      const state = ctx.store.getReminderState('water')
      const todayKey = formatLocalDateKey(now)
      if (!config.enabled || state.paused) {
        if (state.nextFireAt !== null || state.snoozedUntil !== null) {
          ctx.store.saveReminderState({ ...state, nextFireAt: null, snoozedUntil: null })
        }
        return
      }
      const todayLogs = ctx.store.listWaterLogs(todayKey, todayKey)
      const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
      const lastLoggedAt = todayLogs[0]?.loggedAt ?? null
      const planState = { ...state, todayTotalMl, lastLoggedAt }

      // 首次初始化或之前被清空时计算首个有效槽位。
      if (state.nextFireAt === null) {
        const nextFireAt = computeNextWaterFireAt(now, config, planState)
        if (nextFireAt !== null) ctx.store.saveReminderState({ ...state, nextFireAt, lastDayKey: todayKey })
        return
      }

      if (state.nextFireAt > now) return

      // 已到点（或休眠期间错过多个槽位）：周期提醒只合并最多 1 次，并立即推进至下一个未来槽。
      const windows = waterAvailableWindows(now, config)
      const inWindow = windows.some(([from, to]) => now >= from && now < to)
      const smartDone = config.scheduleMode === 'smart' && todayTotalMl >= config.dailyGoalMl
      const hasActiveWater = ctx.store.listAlerts(true).some(item => item.alert.source === 'water')

      if (!config.previewOnly && !ctx.quiet && inWindow && !smartDone && !hasActiveWater) {
        const remaining = Math.max(0, config.dailyGoalMl - todayTotalMl)
        const body = remaining > 0
          ? `今日已喝 ${todayTotalMl} ml，距离目标还差 ${remaining} ml，来一杯 ${config.defaultDrinkMl} ml 吧。`
          : `今日已达标（${todayTotalMl} ml），记得少量多次保持水分。`
        ctx.store.enqueueAlert({
          id: randomUUID(),
          source: 'water',
          sourceId: 'water',
          priority: 40,
          title: '该喝水啦！',
          body,
          actions: ['drink', 'snooze10', 'dismiss'],
          quickAmountMl: config.defaultDrinkMl,
          firedAt: now,
        }, `${todayKey}:${state.nextFireAt}`, now, ctx.store.getConfigRevision('water'))
      }

      const nextFireAt = computeNextWaterFireAt(now + 1, config, {
        ...planState,
        lastFiredAt: now,
        snoozedUntil: null,
        nextFireAt: null,
      })
      ctx.store.saveReminderState({
        ...state,
        lastFiredAt: now,
        snoozedUntil: null,
        nextFireAt,
        lastDayKey: todayKey,
      })
    },
    computeNext(now, ctx) {
      const config = ctx.store.getWaterConfig()
      const state = ctx.store.getReminderState('water')
      if (!config.enabled || state.paused) return null
      if (state.nextFireAt !== null && state.nextFireAt > now) return state.nextFireAt
      const todayKey = formatLocalDateKey(now)
      const todayLogs = ctx.store.listWaterLogs(todayKey, todayKey)
      const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
      return computeNextWaterFireAt(now, config, { ...state, todayTotalMl, lastLoggedAt: todayLogs[0]?.loggedAt ?? null })
    },
    isAlertValid(stored, _now, ctx) {
      const config = ctx.store.getWaterConfig()
      const state = ctx.store.getReminderState('water')
      if (!config.enabled || config.previewOnly || state.paused) return false
      if (stored.subjectRevision !== null && stored.subjectRevision !== ctx.store.getConfigRevision('water')) return false
      return true
    },
    onRespond(stored, action, payload, now, ctx) {
      const config = ctx.store.getWaterConfig()
      const state = ctx.store.getReminderState('water')
      const todayKey = formatLocalDateKey(now)
      if (action === 'drink') {
        const amount = payload?.amountMl ?? config.defaultDrinkMl
        ctx.store.addWaterLog(amount, now)
        ctx.store.updateAlert(stored.alert.id, 'done')
        const todayLogs = ctx.store.listWaterLogs(todayKey, todayKey)
        const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
        const nextFireAt = computeNextWaterFireAt(now + 1, config, {
          ...state,
          lastFiredAt: now,
          lastLoggedAt: now,
          snoozedUntil: null,
          nextFireAt: null,
          todayTotalMl,
        })
        ctx.store.saveReminderState({ ...state, lastFiredAt: now, snoozedUntil: null, nextFireAt, lastDayKey: todayKey })
        return
      }
      if (action === 'snooze10') {
        const until = now + config.snoozeMinutes * MINUTE_MS
        ctx.store.updateAlert(stored.alert.id, 'snoozed', until)
        ctx.store.saveReminderState({ ...state, snoozedUntil: until, nextFireAt: until, lastDayKey: todayKey })
        return
      }
      // dismiss 或 complete
      ctx.store.updateAlert(stored.alert.id, action === 'complete' ? 'done' : 'dismissed')
      const todayLogs = ctx.store.listWaterLogs(todayKey, todayKey)
      const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
      const nextFireAt = computeNextWaterFireAt(now + 1, config, {
        ...state,
        lastFiredAt: now,
        snoozedUntil: null,
        nextFireAt: null,
        todayTotalMl,
        lastLoggedAt: todayLogs[0]?.loggedAt ?? null,
      })
      ctx.store.saveReminderState({ ...state, lastFiredAt: now, snoozedUntil: null, nextFireAt, lastDayKey: todayKey })
    },
    onMidnight(newDayKey, now, ctx) {
      const config = ctx.store.getWaterConfig()
      const state = ctx.store.getReminderState('water')
      if (!config.enabled || state.paused) return
      const nextFireAt = computeNextWaterFireAt(now, config, { ...state, snoozedUntil: null, nextFireAt: null, todayTotalMl: 0, lastLoggedAt: null })
      ctx.store.saveReminderState({ ...state, snoozedUntil: null, nextFireAt, lastDayKey: newDayKey })
    },
  }
}

function createOffWorkSource(): ReminderSource {
  return {
    id: 'offwork',
    priority: 60,
    collectDue(now, ctx) {
      const config = ctx.store.getOffWorkConfig()
      const state = ctx.store.getReminderState('offwork')
      if (!config.offworkRemindEnabled) {
        if (state.nextFireAt !== null) ctx.store.saveReminderState({ ...state, nextFireAt: null })
        return
      }
      const calendars = ctx.store.getCalendars()
      const todayKey = formatLocalDateKey(now)
      if (!isWorkday(now, config, calendars) || state.lastDayKey === todayKey) return

      const endAt = localTimeAt(now, config.workEnd)
      if (now < endAt) {
        if (state.nextFireAt !== endAt) ctx.store.saveReminderState({ ...state, nextFireAt: endAt })
        return
      }

      // 下班提醒按工作日合并：仅在未静默且处于 2 小时窗口内弹一次，超时直接翻过今天。
      if (!ctx.quiet && now - endAt <= REMINDER_LATE_WINDOW_MS) {
        ctx.store.enqueueAlert({
          id: randomUUID(),
          source: 'offwork',
          sourceId: 'offwork',
          priority: 60,
          title: '下班时间到啦！',
          body: '今天辛苦了，记得收尾并准备下班休息。',
          actions: ['complete', 'dismiss'],
          firedAt: now,
        }, todayKey, endAt, ctx.store.getConfigRevision('offwork'))
      }
      ctx.store.saveReminderState({ ...state, lastDayKey: todayKey, lastFiredAt: now, nextFireAt: null })
    },
    computeNext(now, ctx) {
      const config = ctx.store.getOffWorkConfig()
      if (!config.offworkRemindEnabled) return null
      const calendars = ctx.store.getCalendars()
      const state = ctx.store.getReminderState('offwork')
      const todayKey = formatLocalDateKey(now)
      for (let offset = 0; offset <= 14; offset++) {
        const day = addLocalDays(now, offset)
        const key = formatLocalDateKey(day)
        if (!isWorkday(day, config, calendars)) continue
        if (key === todayKey && state.lastDayKey === todayKey) continue
        const target = localTimeAt(day.getTime(), config.workEnd)
        if (target > now) return target
      }
      return null
    },
    isAlertValid(stored, _now, ctx) {
      const config = ctx.store.getOffWorkConfig()
      if (!config.offworkRemindEnabled) return false
      if (stored.subjectRevision !== null && stored.subjectRevision !== ctx.store.getConfigRevision('offwork')) return false
      return true
    },
    onRespond(stored, action, _payload, _now, ctx) {
      ctx.store.updateAlert(stored.alert.id, action === 'complete' ? 'done' : 'dismissed')
    },
  }
}

function createScheduleSource(): ReminderSource {
  return {
    id: 'schedule',
    priority: 100,
    collectDue(now, ctx) {
      const offwork = ctx.store.getOffWorkConfig()
      const calendars = ctx.store.getCalendars()
      for (const item of ctx.store.listSchedules(false)) {
        const occ = computeNextScheduleFireAt(now, item, offwork, calendars)
        if (!occ) {
          if (item.nextFireAt !== null) ctx.store.updateScheduleRuntime(item.id, { nextFireAt: null })
          continue
        }
        if (item.nextFireAt !== occ.fireAt) ctx.store.updateScheduleRuntime(item.id, { nextFireAt: occ.fireAt })
        if (occ.fireAt > now) continue

        // 日程提醒无论当前是否静默都先入账，静默解除后在 2 小时窗口内自动补发。
        const timeText = item.allDay ? '全天日程' : `开始时间 ${formatClock(occ.occurrenceAt)}`
        const body = item.notes.trim() ? `${timeText} · ${item.notes.trim().slice(0, 100)}` : timeText
        ctx.store.enqueueAlert({
          id: randomUUID(),
          source: 'schedule',
          sourceId: item.id,
          priority: 100,
          title: `日程提醒：${item.title}`,
          body,
          actions: ['complete', 'snooze10', 'dismiss'],
          firedAt: now,
        }, occ.occurrenceKey, occ.fireAt, item.revision)
      }
    },
    computeNext(now, ctx) {
      const offwork = ctx.store.getOffWorkConfig()
      const calendars = ctx.store.getCalendars()
      let earliest: number | null = null
      for (const item of ctx.store.listSchedules(false)) {
        const occ = computeNextScheduleFireAt(now, item, offwork, calendars)
        if (occ && occ.fireAt > now && (earliest === null || occ.fireAt < earliest)) earliest = occ.fireAt
      }
      return earliest
    },
    isAlertValid(stored, _now, ctx) {
      const item = ctx.store.getSchedule(stored.alert.sourceId)
      if (!item || item.completedAt !== null || item.remindBeforeMin === null) return false
      if (stored.subjectRevision !== null && stored.subjectRevision !== item.revision) return false
      return true
    },
    onRespond(stored, action, _payload, now, ctx) {
      const item = ctx.store.getSchedule(stored.alert.sourceId)
      if (!item) { ctx.store.updateAlert(stored.alert.id, 'dismissed'); return }
      const offwork = ctx.store.getOffWorkConfig()
      const calendars = ctx.store.getCalendars()

      if (action === 'snooze10') {
        const until = now + 10 * MINUTE_MS
        ctx.store.updateScheduleRuntime(item.id, { snoozedUntil: until, nextFireAt: until, lastTriggeredKey: stored.cycleKey })
        ctx.store.updateAlert(stored.alert.id, 'snoozed', until)
        return
      }
      if (action === 'complete' && item.repeat === 'none') {
        ctx.store.updateScheduleRuntime(item.id, {
          completedAt: now,
          nextFireAt: null,
          snoozedUntil: null,
          lastTriggeredKey: stored.cycleKey,
        }, true)
        ctx.store.updateAlert(stored.alert.id, 'done')
        return
      }
      // 重复日程完成本轮，或任意日程忽略本轮：推进周期键并重算下次触发时刻。
      const updated = ctx.store.updateScheduleRuntime(item.id, {
        snoozedUntil: null,
        lastTriggeredKey: stored.cycleKey,
      })
      const next = computeNextScheduleFireAt(now, updated, offwork, calendars)
      ctx.store.updateScheduleRuntime(item.id, { nextFireAt: next?.fireAt ?? null })
      ctx.store.updateAlert(stored.alert.id, action === 'complete' ? 'done' : 'dismissed')
    },
  }
}

function createMemoSource(): ReminderSource {
  return {
    id: 'memo',
    priority: 80,
    collectDue(now, ctx) {
      const cutoff = now - REMINDER_LATE_WINDOW_MS
      for (const memo of ctx.store.listMemos('', false)) {
        if (memo.completedAt !== null || memo.remindAt === null) continue
        if (memo.remindFiredAt !== null && memo.snoozedUntil === null) continue
        const target = memo.snoozedUntil ?? memo.remindAt
        if (target < cutoff || target > now) continue

        ctx.store.enqueueAlert({
          id: randomUUID(),
          source: 'memo',
          sourceId: memo.id,
          priority: 80,
          title: `备忘提醒：${memo.title}`,
          body: summarizeMemoBody(memo.title, memo.content),
          actions: ['complete', 'snooze10', 'dismiss'],
          firedAt: now,
        }, String(memo.remindAt), target, memo.revision)
      }
    },
    computeNext(now, ctx) {
      let earliest: number | null = null
      for (const memo of ctx.store.listMemos('', false)) {
        if (memo.completedAt !== null || memo.remindAt === null) continue
        if (memo.remindFiredAt !== null && memo.snoozedUntil === null) continue
        const target = memo.snoozedUntil ?? memo.remindAt
        if (target > now && (earliest === null || target < earliest)) earliest = target
      }
      return earliest
    },
    isAlertValid(stored, _now, ctx) {
      const memo = ctx.store.getMemo(stored.alert.sourceId)
      if (!memo || memo.completedAt !== null || memo.archivedAt !== null || memo.remindAt === null) return false
      if (stored.subjectRevision !== null && stored.subjectRevision !== memo.revision) return false
      return true
    },
    onRespond(stored, action, _payload, now, ctx) {
      const memo = ctx.store.getMemo(stored.alert.sourceId)
      if (!memo) { ctx.store.updateAlert(stored.alert.id, 'dismissed'); return }
      if (action === 'snooze10') {
        const until = now + 10 * MINUTE_MS
        ctx.store.updateMemoState(memo.id, { snoozedUntil: until })
        ctx.store.updateAlert(stored.alert.id, 'snoozed', until)
        return
      }
      if (action === 'complete') {
        ctx.store.updateMemoState(memo.id, { completedAt: now, remindFiredAt: now, snoozedUntil: null }, true)
        ctx.store.updateAlert(stored.alert.id, 'done')
        return
      }
      ctx.store.updateMemoState(memo.id, { remindFiredAt: now, snoozedUntil: null })
      ctx.store.updateAlert(stored.alert.id, 'dismissed')
    },
  }
}

export class LifeScheduler {
  private readonly deps: LifeSchedulerDeps
  private readonly setTimer: (callback: () => void, delayMs: number) => TimerHandle
  private readonly clearTimer: (handle: TimerHandle) => void
  private readonly sources = new Map<string, ReminderSource>()
  private timer: TimerHandle | null = null
  private started = false
  private disposed = false
  private lastDayKey: string | null = null
  private activeAlert: LifeAlert | null = null
  private nextTimerAt: number | null = null

  constructor(deps: LifeSchedulerDeps) {
    this.deps = deps
    this.setTimer = deps.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
    for (const source of [createScheduleSource(), createMemoSource(), createOffWorkSource(), createWaterSource()]) {
      this.registerSource(source)
    }
  }

  registerSource(source: ReminderSource): void {
    if (!source.id.trim()) throw new LifeStoreError('INVALID_INPUT', '提醒源编号不能为空')
    this.sources.set(source.id, source)
    if (this.started && !this.disposed) this.reconcile()
  }

  getActiveAlert(): LifeAlert | null {
    return this.activeAlert ? { ...this.activeAlert, actions: [...this.activeAlert.actions] } : null
  }

  getNextWakeAt(): number | null {
    return this.nextTimerAt
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    const saved = this.deps.store.getReminderState(SCHEDULER_CURSOR_ID)
    this.lastDayKey = saved.lastDayKey ?? formatLocalDateKey(this.deps.now())
    if (saved.lastDayKey === null) {
      this.deps.store.saveReminderState({ ...saved, lastDayKey: this.lastDayKey })
    }
    this.reconcile()
  }

  reconcile(): LifeAlert | null {
    if (this.disposed) return null
    const now = this.deps.now()
    const todayKey = formatLocalDateKey(now)
    const quiet = this.deps.isQuiet()
    const ctx: SchedulerContext = { store: this.deps.store, quiet }
    let rolledTo: string | null = null

    const nextVisible = this.deps.store.transaction(() => {
      // 1. 跨午夜处理
      if (this.lastDayKey !== null && this.lastDayKey !== todayKey) {
        this.lastDayKey = todayKey
        const cursor = this.deps.store.getReminderState(SCHEDULER_CURSOR_ID)
        this.deps.store.saveReminderState({ ...cursor, lastDayKey: todayKey })
        for (const source of this.sources.values()) source.onMidnight?.(todayKey, now, ctx)
        rolledTo = todayKey
      } else if (this.lastDayKey === null) {
        this.lastDayKey = todayKey
        const cursor = this.deps.store.getReminderState(SCHEDULER_CURSOR_ID)
        this.deps.store.saveReminderState({ ...cursor, lastDayKey: todayKey })
      }

      // 2. 清理超过 2 小时补发窗口的陈旧提醒，并唤醒已到点的贪睡提醒
      this.deps.store.expireAlertsBefore(now - REMINDER_LATE_WINDOW_MS)
      for (const stored of this.deps.store.listAlerts(true)) {
        if (stored.state === 'snoozed' && stored.snoozedUntil !== null && stored.snoozedUntil <= now) {
          this.deps.store.updateAlert(stored.alert.id, 'pending', null)
        }
      }

      // 3. 收集各提醒源当前到点提醒
      for (const source of this.sources.values()) source.collectDue(now, ctx)

      // 4. 校验所有活跃提醒的底层记录有效性，剔除已删/已改/已完成项
      const ready: StoredLifeAlert[] = []
      for (const stored of this.deps.store.listAlerts(true)) {
        if (stored.state === 'snoozed') continue
        const source = this.resolveSource(stored)
        if (source?.isAlertValid && !source.isAlertValid(stored, now, ctx)) {
          this.deps.store.updateAlert(stored.alert.id, 'dismissed')
          continue
        }
        ready.push(stored)
      }

      // 5. 静默期间隐藏气泡，保留事件提醒在 pending 队列中等待解除后展示
      if (quiet) {
        for (const stored of ready) {
          if (stored.state === 'visible') this.deps.store.updateAlert(stored.alert.id, 'pending')
        }
        return null
      }

      if (ready.length === 0) return null

      // 6. 按优先级降序、到期时间升序选择唯一主提醒并附带剩余排队数
      ready.sort((a, b) => b.alert.priority - a.alert.priority || a.dueAt - b.dueAt || a.alert.id.localeCompare(b.alert.id))
      const top = ready[0]!
      const pendingCount = ready.length - 1
      for (let index = 0; index < ready.length; index++) {
        const entry = ready[index]!
        if (index === 0) {
          const decorated: LifeAlert = { ...entry.alert, pendingCount }
          if (entry.state !== 'visible' || entry.alert.pendingCount !== pendingCount) {
            this.deps.store.updateAlert(entry.alert.id, 'visible', null, decorated)
          }
        } else if (entry.state === 'visible') {
          this.deps.store.updateAlert(entry.alert.id, 'pending')
        }
      }
      return { ...top.alert, pendingCount }
    })

    if (rolledTo !== null) this.deps.onDayRoll?.(rolledTo)
    this.publishAlert(nextVisible)
    if (this.started) this.armNextTimer(now, ctx)
    return this.getActiveAlert()
  }

  respondAlert(alertId: string, action: LifeAlertActionId, payload?: AlertRespondPayload): LifeAlert | null {
    if (this.disposed) throw new LifeStoreError('STORAGE_CLOSED', '提醒调度器已停止')
    if (!['drink', 'complete', 'snooze10', 'dismiss'].includes(action)) {
      throw new LifeStoreError('INVALID_INPUT', '提醒操作无效')
    }
    const now = this.deps.now()
    const ctx: SchedulerContext = { store: this.deps.store, quiet: this.deps.isQuiet() }
    this.deps.store.transaction(() => {
      const stored = this.deps.store.getAlert(alertId)
      if (!stored) throw new LifeStoreError('NOT_FOUND', '提醒不存在或已过期')
      if (!['pending', 'visible', 'snoozed'].includes(stored.state)) {
        throw new LifeStoreError('ALREADY_HANDLED', '这条提醒已处理')
      }
      const source = this.resolveSource(stored)
      if (!source) {
        this.deps.store.updateAlert(stored.alert.id, action === 'complete' ? 'done' : 'dismissed')
        return
      }
      source.onRespond(stored, action, payload, now, ctx)
    })
    return this.reconcile()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.started = false
    this.clearCurrentTimer()
    this.activeAlert = null
    this.nextTimerAt = null
  }

  private resolveSource(stored: StoredLifeAlert): ReminderSource | undefined {
    return this.sources.get(stored.alert.sourceId) ?? this.sources.get(stored.alert.source)
  }

  private publishAlert(next: LifeAlert | null): void {
    const prev = this.activeAlert
    const changed = (prev === null) !== (next === null)
      || (prev !== null && next !== null && (
        prev.id !== next.id || prev.pendingCount !== next.pendingCount || prev.body !== next.body || prev.title !== next.title
      ))
    this.activeAlert = next
    if (changed) this.deps.onAlertChange?.(this.getActiveAlert())
  }

  private clearCurrentTimer(): void {
    if (!this.timer) return
    this.clearTimer(this.timer)
    this.timer = null
  }

  private armNextTimer(now: number, ctx: SchedulerContext): void {
    this.clearCurrentTimer()
    let earliest = nextLocalMidnightAt(now)
    for (const source of this.sources.values()) {
      const candidate = source.computeNext(now, ctx)
      if (candidate !== null && candidate > now && candidate < earliest) earliest = candidate
    }
    for (const stored of this.deps.store.listAlerts(true)) {
      if (stored.state === 'snoozed' && stored.snoozedUntil !== null && stored.snoozedUntil > now && stored.snoozedUntil < earliest) {
        earliest = stored.snoozedUntil
      }
    }
    const delay = Math.min(Math.max(1, earliest - now), MAX_GUARD_MS)
    this.nextTimerAt = now + delay
    this.timer = this.setTimer(() => {
      this.timer = null
      this.nextTimerAt = null
      if (!this.disposed) this.reconcile()
    }, delay)
    this.timer.unref?.()
  }
}
