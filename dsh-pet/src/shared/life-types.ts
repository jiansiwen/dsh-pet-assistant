/**
 * 桌宠生活与日程子系统（喝水提醒 / 下班倒计时 / 日程 / 备忘录）唯一共享契约。
 * 主进程、Preload、渲染层与插件 DesktopCommands 共用此定义。
 */

export interface WaterDndRange {
  /** 开始时间（HH:mm） */
  start: string
  /** 结束时间（HH:mm） */
  end: string
}

export interface WaterConfig {
  enabled: boolean
  /** 仅预览模式：计算并展示下次计划，但不弹出提醒气泡 */
  previewOnly: boolean
  /** 每日目标（ml），范围 500–8000 */
  dailyGoalMl: number
  /** 提醒间隔（分钟），范围 15–360 */
  intervalMinutes: number
  /** 按间隔或每日固定时间点提醒 */
  scheduleMode: 'interval' | 'fixed' | 'smart'
  /** 固定提醒时间点（HH:mm），由存储层校验、去重与排序 */
  fixedTimes: string[]
  /** 每日提醒开始时间（HH:mm） */
  workStart: string
  /** 每日提醒结束时间（HH:mm） */
  workEnd: string
  /** 免打扰时段列表 */
  dndRanges: WaterDndRange[]
  /** 快捷饮水档位（ml） */
  quickAmounts: number[]
  /** 气泡一键「已喝」与快捷栏默认饮水量（ml） */
  defaultDrinkMl: number
  /** 稍后提醒分钟数（默认 10） */
  snoozeMinutes: number
  /** 是否开启提示音/朗读（受静默闸门约束） */
  soundEnabled: boolean
  /** 到点或打卡时是否联动宠物动作 */
  petActionEnabled: boolean
}

export interface WaterLog {
  id: string
  /** 本地日期键 YYYY-MM-DD */
  dateKey: string
  amountMl: number
  loggedAt: number
}

export interface WaterDayStat {
  dateKey: string
  weekdayLabel: string
  dayOfMonth: number
  totalMl: number
  goalMl: number
  reached: boolean
  /** 0..1 截断比例 */
  ratio: number
}

export type WaterStatsView = 'day' | 'week' | 'month'

export interface WaterStatsQuery {
  view: WaterStatsView
  /** 选中周期内任意一天，格式 YYYY-MM-DD */
  dateKey: string
}

export interface WaterChartBucket {
  key: string
  label: string
  totalMl: number
}

export interface WaterRhythmStat {
  period: 'morning' | 'afternoon' | 'evening'
  label: string
  rangeLabel: string
  totalMl: number
  ratio: number
}

export interface WaterStatistics {
  query: WaterStatsQuery
  fromKey: string
  toKey: string
  totalMl: number
  goalMl: number
  progressRatio: number
  recordCount: number
  averageAmountMl: number
  commonAmountMl: number | null
  commonAmountCount: number
  averageDailyMl: number
  reachedDays: number
  totalDays: number
  daily: WaterDayStat[]
  buckets: WaterChartBucket[]
  rhythm: WaterRhythmStat[]
  /** 本机规则生成的统计解读，不包含医疗诊断 */
  analysis: string
}

export interface WaterRuntimeState {
  paused: boolean
  snoozedUntil: number | null
  nextFireAt: number | null
  lastFiredAt: number | null
}

export interface WaterSnapshot {
  config: WaterConfig
  runtime: WaterRuntimeState
  todayKey: string
  todayTotalMl: number
  remainingMl: number
  /** 0..1 截断比例 */
  progressRatio: number
  todayLogs: WaterLog[]
  canUndo: boolean
  last7Days: WaterDayStat[]
  reachedDays7: number
  last30Days: WaterDayStat[]
  reachedDays30: number
  /** 今天尚未到达的预计提醒时间，配置或饮水记录变化后重算 */
  todayRemainingPlan: number[]
  /** 智能模式计算出的当前间隔，其他模式为 null */
  smartIntervalMinutes: number | null
}

export type WorkdayMode = 'statutory' | 'mon-fri' | 'big-small' | 'custom'
export type IncomeType = 'daily' | 'monthly' | 'hourly'

export interface OffWorkConfig {
  workdayMode: WorkdayMode
  /** 大小周大周（单休周六上班）基准日期 YYYY-MM-DD */
  bigWeekAnchorDate: string
  /** 自定义工作日星期列表（0=周日 .. 6=周六） */
  customWorkdays: number[]
  /** 上班时间（HH:mm） */
  workStart: string
  /** 下班时间（HH:mm） */
  workEnd: string
  /** 是否扣除午休时间 */
  lunchEnabled: boolean
  lunchStart: string
  lunchEnd: string
  /** 每月发薪日（1–31） */
  payDay: number
  incomeType: IncomeType
  incomeAmount: number
  /** 外观卡片样式索引（0–4） */
  themeIndex: number
  /** 下班到点是否弹桌宠气泡提醒 */
  offworkRemindEnabled: boolean
}

export interface HolidayDayEntry {
  /** YYYY-MM-DD */
  date: string
  /** 节日或调休名称（如「元旦」「春节」「春节补班」） */
  name: string
  /** true=放假休息日，false=法定调休补班工作日 */
  isOffDay: boolean
}

export interface HolidayYearTable {
  year: number
  source: 'builtin' | 'remote'
  updatedAt: number
  days: Record<string, HolidayDayEntry>
}

export interface HolidaySyncStatus {
  year: number
  source: 'builtin' | 'remote'
  syncedAt: number | null
  lastError: string | null
}

export type OffWorkPhase = 'working' | 'lunch' | 'before-work' | 'after-work' | 'off-day'

export interface OffWorkProjection {
  dateKey: string
  isWorkday: boolean
  phase: OffWorkPhase
  /** 距今日下班剩余毫秒数（非上班中或已下班为 0） */
  remainingMs: number
  /** HH:MM:SS 格式文本 */
  remainingText: string
  /** 距下次发薪日天数（0 表示今天发薪） */
  paydayDays: number
  /** 距本周五/下一个休息日天数 */
  weekendDays: number
  weekendLabel: string
  nextHoliday: { name: string; days: number; date: string } | null
  earnedToday: number
  /** 固定 3 位小数，如 30.945 */
  earnedTodayText: string
  /** 今日工作进度 0..1 */
  workProgressRatio: number
}

export type ScheduleRepeat = 'none' | 'daily' | 'workdays' | 'weekly' | 'monthly'

export interface ScheduleItem {
  id: string
  title: string
  notes: string
  allDay: boolean
  startAt: number
  endAt: number | null
  repeat: ScheduleRepeat
  /** 提前提醒分钟数（0=准点，null=不提醒） */
  remindBeforeMin: number | null
  nextFireAt: number | null
  snoozedUntil: number | null
  lastTriggeredKey: string | null
  completedAt: number | null
  revision: number
  createdAt: number
  updatedAt: number
}

export interface ScheduleInput {
  id?: string
  title: string
  notes?: string
  allDay?: boolean
  startAt: number
  endAt?: number | null
  repeat?: ScheduleRepeat
  remindBeforeMin?: number | null
  revision?: number
}

export interface MemoItem {
  id: string
  title: string
  content: string
  pinned: boolean
  completedAt: number | null
  archivedAt: number | null
  remindAt: number | null
  remindFiredAt: number | null
  snoozedUntil: number | null
  revision: number
  createdAt: number
  updatedAt: number
}

export interface MemoInput {
  id?: string
  title?: string
  content: string
  pinned?: boolean
  remindAt?: number | null
  revision?: number
}

export type LifeAlertSource = 'water' | 'offwork' | 'schedule' | 'memo'
export type LifeAlertActionId = 'drink' | 'complete' | 'snooze10' | 'dismiss'

export interface LifeAlert {
  id: string
  source: LifeAlertSource
  sourceId: string
  priority: number
  title: string
  body: string
  actions: LifeAlertActionId[]
  quickAmountMl?: number
  /** 队列中其余待展示提醒数量 */
  pendingCount?: number
  firedAt: number
}

export interface OffWorkSnapshot {
  config: OffWorkConfig
  calendars: Record<number, HolidayYearTable>
  syncStatus: HolidaySyncStatus
}

export interface LifeSnapshot {
  water: WaterSnapshot
  offwork: OffWorkSnapshot
  schedules: ScheduleItem[]
  memos: MemoItem[]
  activeAlert: LifeAlert | null
  serverNow: number
}

export type LifeDomain = 'water' | 'offwork' | 'schedule' | 'memo' | 'all' | 'day-roll'

export type LifeEvent =
  | { type: 'changed'; domain: LifeDomain; snapshot: LifeSnapshot }
  | { type: 'alert'; alert: LifeAlert | null }
  | { type: 'day-roll'; dayKey: string; snapshot: LifeSnapshot }

export type LifeAction =
  | { type: 'snapshot' }
  | { type: 'summary.ai' }
  | { type: 'water.status' }
  | { type: 'water.stats'; query: WaterStatsQuery }
  | { type: 'water.resetToday' }
  | { type: 'water.clearAll' }
  | { type: 'offwork.overview' }
  | { type: 'water.log'; amountMl: number }
  | { type: 'water.delete'; id: string }
  | { type: 'water.undo' }
  | { type: 'water.updateConfig'; patch: Partial<WaterConfig> }
  | { type: 'water.snooze'; minutes?: number }
  | { type: 'water.pause'; paused: boolean }
  | { type: 'offwork.updateConfig'; patch: Partial<OffWorkConfig> }
  | { type: 'offwork.syncHolidays'; year?: number }
  | { type: 'schedule.list'; includeCompleted?: boolean }
  | { type: 'schedule.upsert'; input: ScheduleInput }
  | { type: 'schedule.delete'; id: string }
  | { type: 'schedule.toggleDone'; id: string; done?: boolean }
  | { type: 'memo.list'; query?: string; includeArchived?: boolean }
  | { type: 'memo.upsert'; input: MemoInput }
  | { type: 'memo.delete'; id: string }
  | { type: 'memo.togglePin'; id: string; pinned?: boolean }
  | { type: 'memo.toggleDone'; id: string; done?: boolean }
  | { type: 'memo.toggleArchive'; id: string; archived?: boolean }

export type LifeActionResult<T = unknown> =
  | { ok: true; data: T; snapshot?: LifeSnapshot }
  | { ok: false; error: string; code?: string }

export const DEFAULT_WATER_CONFIG: WaterConfig = {
  enabled: true,
  previewOnly: false,
  dailyGoalMl: 2000,
  intervalMinutes: 60,
  scheduleMode: 'interval',
  fixedTimes: [],
  workStart: '09:00',
  workEnd: '18:00',
  dndRanges: [{ start: '12:00', end: '13:00' }],
  quickAmounts: [150, 250, 350, 500, 750, 1000],
  defaultDrinkMl: 250,
  snoozeMinutes: 10,
  soundEnabled: false,
  petActionEnabled: true,
}

export const DEFAULT_OFFWORK_CONFIG: OffWorkConfig = {
  workdayMode: 'statutory',
  bigWeekAnchorDate: '2026-01-05',
  customWorkdays: [1, 2, 3, 4, 5],
  workStart: '09:00',
  workEnd: '18:00',
  lunchEnabled: true,
  lunchStart: '12:00',
  lunchEnd: '13:00',
  payDay: 16,
  incomeType: 'daily',
  incomeAmount: 100,
  themeIndex: 0,
  offworkRemindEnabled: true,
}
