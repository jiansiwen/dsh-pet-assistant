/**
 * 中国法定节假日离线年表与本地自然日计算。
 * 日期来自已发布通知，不推测未知年份的调休；没有年表时仅退回星期规则。
 */
import type { HolidayDayEntry, HolidayYearTable, OffWorkConfig } from './life-types.ts'

export type HolidayCalendars = Readonly<Partial<Record<number, HolidayYearTable>>>
type LocalDateInput = Date | number

type HolidayPeriod = readonly [name: string, from: string, to: string, workdays: readonly string[]]
interface BuiltinYear {
  publishedAt: number
  sourceUrl: string
  periods: readonly HolidayPeriod[]
}

const BUILTIN_YEARS: Readonly<Record<number, BuiltinYear>> = {
  2026: {
    publishedAt: Date.UTC(2025, 10, 4),
    // 国办发明电〔2025〕7号，中国政府网原文的政府转载。
    sourceUrl: 'https://www.xjyc.gov.cn/ycx/c118339/202511/c9cc6db337d5457a9f3017374839eb49.shtml',
    periods: [
      ['元旦', '2026-01-01', '2026-01-03', ['2026-01-04']],
      ['春节', '2026-02-15', '2026-02-23', ['2026-02-14', '2026-02-28']],
      ['清明节', '2026-04-04', '2026-04-06', []],
      ['劳动节', '2026-05-01', '2026-05-05', ['2026-05-09']],
      ['端午节', '2026-06-19', '2026-06-21', []],
      ['中秋节', '2026-09-25', '2026-09-27', []],
      ['国庆节', '2026-10-01', '2026-10-07', ['2026-09-20', '2026-10-10']],
    ],
  },
  2027: {
    publishedAt: Date.UTC(2026, 10, 5),
    // 国办发明电〔2026〕10号；春节起始日期以更正后的周五为准。
    sourceUrl: 'https://www.gov.cn/gongbao/2026/issue_13106/202611/content_7086651.html',
    periods: [
      ['元旦', '2027-01-01', '2027-01-03', []],
      ['春节', '2027-02-05', '2027-02-13', ['2027-01-31', '2027-02-14']],
      ['清明节', '2027-04-03', '2027-04-05', []],
      ['劳动节', '2027-05-01', '2027-05-05', ['2027-05-08']],
      ['端午节', '2027-06-09', '2027-06-09', []],
      ['中秋节', '2027-09-15', '2027-09-15', []],
      ['国庆节', '2027-10-01', '2027-10-07', ['2027-09-26', '2027-10-09']],
    ],
  },
}

function requireYear(year: number): void {
  if (!Number.isInteger(year) || year < 1 || year > 9999) throw new RangeError('年份须为 1–9999 的整数')
}

function asDate(value: LocalDateInput): Date {
  const date = new Date(value instanceof Date ? value.getTime() : value)
  if (!Number.isFinite(date.getTime())) throw new RangeError('日期无效')
  return date
}

function localMidnight(year: number, monthIndex: number, day: number): Date {
  // setFullYear 避免 new Date(0..99, ...) 被解释为 1900 年起的日期。
  const date = new Date(0)
  date.setHours(0, 0, 0, 0)
  date.setFullYear(year, monthIndex, day)
  return date
}

export function formatLocalDateKey(value: LocalDateInput): string {
  const date = asDate(value)
  requireYear(date.getFullYear())
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function parseLocalDateKey(key: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!match) throw new RangeError('日期须为 YYYY-MM-DD 格式')
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  requireYear(year)
  const date = localMidnight(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new RangeError('日期不存在')
  }
  return date
}

/** 保持本地时刻；不加固定 24 小时，避免夏令时切换后偏移一天或一小时。 */
export function addLocalDays(value: LocalDateInput, days: number): Date {
  if (!Number.isSafeInteger(days)) throw new RangeError('天数须为安全整数')
  const date = asDate(value)
  date.setDate(date.getDate() + days)
  if (!Number.isFinite(date.getTime())) throw new RangeError('日期超出范围')
  return date
}

function calendarDayOrdinal(value: LocalDateInput): number {
  const date = asDate(value)
  const utc = new Date(0)
  utc.setUTCHours(0, 0, 0, 0)
  utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate())
  return utc.getTime() / 86_400_000
}

/** 从 from 到 to 相隔的本地自然日数；同日为 0，早于 from 时为负数。 */
export function diffLocalCalendarDays(from: LocalDateInput, to: LocalDateInput): number {
  return calendarDayOrdinal(to) - calendarDayOrdinal(from)
}

function buildBuiltinYear(year: number): HolidayYearTable {
  const spec = BUILTIN_YEARS[year]
  const days: Record<string, HolidayDayEntry> = {}
  if (spec) {
    for (const [name, from, to, workdays] of spec.periods) {
      const end = parseLocalDateKey(to)
      for (let date = parseLocalDateKey(from); date <= end; date = addLocalDays(date, 1)) {
        const key = formatLocalDateKey(date)
        days[key] = { date: key, name, isOffDay: true }
      }
      for (const key of workdays) days[key] = { date: key, name: `${name}补班`, isOffDay: false }
    }
  }
  return { year, source: 'builtin', updatedAt: spec?.publishedAt ?? 0, days }
}

const builtinTables: Readonly<Record<number, HolidayYearTable>> = Object.fromEntries(
  Object.keys(BUILTIN_YEARS).map(year => [Number(year), buildBuiltinYear(Number(year))]),
)

export function hasBuiltinHolidayYear(year: number): boolean {
  return Object.hasOwn(BUILTIN_YEARS, year)
}

export function getBuiltinHolidaySource(year: number): string | null {
  return BUILTIN_YEARS[year]?.sourceUrl ?? null
}

function cloneTable(table: HolidayYearTable): HolidayYearTable {
  return { ...table, days: Object.fromEntries(Object.entries(table.days).map(([key, value]) => [key, { ...value }])) }
}

export function getBuiltinHolidayYear(year: number): HolidayYearTable {
  requireYear(year)
  return cloneTable(builtinTables[year] ?? buildBuiltinYear(year))
}

function validCalendar(table: HolidayYearTable | undefined, year: number): table is HolidayYearTable {
  if (!table || table.year !== year || !['builtin', 'remote'].includes(table.source)
    || !Number.isFinite(table.updatedAt) || table.updatedAt < 0 || !table.days
    || typeof table.days !== 'object' || Array.isArray(table.days)) return false
  const entries = Object.entries(table.days)
  if (entries.length > 366) return false
  return entries.every(([key, entry]) => {
    try {
      return parseLocalDateKey(key).getFullYear() === year && entry?.date === key
        && typeof entry.name === 'string' && entry.name.trim().length > 0 && entry.name.length <= 100
        && typeof entry.isOffDay === 'boolean'
    } catch { return false }
  })
}

function selectCalendar(year: number, calendars: HolidayCalendars): HolidayYearTable {
  const cached = calendars[year]
  return validCalendar(cached, year) ? cached : builtinTables[year] ?? buildBuiltinYear(year)
}

/** 同步年表整体替换对应内置年表；坏缓存整体拒收，避免混出错误调休。 */
export function resolveYearCalendar(year: number, calendars: HolidayCalendars = {}): HolidayYearTable {
  requireYear(year)
  return cloneTable(selectCalendar(year, calendars))
}

export function isWorkday(value: LocalDateInput, config: OffWorkConfig, calendars: HolidayCalendars = {}): boolean {
  const date = asDate(value)
  const weekday = date.getDay()
  switch (config.workdayMode) {
    case 'statutory': {
      const entry = selectCalendar(date.getFullYear(), calendars).days[formatLocalDateKey(date)]
      return entry ? !entry.isOffDay : weekday >= 1 && weekday <= 5
    }
    case 'mon-fri': return weekday >= 1 && weekday <= 5
    case 'custom': return config.customWorkdays.includes(weekday)
    case 'big-small': {
      if (weekday === 0) return false
      if (weekday !== 6) return true
      const anchor = parseLocalDateKey(config.bigWeekAnchorDate)
      const anchorMonday = addLocalDays(anchor, -((anchor.getDay() + 6) % 7))
      const currentMonday = addLocalDays(date, -((weekday + 6) % 7))
      return (diffLocalCalendarDays(anchorMonday, currentMonday) / 7) % 2 === 0
    }
    default: throw new RangeError('未知工作日模式')
  }
}

export function countWorkdaysInMonth(year: number, monthIndex: number, config: OffWorkConfig,
  calendars: HolidayCalendars = {}): number {
  requireYear(year)
  if (!Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11) throw new RangeError('月份索引须为 0–11')
  const lastDay = localMidnight(year, monthIndex + 1, 0).getDate()
  let count = 0
  for (let day = 1; day <= lastDay; day++) if (isWorkday(localMidnight(year, monthIndex, day), config, calendars)) count++
  return count
}

/** 正在放假时返回今天与 0 天；只查询已知年表，不伪造未来年份的安排。 */
export function nextHoliday(now: LocalDateInput, calendars: HolidayCalendars = {}): { name: string; days: number; date: string } | null {
  const date = asDate(now)
  const todayKey = formatLocalDateKey(date)
  const year = date.getFullYear()
  const years = new Set([year, year + 1, ...Object.keys(BUILTIN_YEARS).map(Number), ...Object.keys(calendars).map(Number)])
  let next: HolidayDayEntry | null = null
  for (const candidateYear of years) {
    if (!Number.isInteger(candidateYear) || candidateYear < year || candidateYear > 9999) continue
    for (const entry of Object.values(selectCalendar(candidateYear, calendars).days)) {
      if (entry.isOffDay && entry.date >= todayKey && (!next || entry.date < next.date)) next = entry
    }
  }
  return next ? { name: next.name, days: diffLocalCalendarDays(date, parseLocalDateKey(next.date)), date: next.date } : null
}

export function nextPaydayDays(now: LocalDateInput, payDay: number): number {
  if (!Number.isInteger(payDay) || payDay < 1 || payDay > 31) throw new RangeError('发薪日须为 1–31')
  const date = asDate(now)
  let month = date.getMonth()
  const candidate = () => localMidnight(date.getFullYear(), month,
    Math.min(payDay, localMidnight(date.getFullYear(), month + 1, 0).getDate()))
  let target = candidate()
  if (diffLocalCalendarDays(date, target) < 0) { month++; target = candidate() }
  return diffLocalCalendarDays(date, target)
}

/** 普通双休显示距周五；调休、大小周或自定义排班显示实际休息前一天。 */
export function nextWeekendInfo(now: LocalDateInput, config: OffWorkConfig,
  calendars: HolidayCalendars = {}): { days: number; label: string } {
  const date = asDate(now)
  if (!isWorkday(date, config, calendars)) return { days: 0, label: '休息日' }
  for (let days = 1; days <= 14; days++) {
    const next = addLocalDays(date, days)
    if (!isWorkday(next, config, calendars)) {
      const lastWorkday = addLocalDays(next, -1)
      return { days: days - 1, label: lastWorkday.getDay() === 5 ? '周五' : '休息前一天' }
    }
  }
  return { days: 0, label: '无休息日' }
}
