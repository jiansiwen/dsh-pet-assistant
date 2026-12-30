/** 生活功能纯计算：显式注入时间，不访问 Electron、网络、文件或系统时钟。 */
import {
  addLocalDays, countWorkdaysInMonth, diffLocalCalendarDays, formatLocalDateKey,
  isWorkday, nextHoliday, nextPaydayDays, nextWeekendInfo, parseLocalDateKey,
  type HolidayCalendars,
} from './cn-holidays.ts'
import {
  DEFAULT_OFFWORK_CONFIG, type OffWorkConfig, type OffWorkProjection, type ScheduleItem,
  type WaterConfig, type WaterDayStat, type WaterLog, type WaterRuntimeState,
  type WaterStatistics, type WaterStatsQuery,
} from './life-types.ts'

const MINUTE_MS = 60_000
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'] as const
export const REMINDER_LATE_WINDOW_MS = 2 * 60 * MINUTE_MS
export const SMART_WATER_MINUTES = { min: 15, max: 120 } as const

type Span = readonly [from: number, to: number]
export type WaterPlanState = WaterRuntimeState & { todayTotalMl?: number; lastLoggedAt?: number | null }
export interface ScheduleOccurrence { fireAt: number; occurrenceAt: number; occurrenceKey: string }

function checkedNow(now: number): Date {
  const date = new Date(now)
  if (!Number.isFinite(now) || !Number.isFinite(date.getTime())) throw new RangeError('时间戳无效')
  formatLocalDateKey(date)
  return date
}

function positive(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label}须大于 0`)
  return value
}

export function parseTimeMinutes(time: string): number {
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('时间须为 HH:mm 格式')
  const [hour, minute] = time.split(':').map(Number)
  return hour! * 60 + minute!
}

export function localTimeAt(now: number, time: string): number {
  const date = checkedNow(now)
  const minutes = parseTimeMinutes(time)
  date.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0)
  return date.getTime()
}

export function nextLocalMidnightAt(now: number): number {
  const midnight = parseLocalDateKey(formatLocalDateKey(checkedNow(now)))
  return addLocalDays(midnight, 1).getTime() + 50
}

export function formatRemainingTime(ms: number): string {
  if (!Number.isFinite(ms)) throw new RangeError('倒计时时长无效')
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
}

function workingSpan(now: number, start: string, end: string): Span {
  if (parseTimeMinutes(end) <= parseTimeMinutes(start)) throw new RangeError('结束时间须晚于开始时间，不支持跨午夜时间范围')
  return [localTimeAt(now, start), localTimeAt(now, end)]
}

export function computeOffWorkProjection(now: number, config: OffWorkConfig,
  calendars: HolidayCalendars = {}): OffWorkProjection {
  const date = checkedNow(now)
  if (!Number.isFinite(config.incomeAmount) || config.incomeAmount < 0) throw new RangeError('收入金额无效')
  const [start, end] = workingSpan(now, config.workStart, config.workEnd)
  let lunchStart = 0, lunchEnd = 0
  if (config.lunchEnabled) {
    const lunch = workingSpan(now, config.lunchStart, config.lunchEnd)
    lunchStart = Math.max(start, lunch[0])
    lunchEnd = Math.min(end, lunch[1])
  }
  const duration = end - start - Math.max(0, lunchEnd - lunchStart)
  positive(duration, '有效工作时长')
  const workday = isWorkday(date, config, calendars)
  const phase = !workday ? 'off-day' : now < start ? 'before-work' : now >= end ? 'after-work'
    : now >= lunchStart && now < lunchEnd ? 'lunch' : 'working'
  const elapsed = workday ? Math.max(0, Math.min(now, end) - start)
    - Math.max(0, Math.min(now, lunchEnd) - lunchStart) : 0
  const progress = Math.min(1, Math.max(0, elapsed / duration))
  let earnedToday: number
  switch (config.incomeType) {
    case 'daily': earnedToday = config.incomeAmount * progress; break
    case 'hourly': earnedToday = config.incomeAmount * duration / (60 * MINUTE_MS) * progress; break
    case 'monthly': {
      const days = countWorkdaysInMonth(date.getFullYear(), date.getMonth(), config, calendars)
      earnedToday = days > 0 ? config.incomeAmount / days * progress : 0
      break
    }
    default: throw new RangeError('未知收入模式')
  }
  const weekend = nextWeekendInfo(date, config, calendars)
  const remainingMs = phase === 'working' || phase === 'lunch' ? end - now : 0
  return {
    dateKey: formatLocalDateKey(date), isWorkday: workday, phase, remainingMs,
    remainingText: formatRemainingTime(remainingMs), paydayDays: nextPaydayDays(date, config.payDay),
    weekendDays: weekend.days, weekendLabel: weekend.label, nextHoliday: nextHoliday(date, calendars),
    earnedToday, earnedTodayText: earnedToday.toFixed(3), workProgressRatio: progress,
  }
}

/** 把免打扰区间从有效时段中扣除；先合并重叠，避免智能间隔重复扣时。 */
export function waterAvailableWindows(now: number, config: WaterConfig): Span[] {
  checkedNow(now)
  const [from, to] = workingSpan(now, config.workStart, config.workEnd)
  if (!Array.isArray(config.dndRanges) || config.dndRanges.length > 12) throw new RangeError('免打扰时段最多 12 个')
  const dayStart = localTimeAt(now, '00:00')
  const dayEnd = addLocalDays(new Date(dayStart), 1).getTime()
  const quiet: Span[] = []
  for (const range of config.dndRanges) {
    const a = parseTimeMinutes(range.start), b = parseTimeMinutes(range.end)
    if (a === b) throw new RangeError('免打扰开始与结束时间不能相同')
    if (a < b) quiet.push([localTimeAt(now, range.start), localTimeAt(now, range.end)])
    else quiet.push([dayStart, localTimeAt(now, range.end)], [localTimeAt(now, range.start), dayEnd])
  }
  quiet.sort((a, b) => a[0] - b[0])
  const windows: Span[] = []
  let cursor = from
  for (const [a, b] of quiet) {
    const left = Math.max(from, a), right = Math.min(to, b)
    if (right <= left) continue
    if (left > cursor) windows.push([cursor, left])
    cursor = Math.max(cursor, right)
  }
  if (cursor < to) windows.push([cursor, to])
  return windows
}

function alignWaterTime(candidate: number, windows: readonly Span[]): number | null {
  for (const [from, to] of windows) if (candidate < to) return Math.max(from, candidate)
  return null
}

export function computeSmartWaterInterval(now: number, config: WaterConfig, totalMl: number): number | null {
  checkedNow(now)
  positive(config.dailyGoalMl, '每日饮水目标')
  positive(config.defaultDrinkMl, '默认杯量')
  if (!Number.isFinite(totalMl) || totalMl < 0) throw new RangeError('累计饮水量无效')
  const cups = Math.ceil(Math.max(0, config.dailyGoalMl - totalMl) / config.defaultDrinkMl)
  if (cups === 0) return null
  const remainingMinutes = waterAvailableWindows(now, config)
    .reduce((sum, [from, to]) => sum + Math.max(0, to - Math.max(from, now)) / MINUTE_MS, 0)
  if (remainingMinutes <= 0) return null
  return Math.min(SMART_WATER_MINUTES.max, Math.max(SMART_WATER_MINUTES.min, Math.floor(remainingMinutes / cups)))
}

/** 计算未来槽位；是否补发过去槽位由持久化调度游标负责，不以计时 tick 累加。 */
export function computeNextWaterFireAt(now: number, config: WaterConfig, state: WaterPlanState): number | null {
  checkedNow(now)
  if (!config.enabled || state.paused) return null
  if (!['interval', 'fixed', 'smart'].includes(config.scheduleMode)) throw new RangeError('未知喝水提醒模式')
  if (!Number.isInteger(config.intervalMinutes) || config.intervalMinutes < 15 || config.intervalMinutes > 360) {
    throw new RangeError('提醒间隔须为 15–360 分钟')
  }
  const fired = state.lastFiredAt ?? -Infinity, logged = state.lastLoggedAt ?? -Infinity
  for (const value of [state.lastFiredAt, state.lastLoggedAt, state.snoozedUntil]) {
    if (value !== null && value !== undefined && !Number.isFinite(value)) throw new RangeError('提醒游标无效')
  }
  const first = Math.max(now, state.snoozedUntil ?? now)
  const todayKey = formatLocalDateKey(now)
  for (let offset = 0; offset < 2; offset++) {
    const day = addLocalDays(new Date(first), offset).getTime()
    const windows = waterAvailableWindows(day, config)
    if (windows.length === 0) continue
    const lower = offset === 0 ? first : localTimeAt(day, '00:00')
    const total = formatLocalDateKey(day) === todayKey ? state.todayTotalMl ?? 0 : 0
    const interval = config.scheduleMode === 'smart' ? computeSmartWaterInterval(lower, config, total) : config.intervalMinutes
    if (interval === null) continue
    if (offset === 0 && state.snoozedUntil !== null && state.snoozedUntil >= now) {
      const aligned = alignWaterTime(lower, windows)
      if (aligned !== null && aligned > fired) return aligned
    }
    if (config.scheduleMode === 'fixed') {
      if (!Array.isArray(config.fixedTimes) || config.fixedTimes.length > 48) throw new RangeError('固定时间点最多 48 个')
      const workStart = localTimeAt(day, config.workStart), workEnd = localTimeAt(day, config.workEnd)
      const candidates = [...new Set(config.fixedTimes.map(time => localTimeAt(day, time)))].sort((a, b) => a - b)
      for (const candidate of candidates) {
        if (candidate < workStart || candidate >= workEnd) continue
        const aligned = alignWaterTime(candidate, windows)
        if (aligned !== null && aligned >= lower && aligned > Math.max(fired, logged)) return aligned
      }
    } else {
      const base = Math.max(localTimeAt(day, config.workStart), fired, logged)
      const gap = interval * MINUTE_MS
      const slot = Math.max(1, Math.ceil((lower - base) / gap))
      const aligned = alignWaterTime(base + slot * gap, windows)
      if (aligned !== null) return aligned
    }
  }
  return null
}

/** 智能模式的未来计划按每次喝默认一杯估算，实际记录发生后重新计算。 */
export function computeWaterRemainingPlan(now: number, config: WaterConfig, state: WaterPlanState): number[] {
  const todayKey = formatLocalDateKey(checkedNow(now))
  if (!config.enabled || state.paused || (config.scheduleMode === 'smart' && (state.todayTotalMl ?? 0) >= config.dailyGoalMl)) return []
  const windows = waterAvailableWindows(now, config)
  let next = state.nextFireAt !== null && state.nextFireAt >= now && formatLocalDateKey(state.nextFireAt) === todayKey
    && windows.some(([from, to]) => state.nextFireAt! >= from && state.nextFireAt! < to)
    ? state.nextFireAt : computeNextWaterFireAt(now, config, state)
  const plan: number[] = []
  let predicted = { ...state }
  for (let count = 0; count < 96 && next !== null && formatLocalDateKey(next) === todayKey; count++) {
    plan.push(next)
    predicted = { ...predicted, lastFiredAt: next, lastLoggedAt: null, snoozedUntil: null, nextFireAt: null,
      todayTotalMl: (predicted.todayTotalMl ?? 0) + (config.scheduleMode === 'smart' ? config.defaultDrinkMl : 0) }
    next = computeNextWaterFireAt(next + 1, config, predicted)
  }
  return plan
}

function dailyStatistics(from: Date, days: number, logs: readonly Pick<WaterLog, 'dateKey' | 'amountMl'>[],
  defaultGoal: number, dailyGoals: Readonly<Record<string, number>>): WaterDayStat[] {
  positive(defaultGoal, '每日饮水目标')
  const totals = new Map<string, number>()
  for (const log of logs) {
    parseLocalDateKey(log.dateKey)
    positive(log.amountMl, '饮水量')
    totals.set(log.dateKey, (totals.get(log.dateKey) ?? 0) + log.amountMl)
  }
  return Array.from({ length: days }, (_, index) => {
    const day = addLocalDays(from, index), key = formatLocalDateKey(day)
    const goal = positive(dailyGoals[key] ?? defaultGoal, '当日目标'), total = totals.get(key) ?? 0
    return { dateKey: key, weekdayLabel: WEEKDAYS[day.getDay()]!, dayOfMonth: day.getDate(),
      totalMl: total, goalMl: goal, reached: total >= goal, ratio: Math.min(1, total / goal) }
  })
}

export function computeWaterDayStats(now: number, logs: readonly Pick<WaterLog, 'dateKey' | 'amountMl'>[],
  goalMl: number, days = 7, dailyGoals: Readonly<Record<string, number>> = {}): WaterDayStat[] {
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new RangeError('统计天数须为 1–366')
  const today = parseLocalDateKey(formatLocalDateKey(checkedNow(now)))
  return dailyStatistics(addLocalDays(today, 1 - days), days, logs, goalMl, dailyGoals)
}

export function waterStatsRange(query: WaterStatsQuery): { from: number; to: number; fromKey: string; toKey: string; days: number } {
  let from = parseLocalDateKey(query.dateKey), to: Date
  switch (query.view) {
    case 'day': to = addLocalDays(from, 1); break
    case 'week': from = addLocalDays(from, -((from.getDay() + 6) % 7)); to = addLocalDays(from, 7); break
    case 'month': from.setDate(1); to = new Date(from); to.setMonth(to.getMonth() + 1); break
    default: throw new RangeError('未知统计视图')
  }
  return { from: from.getTime(), to: to.getTime(), fromKey: formatLocalDateKey(from),
    toKey: formatLocalDateKey(addLocalDays(to, -1)), days: diffLocalCalendarDays(from, to) }
}

export function computeWaterStatistics(query: WaterStatsQuery, logs: readonly WaterLog[], defaultGoal: number,
  dailyGoals: Readonly<Record<string, number>> = {}): WaterStatistics {
  const range = waterStatsRange(query)
  const selected = logs.filter(log => log.dateKey >= range.fromKey && log.dateKey <= range.toKey)
  const daily = dailyStatistics(new Date(range.from), range.days, selected, defaultGoal, dailyGoals)
  const totalMl = selected.reduce((sum, log) => sum + log.amountMl, 0)
  const goalMl = daily.reduce((sum, day) => sum + day.goalMl, 0)
  const amounts = new Map<number, number>(), hourly = Array<number>(24).fill(0)
  const rhythm = [
    { period: 'morning' as const, label: '上午', rangeLabel: '00:00–12:00', totalMl: 0, ratio: 0 },
    { period: 'afternoon' as const, label: '下午', rangeLabel: '12:00–18:00', totalMl: 0, ratio: 0 },
    { period: 'evening' as const, label: '晚上', rangeLabel: '18:00–24:00', totalMl: 0, ratio: 0 },
  ]
  for (const log of selected) {
    const hour = checkedNow(log.loggedAt).getHours()
    hourly[hour] = hourly[hour]! + log.amountMl
    amounts.set(log.amountMl, (amounts.get(log.amountMl) ?? 0) + 1)
    rhythm[hour < 12 ? 0 : hour < 18 ? 1 : 2]!.totalMl += log.amountMl
  }
  for (const part of rhythm) part.ratio = totalMl > 0 ? part.totalMl / totalMl : 0
  const common = [...amounts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]
  const peak = [...rhythm].sort((a, b) => b.totalMl - a.totalMl)[0]!
  const progressRatio = Math.min(1, totalMl / goalMl)
  const label = query.view === 'day' ? '该日' : query.view === 'week' ? '该周' : '该月'
  return {
    query: { ...query }, fromKey: range.fromKey, toKey: range.toKey, totalMl, goalMl, progressRatio,
    recordCount: selected.length, averageAmountMl: selected.length > 0 ? Math.round(totalMl / selected.length) : 0,
    commonAmountMl: common?.[0] ?? null, commonAmountCount: common?.[1] ?? 0,
    averageDailyMl: totalMl / range.days, reachedDays: daily.filter(day => day.reached).length, totalDays: range.days,
    daily, rhythm,
    buckets: query.view === 'day' ? hourly.map((totalMl, hour) => ({ key: String(hour),
      label: `${String(hour).padStart(2, '0')}:00`, totalMl }))
      : daily.map(day => ({ key: day.dateKey, label: day.dateKey.slice(5), totalMl: day.totalMl })),
    analysis: totalMl === 0 ? '这个周期还没有饮水记录，记录后可查看饮水节奏。'
      : `${label}共记录饮水 ${totalMl} ml，达到目标的 ${Math.round(progressRatio * 100)}%。${peak.label}（${peak.rangeLabel}）饮水量最多。少量多次，按自身需要补水。`,
  }
}

function dateWithClock(base: Date, target: Date): Date {
  const result = new Date(base)
  result.setFullYear(target.getFullYear(), target.getMonth(), target.getDate())
  result.setHours(base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds())
  return result
}

function monthOccurrence(base: Date, offset: number): Date {
  const target = new Date(base)
  target.setDate(1)
  target.setMonth(base.getMonth() + offset)
  const last = new Date(target)
  last.setMonth(last.getMonth() + 1)
  last.setDate(0)
  target.setDate(Math.min(base.getDate(), last.getDate()))
  return target
}

/** 月度重复保留原始日期锚点；幂等键绑定发生日，贪睡不会改变原周期归属。 */
export function computeNextScheduleFireAt(now: number, item: ScheduleItem, config: OffWorkConfig = DEFAULT_OFFWORK_CONFIG,
  calendars: HolidayCalendars = {}): ScheduleOccurrence | null {
  checkedNow(now)
  if (item.completedAt !== null || item.remindBeforeMin === null) return null
  if (!Number.isInteger(item.remindBeforeMin) || item.remindBeforeMin < 0 || item.remindBeforeMin > 525600) {
    throw new RangeError('提前提醒须为 0–525600 分钟')
  }
  const original = checkedNow(item.startAt)
  const base = item.allDay ? new Date(localTimeAt(item.startAt, config.workStart)) : original
  const advance = item.remindBeforeMin * MINUTE_MS, cutoff = now - REMINDER_LATE_WINDOW_MS
  if (item.snoozedUntil !== null) {
    checkedNow(item.snoozedUntil)
    if (item.snoozedUntil >= cutoff) {
      const key = item.lastTriggeredKey ?? formatLocalDateKey(base)
      const occurrenceAt = dateWithClock(base, parseLocalDateKey(key)).getTime()
      return { fireAt: item.snoozedUntil, occurrenceAt, occurrenceKey: key }
    }
  }
  if (item.repeat === 'none') {
    const key = formatLocalDateKey(base), fireAt = base.getTime() - advance
    return key !== item.lastTriggeredKey && fireAt >= cutoff ? { fireAt, occurrenceAt: base.getTime(), occurrenceKey: key } : null
  }
  if (!['daily', 'workdays', 'weekly', 'monthly'].includes(item.repeat)) throw new RangeError('未知日程重复方式')
  const threshold = checkedNow(Math.max(base.getTime(), cutoff + advance))
  const stepDays = item.repeat === 'weekly' ? 7 : 1
  let index = item.repeat === 'monthly'
    ? Math.max(0, (threshold.getFullYear() - base.getFullYear()) * 12 + threshold.getMonth() - base.getMonth())
    : Math.max(0, Math.floor(diffLocalCalendarDays(base, threshold) / stepDays))
  // 日历搜索以一年为上限，空自定义工作日可直接停止，避免无限循环。
  if (item.repeat === 'workdays' && config.workdayMode === 'custom' && config.customWorkdays.length === 0) return null
  const attempts = item.repeat === 'workdays' ? 370 : 3
  for (let count = 0; count < attempts; count++, index++) {
    const occurrence = item.repeat === 'monthly' ? monthOccurrence(base, index) : addLocalDays(base, index * stepDays)
    const key = formatLocalDateKey(occurrence), fireAt = occurrence.getTime() - advance
    if (fireAt < cutoff || key === item.lastTriggeredKey || (item.repeat === 'workdays' && !isWorkday(occurrence, config, calendars))) continue
    return { fireAt, occurrenceAt: occurrence.getTime(), occurrenceKey: key }
  }
  return null
}
