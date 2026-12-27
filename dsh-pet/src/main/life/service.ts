/**
 * 桌宠生活与日程统一服务层：装配 WAL 存储、节假日同步与单定时器调度引擎。
 * 供渲染层 IPC 与插件 DesktopCommands 共用，不直接依赖 Electron。
 */
import path from 'node:path'
import { addLocalDays, formatLocalDateKey, parseLocalDateKey, resolveYearCalendar } from '../../shared/cn-holidays.ts'
import {
  computeNextScheduleFireAt,
  computeNextWaterFireAt,
  computeOffWorkProjection,
  computeSmartWaterInterval,
  computeWaterDayStats,
  computeWaterRemainingPlan,
  computeWaterStatistics,
  waterStatsRange,
} from '../../shared/life-calc.ts'
import type {
  HolidayYearTable,
  LifeAction,
  LifeActionResult,
  LifeAlert,
  LifeAlertActionId,
  LifeDomain,
  LifeEvent,
  LifeSnapshot,
  OffWorkSnapshot,
  WaterSnapshot,
} from '../../shared/life-types.ts'
import { HolidaySync, type HolidaySyncDeps } from './holiday-sync.ts'
import { LifeScheduler, type AlertRespondPayload, type TimerHandle } from './scheduler.ts'
import { LifeStore, LifeStoreError } from './store.ts'

export interface LifeServiceDeps {
  /** SQLite 路径（可传 ':memory:' 供测试）或 userData 目录（传 userDataDir 时自动使用 life-assistant.sqlite）。 */
  filename?: string
  userDataDir?: string
  now?: () => number
  isQuiet: () => boolean
  emit?: (event: LifeEvent) => void
  /** 破坏性清理（重置今日/清空全部喝水数据）必须经过本地原生二次确认。 */
  confirmDestructive?: (title: string, detail: string) => Promise<boolean>
  fetcher?: HolidaySyncDeps['fetcher']
  holidayTimeoutMs?: number
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle
  clearTimer?: (handle: TimerHandle) => void
}

export interface DispatchOptions {
  signal?: AbortSignal
  origin?: 'ui' | 'ai'
}

const MINUTE_MS = 60_000

const ACTION_FIELDS: Record<LifeAction['type'], readonly string[]> = {
  snapshot: [], 'summary.ai': [], 'water.status': [], 'offwork.overview': [],
  'water.stats': ['query'], 'water.log': ['amountMl'], 'water.delete': ['id'], 'water.undo': [],
  'water.updateConfig': ['patch'], 'water.snooze': ['minutes'], 'water.pause': ['paused'],
  'water.resetToday': [], 'water.clearAll': [], 'offwork.updateConfig': ['patch'],
  'offwork.syncHolidays': ['year'], 'schedule.list': ['includeCompleted'], 'schedule.upsert': ['input'],
  'schedule.delete': ['id'], 'schedule.toggleDone': ['id', 'done'],
  'memo.list': ['query', 'includeArchived'], 'memo.upsert': ['input'], 'memo.delete': ['id'],
  'memo.togglePin': ['id', 'pinned'], 'memo.toggleDone': ['id', 'done'], 'memo.toggleArchive': ['id', 'archived'],
}

function validateAction(action: LifeAction): void {
  const fields = ACTION_FIELDS[action.type]
  if (!fields) throw new LifeStoreError('UNKNOWN_ACTION', '不支持的生活操作')
  const raw = action as unknown as Record<string, unknown>
  if (Array.isArray(action) || Object.keys(raw).some(key => key !== 'type' && !fields.includes(key))) {
    throw new LifeStoreError('INVALID_INPUT', '操作包含未知字段')
  }
  for (const key of ['done', 'pinned', 'archived', 'paused', 'includeCompleted', 'includeArchived']) {
    if (key in raw && typeof raw[key] !== 'boolean') throw new LifeStoreError('INVALID_INPUT', `${key}须为开关值`)
  }
  for (const key of ['patch', 'input']) {
    if (fields.includes(key) && (!raw[key] || typeof raw[key] !== 'object' || Array.isArray(raw[key]))) {
      throw new LifeStoreError('INVALID_INPUT', `${key}须为对象`)
    }
  }
  if (fields.includes('id') && (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 200)) {
    throw new LifeStoreError('INVALID_INPUT', '记录编号无效')
  }
}

function fail(error: unknown): { ok: false; error: string; code?: string } {
  if (error instanceof LifeStoreError) return { ok: false, error: error.message, code: error.code }
  if (error instanceof Error) return { ok: false, error: error.message, code: 'ERROR' }
  return { ok: false, error: String(error), code: 'ERROR' }
}

export class LifeService {
  readonly store: LifeStore
  readonly holidaySync: HolidaySync
  readonly scheduler: LifeScheduler
  private readonly now: () => number
  private readonly emit?: (event: LifeEvent) => void
  private readonly confirmDestructive?: (title: string, detail: string) => Promise<boolean>
  private disposed = false

  constructor(deps: LifeServiceDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.emit = deps.emit
    this.confirmDestructive = deps.confirmDestructive
    const dbPath = deps.filename ?? (deps.userDataDir ? path.join(deps.userDataDir, 'life-assistant.sqlite') : ':memory:')
    this.store = new LifeStore(dbPath, this.now)
    this.holidaySync = new HolidaySync({
      store: this.store,
      now: this.now,
      fetcher: deps.fetcher,
      timeoutMs: deps.holidayTimeoutMs,
    })
    this.scheduler = new LifeScheduler({
      store: this.store,
      now: this.now,
      isQuiet: deps.isQuiet,
      onAlertChange: alert => { this.emit?.({ type: 'alert', alert }) },
      onDayRoll: dayKey => {
        if (!this.disposed) this.emit?.({ type: 'day-roll', dayKey, snapshot: this.getSnapshot() })
      },
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
    })
  }

  start(): void {
    if (this.disposed) return
    this.scheduler.start()
  }

  reconcile(): LifeAlert | null {
    if (this.disposed) return null
    return this.scheduler.reconcile()
  }

  getWaterSnapshot(): WaterSnapshot {
    const now = this.now()
    const todayKey = formatLocalDateKey(now)
    const config = this.store.getWaterConfig()
    const runtime = this.store.getWaterRuntime()
    const start30Key = formatLocalDateKey(addLocalDays(parseLocalDateKey(todayKey), -29))
    const logs30 = this.store.listWaterLogs(start30Key, todayKey)
    const dailyGoals = this.store.getDailyGoals(start30Key, todayKey)
    const todayLogs = logs30.filter(item => item.dateKey === todayKey)
    const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
    const lastLoggedAt = todayLogs[0]?.loggedAt ?? null
    const remainingMl = Math.max(0, config.dailyGoalMl - todayTotalMl)
    const progressRatio = Math.min(1, todayTotalMl / config.dailyGoalMl)
    const last7Days = computeWaterDayStats(now, logs30, config.dailyGoalMl, 7, dailyGoals)
    const last30Days = computeWaterDayStats(now, logs30, config.dailyGoalMl, 30, dailyGoals)
    const planState = { ...runtime, todayTotalMl, lastLoggedAt }
    const todayRemainingPlan = computeWaterRemainingPlan(now, config, planState)
    const smartIntervalMinutes = config.scheduleMode === 'smart'
      ? computeSmartWaterInterval(now, config, todayTotalMl)
      : null

    return {
      config,
      runtime,
      todayKey,
      todayTotalMl,
      remainingMl,
      progressRatio,
      todayLogs,
      canUndo: this.store.canUndoWater(),
      last7Days,
      reachedDays7: last7Days.filter(day => day.reached).length,
      last30Days,
      reachedDays30: last30Days.filter(day => day.reached).length,
      todayRemainingPlan,
      smartIntervalMinutes,
    }
  }

  getOffWorkSnapshot(): OffWorkSnapshot {
    const now = this.now()
    const year = new Date(now).getFullYear()
    const config = this.store.getOffWorkConfig()
    const cached = this.store.getCalendars()
    const calendars: Record<number, HolidayYearTable> = {
      ...cached,
      [year]: resolveYearCalendar(year, cached),
      [year + 1]: resolveYearCalendar(year + 1, cached),
    }
    return {
      config,
      calendars,
      syncStatus: this.holidaySync.getStatus(year),
    }
  }

  getSnapshot(): LifeSnapshot {
    const now = this.now()
    return {
      water: this.getWaterSnapshot(),
      offwork: this.getOffWorkSnapshot(),
      schedules: this.store.listSchedules(true),
      memos: this.store.listMemos('', true),
      activeAlert: this.scheduler.getActiveAlert(),
      serverNow: now,
    }
  }

  getAiSummary(): Record<string, unknown> {
    const now = this.now()
    const water = this.getWaterSnapshot()
    const offwork = this.getOffWorkSnapshot()
    const projection = computeOffWorkProjection(now, offwork.config, offwork.calendars)
    const schedules = this.store.listSchedules(false).slice(0, 20)
    const memos = this.store.listMemos('', false).slice(0, 20)
    return {
      now,
      todayKey: water.todayKey,
      water: {
        todayTotalMl: water.todayTotalMl,
        dailyGoalMl: water.config.dailyGoalMl,
        remainingMl: water.remainingMl,
        progressPercent: Math.round(water.progressRatio * 100),
        reachedDays7: water.reachedDays7,
        nextRemindAt: water.runtime.nextFireAt,
        paused: water.runtime.paused,
        enabled: water.config.enabled,
        scheduleMode: water.config.scheduleMode,
        smartIntervalMinutes: water.smartIntervalMinutes,
      },
      offwork: {
        ...projection,
        workStart: offwork.config.workStart,
        workEnd: offwork.config.workEnd,
        workdayMode: offwork.config.workdayMode,
        payDay: offwork.config.payDay,
      },
      upcomingSchedules: schedules.map(item => ({
        id: item.id,
        title: item.title,
        startAt: item.startAt,
        allDay: item.allDay,
        repeat: item.repeat,
        remindBeforeMin: item.remindBeforeMin,
        revision: item.revision,
      })),
      activeMemos: memos.map(item => ({
        id: item.id,
        title: item.title,
        content: item.content.slice(0, 200),
        pinned: item.pinned,
        done: item.completedAt !== null,
        remindAt: item.remindAt,
        revision: item.revision,
      })),
      activeAlert: this.scheduler.getActiveAlert(),
    }
  }

  respondAlert(alertId: string, action: LifeAlertActionId, payload?: AlertRespondPayload): LifeActionResult<LifeAlert | null> {
    if (this.disposed) return { ok: false, error: '生活服务已停止', code: 'STORAGE_CLOSED' }
    try {
      const stored = this.store.getAlert(alertId)
      const domain: LifeDomain = stored?.alert.source ?? 'all'
      const next = this.scheduler.respondAlert(alertId, action, payload)
      const snapshot = this.getSnapshot()
      this.emit?.({ type: 'changed', domain, snapshot })
      return { ok: true, data: next, snapshot }
    } catch (error) {
      return fail(error)
    }
  }

  async dispatch(action: LifeAction, options: DispatchOptions = {}): Promise<LifeActionResult> {
    if (this.disposed) return { ok: false, error: '生活服务已停止', code: 'STORAGE_CLOSED' }
    if (!action || typeof action !== 'object' || typeof action.type !== 'string') {
      return { ok: false, error: '操作指令无效', code: 'INVALID_INPUT' }
    }

    try {
      this.checkActive(options.signal)
      validateAction(action)
      switch (action.type) {
        case 'snapshot':
          return { ok: true, data: this.getSnapshot() }

        case 'summary.ai':
          return { ok: true, data: this.getAiSummary() }

        case 'water.status':
          return { ok: true, data: this.getWaterSnapshot() }

        case 'water.stats': {
          const range = waterStatsRange(action.query)
          const logs = this.store.listWaterLogs(range.fromKey, range.toKey)
          const goals = this.store.getDailyGoals(range.fromKey, range.toKey)
          const config = this.store.getWaterConfig()
          return { ok: true, data: computeWaterStatistics(action.query, logs, config.dailyGoalMl, goals) }
        }

        case 'water.log': {
          const created = this.store.addWaterLog(action.amountMl)
          this.refreshWaterCursor(created.loggedAt)
          return this.finishMutation('water', created)
        }

        case 'water.delete': {
          this.store.deleteWaterLog(action.id)
          this.refreshWaterCursor()
          return this.finishMutation('water', { deleted: true })
        }

        case 'water.undo': {
          const changed = this.store.undoWater()
          this.refreshWaterCursor()
          return this.finishMutation('water', { changed })
        }

        case 'water.updateConfig': {
          const updated = this.store.updateWaterConfig(action.patch)
          this.refreshWaterCursor()
          return this.finishMutation('water', updated)
        }

        case 'water.snooze': {
          const config = this.store.getWaterConfig()
          const minutes = action.minutes ?? config.snoozeMinutes
          if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 120) {
            throw new LifeStoreError('INVALID_INPUT', '稍后提醒须为 1–120 分钟的整数')
          }
          const now = this.now()
          const until = now + minutes * MINUTE_MS
          const state = this.store.getReminderState('water')
          this.store.saveReminderState({ ...state, paused: false, snoozedUntil: until, nextFireAt: until, lastDayKey: formatLocalDateKey(now) })
          return this.finishMutation('water', { snoozedUntil: until })
        }

        case 'water.pause': {
          if (typeof action.paused !== 'boolean') throw new LifeStoreError('INVALID_INPUT', '暂停参数无效')
          const state = this.store.getReminderState('water')
          const now = this.now()
          const nextFireAt = action.paused ? null : this.computeFreshWaterNext(now, { ...state, paused: false, snoozedUntil: null })
          this.store.saveReminderState({ ...state, paused: action.paused, snoozedUntil: null, nextFireAt, lastDayKey: formatLocalDateKey(now) })
          if (action.paused) this.store.cancelSourceAlerts('water', 'water')
          return this.finishMutation('water', { paused: action.paused, nextFireAt })
        }

        case 'water.resetToday': {
          if (options.origin === 'ai') {
            return { ok: false, error: '清空今日喝水记录属于破坏性操作，请在桌宠设置页手动确认执行', code: 'CONFIRM_REQUIRED' }
          }
          const confirmed = await this.confirmDestructive?.('重置今日饮水记录', '将清空今天的所有喝水记录（可随后点击撤销恢复）。确定继续吗？')
          this.checkActive(options.signal)
          if (confirmed !== true) return { ok: false, error: '已取消重置今日喝水记录', code: 'CANCELLED' }
          const removed = this.store.resetTodayWater()
          this.refreshWaterCursor()
          return this.finishMutation('water', { removed })
        }

        case 'water.clearAll': {
          if (options.origin === 'ai') {
            return { ok: false, error: '清除全部喝水数据属于不可撤销操作，请在桌宠设置页手动确认执行', code: 'CONFIRM_REQUIRED' }
          }
          const confirmed = await this.confirmDestructive?.('清除所有喝水数据', '将永久删除所有历史喝水记录并恢复喝水默认设置，且不可撤销（不影响日程、备忘录与下班设置）。确定继续吗？')
          this.checkActive(options.signal)
          if (confirmed !== true) return { ok: false, error: '已取消清除喝水数据', code: 'CANCELLED' }
          this.store.clearWaterData()
          this.refreshWaterCursor()
          return this.finishMutation('water', { cleared: true })
        }

        case 'offwork.overview': {
          const offwork = this.getOffWorkSnapshot()
          const projection = computeOffWorkProjection(this.now(), offwork.config, offwork.calendars)
          return { ok: true, data: { ...offwork, projection } }
        }

        case 'offwork.updateConfig': {
          const updated = this.store.updateOffWorkConfig(action.patch)
          this.recomputeSchedulesNext()
          return this.finishMutation('offwork', updated)
        }

        case 'offwork.syncHolidays': {
          const targetYear = action.year ?? new Date(this.now()).getFullYear()
          const result = await this.holidaySync.sync(targetYear, options.signal)
          this.checkActive(options.signal)
          if (result.ok) {
            this.recomputeSchedulesNext()
            const snapshot = this.afterMutate('offwork')
            return { ok: true, data: result, snapshot }
          }
          return { ok: false, error: result.error, code: 'SYNC_FAILED' }
        }

        case 'schedule.list':
          return { ok: true, data: this.store.listSchedules(action.includeCompleted ?? true) }

        case 'schedule.upsert': {
          const saved = this.store.upsertSchedule(action.input)
          return this.finishMutation('schedule', saved)
        }

        case 'schedule.delete': {
          this.store.deleteSchedule(action.id)
          return this.finishMutation('schedule', { deleted: true })
        }

        case 'schedule.toggleDone': {
          const current = this.store.getSchedule(action.id)
          if (!current) throw new LifeStoreError('NOT_FOUND', '日程不存在')
          const done = action.done ?? (current.completedAt === null)
          const now = this.now()
          const nextCompletedAt = done ? now : null
          const next = done
            ? null
            : computeNextScheduleFireAt(now, { ...current, completedAt: null, snoozedUntil: null }, this.store.getOffWorkConfig(), this.store.getCalendars())?.fireAt ?? null
          const updated = this.store.updateScheduleRuntime(current.id, {
            completedAt: nextCompletedAt,
            snoozedUntil: null,
            nextFireAt: next,
          }, true)
          if (done) this.store.cancelSourceAlerts('schedule', current.id)
          return this.finishMutation('schedule', updated)
        }

        case 'memo.list':
          return { ok: true, data: this.store.listMemos(action.query ?? '', action.includeArchived ?? true) }

        case 'memo.upsert': {
          const saved = this.store.upsertMemo(action.input)
          return this.finishMutation('memo', saved)
        }

        case 'memo.delete': {
          this.store.deleteMemo(action.id)
          return this.finishMutation('memo', { deleted: true })
        }

        case 'memo.togglePin': {
          const current = this.store.getMemo(action.id)
          if (!current) throw new LifeStoreError('NOT_FOUND', '备忘录不存在')
          const updated = this.store.updateMemoState(current.id, { pinned: action.pinned ?? !current.pinned }, true)
          return this.finishMutation('memo', updated)
        }

        case 'memo.toggleDone': {
          const current = this.store.getMemo(action.id)
          if (!current) throw new LifeStoreError('NOT_FOUND', '备忘录不存在')
          const done = action.done ?? (current.completedAt === null)
          const updated = this.store.updateMemoState(current.id, {
            completedAt: done ? this.now() : null,
            snoozedUntil: null,
          }, true)
          if (done) this.store.cancelSourceAlerts('memo', current.id)
          return this.finishMutation('memo', updated)
        }

        case 'memo.toggleArchive': {
          const current = this.store.getMemo(action.id)
          if (!current) throw new LifeStoreError('NOT_FOUND', '备忘录不存在')
          const archived = action.archived ?? (current.archivedAt === null)
          const updated = this.store.updateMemoState(current.id, {
            archivedAt: archived ? this.now() : null,
            snoozedUntil: null,
          }, true)
          if (archived) this.store.cancelSourceAlerts('memo', current.id)
          return this.finishMutation('memo', updated)
        }

        default:
          return { ok: false, error: '不支持的生活操作', code: 'UNKNOWN_ACTION' }
      }
    } catch (error) {
      return fail(error)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try { this.scheduler.dispose() } catch { /* 退出时静默兜底 */ }
    try { this.holidaySync.dispose() } catch { /* 退出时静默兜底 */ }
    try { this.store.close() } catch { /* 退出时静默兜底 */ }
  }

  private checkActive(signal?: AbortSignal): void {
    if (this.disposed) throw new LifeStoreError('STORAGE_CLOSED', '生活服务已停止')
    if (signal?.aborted) throw new LifeStoreError('CANCELLED', '操作已取消，未继续执行')
  }

  private computeFreshWaterNext(now: number, state: ReturnType<LifeStore['getReminderState']>, lastLoggedAtOverride?: number): number | null {
    const config = this.store.getWaterConfig()
    if (!config.enabled || state.paused) return null
    const todayKey = formatLocalDateKey(now)
    const todayLogs = this.store.listWaterLogs(todayKey, todayKey)
    const todayTotalMl = todayLogs.reduce((sum, item) => sum + item.amountMl, 0)
    const lastLoggedAt = lastLoggedAtOverride ?? todayLogs[0]?.loggedAt ?? null
    return computeNextWaterFireAt(now, config, { ...state, todayTotalMl, lastLoggedAt })
  }

  private refreshWaterCursor(lastLoggedAtOverride?: number): void {
    const now = this.now()
    const state = this.store.getReminderState('water')
    const nextFireAt = this.computeFreshWaterNext(now, { ...state, snoozedUntil: null }, lastLoggedAtOverride)
    this.store.saveReminderState({ ...state, snoozedUntil: null, nextFireAt, lastDayKey: formatLocalDateKey(now) })
  }

  private recomputeSchedulesNext(): void {
    const now = this.now()
    const offwork = this.store.getOffWorkConfig()
    const calendars = this.store.getCalendars()
    this.store.transaction(() => {
      for (const item of this.store.listSchedules(false)) {
        const occ = computeNextScheduleFireAt(now, item, offwork, calendars)
        const nextFireAt = occ?.fireAt ?? null
        if (item.nextFireAt !== nextFireAt) this.store.updateScheduleRuntime(item.id, { nextFireAt })
      }
    })
  }

  private afterMutate(domain: LifeDomain): LifeSnapshot {
    this.scheduler.reconcile()
    const snapshot = this.getSnapshot()
    this.emit?.({ type: 'changed', domain, snapshot })
    return snapshot
  }

  private finishMutation<T>(domain: LifeDomain, data: T): LifeActionResult<T> {
    const snapshot = this.afterMutate(domain)
    return { ok: true, data, snapshot }
  }
}

export function createLifeService(deps: LifeServiceDeps): LifeService {
  return new LifeService(deps)
}
