/** 独立生活数据库：同步短事务、参数化查询与单写入者；不依赖 Electron。 */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { formatLocalDateKey, parseLocalDateKey, resolveYearCalendar } from '../../shared/cn-holidays.ts'
import { computeNextScheduleFireAt, computeOffWorkProjection, parseTimeMinutes, waterAvailableWindows } from '../../shared/life-calc.ts'
import {
  DEFAULT_OFFWORK_CONFIG, DEFAULT_WATER_CONFIG, type HolidayYearTable, type LifeAlert,
  type MemoInput, type MemoItem, type OffWorkConfig, type ScheduleInput, type ScheduleItem,
  type WaterConfig, type WaterLog, type WaterRuntimeState,
} from '../../shared/life-types.ts'

type Row = Record<string, unknown>
type Bind = string | number | null
export type AlertState = 'pending' | 'visible' | 'snoozed' | 'done' | 'dismissed' | 'expired'
export interface StoredLifeAlert {
  alert: LifeAlert
  cycleKey: string
  dueAt: number
  state: AlertState
  snoozedUntil: number | null
  subjectRevision: number | null
  updatedAt: number
}
export interface ReminderState extends WaterRuntimeState { sourceId: string; lastDayKey: string | null }
export interface HolidayCache { table: HolidayYearTable; sourceUrl: string; etag: string | null; fetchedAt: number }

export class LifeStoreError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.name = 'LifeStoreError'; this.code = code }
}

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LifeStoreError('INVALID_INPUT', '参数须为对象')
  return value as Row
}
function allowKeys(value: Row, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new LifeStoreError('INVALID_INPUT', '参数包含未知字段')
}
function int(value: unknown, from: number, to: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < from || value > to) {
    throw new LifeStoreError('INVALID_INPUT', `${label}须为 ${from}–${to} 的整数`)
  }
  return value
}
function bool(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new LifeStoreError('INVALID_INPUT', `${label}须为开关值`)
  return value
}
function text(value: unknown, limit: number, label: string, empty = false): string {
  if (typeof value !== 'string' || value.length > limit || (!empty && !value.trim())) {
    throw new LifeStoreError('INVALID_INPUT', `${label}不能为空或超过 ${limit} 个字符`)
  }
  return value
}
function timestamp(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new LifeStoreError('INVALID_INPUT', `${label}无效`)
  formatLocalDateKey(value)
  return value
}
function nullableTime(value: unknown, label: string): number | null { return value === null ? null : timestamp(value, label) }
function json<T>(value: unknown): T {
  if (typeof value !== 'string') throw new LifeStoreError('CORRUPT_DATA', '数据库中的结构化数据无效，未覆盖原数据')
  try { return JSON.parse(value) as T } catch { throw new LifeStoreError('CORRUPT_DATA', '数据库内容不可解析，未覆盖原数据') }
}
function n(row: Row, key: string): number { return Number(row[key]) }
function nt(row: Row, key: string): number | null { return row[key] === null ? null : n(row, key) }
function st(row: Row, key: string): string | null { return row[key] === null ? null : String(row[key]) }

export function normalizeWaterConfig(value: unknown): WaterConfig {
  const patch = object(value)
  allowKeys(patch, Object.keys(DEFAULT_WATER_CONFIG))
  const merged = { ...DEFAULT_WATER_CONFIG, ...patch }
  const ranges = merged.dndRanges
  if (!Array.isArray(ranges) || ranges.length > 12) throw new LifeStoreError('INVALID_INPUT', '免打扰时段最多 12 个')
  if (!Array.isArray(merged.quickAmounts) || merged.quickAmounts.length < 1 || merged.quickAmounts.length > 12) {
    throw new LifeStoreError('INVALID_INPUT', '快捷杯量须为 1–12 个')
  }
  if (!Array.isArray(merged.fixedTimes) || merged.fixedTimes.length > 48) throw new LifeStoreError('INVALID_INPUT', '固定时间点最多 48 个')
  if (typeof merged.scheduleMode !== 'string' || !['interval', 'fixed', 'smart'].includes(merged.scheduleMode)) throw new LifeStoreError('INVALID_INPUT', '喝水提醒模式无效')
  const result: WaterConfig = {
    enabled: bool(merged.enabled, '提醒功能'), previewOnly: bool(merged.previewOnly, '仅预览'),
    dailyGoalMl: int(merged.dailyGoalMl, 500, 8000, '饮水目标'), intervalMinutes: int(merged.intervalMinutes, 15, 360, '提醒间隔'),
    scheduleMode: merged.scheduleMode as WaterConfig['scheduleMode'],
    workStart: text(merged.workStart, 5, '提醒开始时间'), workEnd: text(merged.workEnd, 5, '提醒结束时间'),
    dndRanges: ranges.map(raw => {
      const range = object(raw); allowKeys(range, ['start', 'end'])
      return { start: text(range.start, 5, '免打扰开始时间'), end: text(range.end, 5, '免打扰结束时间') }
    }),
    fixedTimes: [...new Set(merged.fixedTimes.map(time => text(time, 5, '固定时间点')))].sort(),
    quickAmounts: [...new Set(merged.quickAmounts.map(amount => int(amount, 100, 2000, '快捷杯量')))],
    defaultDrinkMl: int(merged.defaultDrinkMl, 100, 2000, '默认杯量'), snoozeMinutes: int(merged.snoozeMinutes, 1, 120, '稍后提醒分钟数'),
    soundEnabled: bool(merged.soundEnabled, '声音提醒'), petActionEnabled: bool(merged.petActionEnabled, '宠物动作'),
  }
  for (const time of result.fixedTimes) {
    const minutes = parseTimeMinutes(time)
    if (minutes < parseTimeMinutes(result.workStart) || minutes >= parseTimeMinutes(result.workEnd)) {
      throw new LifeStoreError('INVALID_INPUT', '固定时间点须在提醒时间范围内')
    }
  }
  if (result.enabled && result.scheduleMode === 'fixed' && result.fixedTimes.length === 0) {
    throw new LifeStoreError('INVALID_INPUT', '固定时间点模式至少需要一个提醒时间')
  }
  waterAvailableWindows(new Date(2026, 0, 5).getTime(), result)
  return result
}

export function normalizeOffWorkConfig(value: unknown): OffWorkConfig {
  const patch = object(value)
  allowKeys(patch, Object.keys(DEFAULT_OFFWORK_CONFIG))
  const merged = { ...DEFAULT_OFFWORK_CONFIG, ...patch }
  if (typeof merged.workdayMode !== 'string' || !['statutory', 'mon-fri', 'big-small', 'custom'].includes(merged.workdayMode)) throw new LifeStoreError('INVALID_INPUT', '工作日模式无效')
  if (typeof merged.incomeType !== 'string' || !['daily', 'monthly', 'hourly'].includes(merged.incomeType)) throw new LifeStoreError('INVALID_INPUT', '收入模式无效')
  if (!Array.isArray(merged.customWorkdays) || merged.customWorkdays.length > 7) throw new LifeStoreError('INVALID_INPUT', '自定义工作日无效')
  if (typeof merged.incomeAmount !== 'number' || !Number.isFinite(merged.incomeAmount) || merged.incomeAmount < 0 || merged.incomeAmount > 1_000_000_000) {
    throw new LifeStoreError('INVALID_INPUT', '收入金额须为 0–10 亿')
  }
  const result: OffWorkConfig = {
    workdayMode: merged.workdayMode as OffWorkConfig['workdayMode'],
    bigWeekAnchorDate: text(merged.bigWeekAnchorDate, 10, '大小周基准日'),
    customWorkdays: [...new Set(merged.customWorkdays.map(day => int(day, 0, 6, '工作日星期')))].sort(),
    workStart: text(merged.workStart, 5, '上班时间'), workEnd: text(merged.workEnd, 5, '下班时间'),
    lunchEnabled: bool(merged.lunchEnabled, '午休'), lunchStart: text(merged.lunchStart, 5, '午休开始时间'),
    lunchEnd: text(merged.lunchEnd, 5, '午休结束时间'), payDay: int(merged.payDay, 1, 31, '发薪日'),
    incomeType: merged.incomeType as OffWorkConfig['incomeType'], incomeAmount: merged.incomeAmount,
    themeIndex: int(merged.themeIndex, 0, 4, '外观样式'), offworkRemindEnabled: bool(merged.offworkRemindEnabled, '下班提醒'),
  }
  parseLocalDateKey(result.bigWeekAnchorDate)
  parseTimeMinutes(result.lunchStart); parseTimeMinutes(result.lunchEnd)
  computeOffWorkProjection(new Date(2026, 0, 5, 10).getTime(), result)
  return result
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS life_config (
 key TEXT PRIMARY KEY, value_json TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS water_logs (
 id TEXT PRIMARY KEY, date_key TEXT NOT NULL, amount_ml INTEGER NOT NULL CHECK(amount_ml BETWEEN 100 AND 2000),
 logged_at INTEGER NOT NULL, undone_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_water_logs_date ON water_logs(date_key,undone_at,logged_at);
CREATE TABLE IF NOT EXISTS water_daily_goals (date_key TEXT PRIMARY KEY, goal_ml INTEGER NOT NULL CHECK(goal_ml BETWEEN 500 AND 8000)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS water_undo (
 id INTEGER PRIMARY KEY AUTOINCREMENT, date_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('add','delete','reset')),
 record_ids_json TEXT NOT NULL, created_at INTEGER NOT NULL, consumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS schedules (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER,
 all_day INTEGER NOT NULL CHECK(all_day IN (0,1)), repeat_rule TEXT NOT NULL, remind_before_min INTEGER,
 next_fire_at INTEGER, snoozed_until INTEGER, last_triggered_key TEXT, completed_at INTEGER,
 revision INTEGER NOT NULL CHECK(revision>0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_fire ON schedules(next_fire_at) WHERE completed_at IS NULL AND next_fire_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS memos (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, pinned INTEGER NOT NULL CHECK(pinned IN (0,1)),
 completed_at INTEGER, archived_at INTEGER, remind_at INTEGER, remind_fired_at INTEGER, snoozed_until INTEGER,
 revision INTEGER NOT NULL CHECK(revision>0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memos_list ON memos(archived_at,pinned DESC,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memos_remind ON memos(remind_at) WHERE archived_at IS NULL AND completed_at IS NULL AND remind_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS holiday_cache (year INTEGER PRIMARY KEY, payload_json TEXT NOT NULL, source TEXT NOT NULL, etag TEXT, fetched_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reminder_state (
 source_id TEXT PRIMARY KEY, next_fire_at INTEGER, snoozed_until INTEGER, paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 last_fired_at INTEGER, last_day_key TEXT
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS life_alerts (
 id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, cycle_key TEXT NOT NULL, state TEXT NOT NULL,
 payload_json TEXT NOT NULL, due_at INTEGER NOT NULL, snoozed_until INTEGER, subject_revision INTEGER, updated_at INTEGER NOT NULL,
 UNIQUE(source,source_id,cycle_key)
);
CREATE INDEX IF NOT EXISTS idx_life_alerts_ready ON life_alerts(state,due_at);
`

export class LifeStore {
  readonly filename: string
  private readonly now: () => number
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private closed = false
  private inTransaction = false

  constructor(filename: string, now: () => number) {
    this.filename = filename
    this.now = now
    if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(filename)
    try {
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version > 1) throw new LifeStoreError('UNSUPPORTED_SCHEMA', '生活数据库来自更新版本，未修改原数据')
      if (filename !== ':memory:') chmodSync(filename, 0o600)
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
      this.transaction(() => {
        this.db.exec(SCHEMA)
        for (const [key, value] of [['water', DEFAULT_WATER_CONFIG], ['offwork', DEFAULT_OFFWORK_CONFIG]] as const) {
          this.run('INSERT OR IGNORE INTO life_config VALUES (?,?,1,?)', key, JSON.stringify(value), this.time())
        }
        if (version === 0) this.db.exec('PRAGMA user_version=1')
      })
    } catch (error) { this.db.close(); this.closed = true; throw error }
  }

  private time(): number { return timestamp(this.now(), '当前时间') }
  private today(): string { return formatLocalDateKey(this.time()) }
  private statement(sql: string): StatementSync {
    if (this.closed) throw new LifeStoreError('STORAGE_CLOSED', '生活数据库已关闭')
    let statement = this.statements.get(sql)
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement) }
    return statement
  }
  private get(sql: string, ...args: Bind[]): Row | undefined { return this.statement(sql).get(...args) }
  private all(sql: string, ...args: Bind[]): Row[] { return this.statement(sql).all(...args) }
  private run(sql: string, ...args: Bind[]): number { return Number(this.statement(sql).run(...args).changes) }

  transaction<T>(operation: () => T): T {
    if (this.closed) throw new LifeStoreError('STORAGE_CLOSED', '生活数据库已关闭')
    if (this.inTransaction) return operation()
    this.db.exec('BEGIN IMMEDIATE')
    this.inTransaction = true
    try {
      const result = operation()
      if (result && typeof result === 'object' && 'then' in result) throw new LifeStoreError('ASYNC_TRANSACTION', '数据库事务不能包含异步操作')
      this.db.exec('COMMIT')
      return result
    } catch (error) { this.db.exec('ROLLBACK'); throw error } finally { this.inTransaction = false }
  }

  close(): void { if (!this.closed) { this.db.close(); this.closed = true; this.statements.clear() } }
  getWaterConfig(): WaterConfig { return normalizeWaterConfig(json(this.get('SELECT value_json FROM life_config WHERE key=?', 'water')?.value_json)) }
  getOffWorkConfig(): OffWorkConfig { return normalizeOffWorkConfig(json(this.get('SELECT value_json FROM life_config WHERE key=?', 'offwork')?.value_json)) }
  getConfigRevision(key: 'water' | 'offwork'): number { return n(this.get('SELECT revision FROM life_config WHERE key=?', key)!, 'revision') }

  private writeConfig(key: 'water' | 'offwork', value: WaterConfig | OffWorkConfig, expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== this.getConfigRevision(key)) throw new LifeStoreError('STALE_REVISION', '配置已变化，请刷新后重试')
    this.run('UPDATE life_config SET value_json=?,revision=revision+1,updated_at=? WHERE key=?', JSON.stringify(value), this.time(), key)
  }
  updateWaterConfig(patch: Partial<WaterConfig>, expectedRevision?: number): WaterConfig {
    return this.transaction(() => {
      const next = normalizeWaterConfig({ ...this.getWaterConfig(), ...object(patch) })
      this.writeConfig('water', next, expectedRevision)
      this.ensureDailyGoal(this.today(), next.dailyGoalMl, true)
      this.cancelSourceAlerts('water', 'water')
      return next
    })
  }
  updateOffWorkConfig(patch: Partial<OffWorkConfig>, expectedRevision?: number): OffWorkConfig {
    return this.transaction(() => {
      const next = normalizeOffWorkConfig({ ...this.getOffWorkConfig(), ...object(patch) })
      this.writeConfig('offwork', next, expectedRevision)
      this.cancelSourceAlerts('offwork', 'offwork')
      return next
    })
  }

  ensureDailyGoal(dateKey: string, goalMl = this.getWaterConfig().dailyGoalMl, overwrite = false): void {
    parseLocalDateKey(dateKey); int(goalMl, 500, 8000, '当日目标')
    this.run(overwrite ? 'INSERT INTO water_daily_goals VALUES (?,?) ON CONFLICT(date_key) DO UPDATE SET goal_ml=excluded.goal_ml'
      : 'INSERT OR IGNORE INTO water_daily_goals VALUES (?,?)', dateKey, goalMl)
  }
  getDailyGoals(fromKey: string, toKey: string): Record<string, number> {
    parseLocalDateKey(fromKey); parseLocalDateKey(toKey)
    return Object.fromEntries(this.all('SELECT * FROM water_daily_goals WHERE date_key>=? AND date_key<=?', fromKey, toKey)
      .map(row => [String(row.date_key), n(row, 'goal_ml')]))
  }
  private waterRow(row: Row): WaterLog { return { id: String(row.id), dateKey: String(row.date_key), amountMl: n(row, 'amount_ml'), loggedAt: n(row, 'logged_at') } }
  listWaterLogs(fromKey?: string, toKey?: string): WaterLog[] {
    if (fromKey !== undefined) parseLocalDateKey(fromKey)
    if (toKey !== undefined) parseLocalDateKey(toKey)
    return this.all('SELECT * FROM water_logs WHERE undone_at IS NULL AND (? IS NULL OR date_key>=?) AND (? IS NULL OR date_key<=?) ORDER BY logged_at DESC,id',
      fromKey ?? null, fromKey ?? null, toKey ?? null, toKey ?? null).map(row => this.waterRow(row))
  }
  private waterUndo(kind: 'add' | 'delete' | 'reset', ids: string[]): void {
    this.run('INSERT INTO water_undo(date_key,kind,record_ids_json,created_at) VALUES (?,?,?,?)', this.today(), kind, JSON.stringify(ids), this.time())
  }
  addWaterLog(amountMl: number, loggedAt = this.time()): WaterLog {
    int(amountMl, 100, 2000, '饮水量'); timestamp(loggedAt, '饮水记录时间')
    return this.transaction(() => {
      const record = { id: randomUUID(), dateKey: formatLocalDateKey(loggedAt), amountMl, loggedAt }
      this.run('INSERT INTO water_logs(id,date_key,amount_ml,logged_at) VALUES (?,?,?,?)', record.id, record.dateKey, amountMl, loggedAt)
      this.ensureDailyGoal(record.dateKey)
      this.waterUndo('add', [record.id])
      return record
    })
  }
  deleteWaterLog(id: string): void {
    text(id, 200, '饮水记录编号')
    this.transaction(() => {
      if (this.run('UPDATE water_logs SET undone_at=? WHERE id=? AND undone_at IS NULL', this.time(), id) !== 1) throw new LifeStoreError('NOT_FOUND', '饮水记录不存在或已删除')
      this.waterUndo('delete', [id])
    })
  }
  canUndoWater(): boolean { return !!this.get('SELECT id FROM water_undo WHERE date_key=? AND consumed_at IS NULL LIMIT 1', this.today()) }
  undoWater(): number {
    return this.transaction(() => {
      const action = this.get('SELECT * FROM water_undo WHERE date_key=? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1', this.today())
      if (!action) throw new LifeStoreError('NO_UNDO', '今天没有可撤销的饮水操作')
      const ids = json<unknown>(action.record_ids_json)
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new LifeStoreError('CORRUPT_DATA', '饮水撤销记录损坏')
      let changed = 0
      for (const id of ids) changed += this.run('UPDATE water_logs SET undone_at=? WHERE id=?', action.kind === 'add' ? this.time() : null, id)
      this.run('UPDATE water_undo SET consumed_at=? WHERE id=?', this.time(), n(action, 'id'))
      return changed
    })
  }
  resetTodayWater(): number {
    return this.transaction(() => {
      const ids = this.listWaterLogs(this.today(), this.today()).map(log => log.id)
      this.run('UPDATE water_logs SET undone_at=? WHERE date_key=? AND undone_at IS NULL', this.time(), this.today())
      if (ids.length) this.waterUndo('reset', ids)
      this.cancelSourceAlerts('water', 'water')
      return ids.length
    })
  }
  clearWaterData(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM water_logs; DELETE FROM water_undo; DELETE FROM water_daily_goals; DELETE FROM life_alerts WHERE source='water'; DELETE FROM reminder_state WHERE source_id='water'")
      this.writeConfig('water', normalizeWaterConfig({}))
    })
    if (!this.inTransaction && this.filename !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  }

  getReminderState(sourceId: string): ReminderState {
    text(sourceId, 200, '提醒源编号')
    const row = this.get('SELECT * FROM reminder_state WHERE source_id=?', sourceId)
    return row ? { sourceId, paused: n(row, 'paused') === 1, nextFireAt: nt(row, 'next_fire_at'), snoozedUntil: nt(row, 'snoozed_until'),
      lastFiredAt: nt(row, 'last_fired_at'), lastDayKey: st(row, 'last_day_key') }
      : { sourceId, paused: false, nextFireAt: null, snoozedUntil: null, lastFiredAt: null, lastDayKey: null }
  }
  getWaterRuntime(): WaterRuntimeState {
    const { sourceId: _sourceId, lastDayKey: _lastDayKey, ...state } = this.getReminderState('water')
    return state
  }
  saveReminderState(state: ReminderState): void {
    text(state.sourceId, 200, '提醒源编号'); bool(state.paused, '暂停状态')
    for (const value of [state.nextFireAt, state.snoozedUntil, state.lastFiredAt]) nullableTime(value, '提醒游标')
    if (state.lastDayKey !== null) parseLocalDateKey(state.lastDayKey)
    this.run('INSERT INTO reminder_state VALUES (?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET next_fire_at=excluded.next_fire_at,snoozed_until=excluded.snoozed_until,paused=excluded.paused,last_fired_at=excluded.last_fired_at,last_day_key=excluded.last_day_key',
      state.sourceId, state.nextFireAt, state.snoozedUntil, Number(state.paused), state.lastFiredAt, state.lastDayKey)
  }

  private scheduleRow(row: Row): ScheduleItem {
    return { id: String(row.id), title: String(row.title), notes: String(row.notes), startAt: n(row, 'start_at'), endAt: nt(row, 'end_at'),
      allDay: n(row, 'all_day') === 1, repeat: row.repeat_rule as ScheduleItem['repeat'], remindBeforeMin: nt(row, 'remind_before_min'),
      nextFireAt: nt(row, 'next_fire_at'), snoozedUntil: nt(row, 'snoozed_until'), lastTriggeredKey: st(row, 'last_triggered_key'),
      completedAt: nt(row, 'completed_at'), revision: n(row, 'revision'), createdAt: n(row, 'created_at'), updatedAt: n(row, 'updated_at') }
  }
  getSchedule(id: string): ScheduleItem | null {
    text(id, 200, '日程编号')
    const row = this.get('SELECT * FROM schedules WHERE id=?', id)
    return row ? this.scheduleRow(row) : null
  }
  listSchedules(includeCompleted = true): ScheduleItem[] {
    return this.all('SELECT * FROM schedules WHERE (?=1 OR completed_at IS NULL) ORDER BY start_at,id', Number(includeCompleted)).map(row => this.scheduleRow(row))
  }
  upsertSchedule(input: ScheduleInput): ScheduleItem {
    const raw = object(input)
    allowKeys(raw, ['id', 'title', 'notes', 'allDay', 'startAt', 'endAt', 'repeat', 'remindBeforeMin', 'revision'])
    if (input.id !== undefined) text(input.id, 200, '日程编号')
    return this.transaction(() => {
      const old = input.id ? this.getSchedule(input.id) : null
      if (old && input.revision !== old.revision) throw new LifeStoreError('STALE_REVISION', '日程已变化，请刷新后重试')
      if (!old && input.revision !== undefined) throw new LifeStoreError('NOT_FOUND', '日程已删除或不存在')
      const startAt = timestamp(input.startAt, '开始时间'), endAt = input.endAt === undefined ? old?.endAt ?? null : nullableTime(input.endAt, '结束时间')
      if (endAt !== null && endAt < startAt) throw new LifeStoreError('INVALID_INPUT', '日程结束时间不能早于开始时间')
      const repeat = input.repeat ?? old?.repeat ?? 'none'
      if (!['none', 'daily', 'workdays', 'weekly', 'monthly'].includes(repeat)) throw new LifeStoreError('INVALID_INPUT', '日程重复方式无效')
      const before = input.remindBeforeMin === undefined ? (old ? old.remindBeforeMin : 0) : input.remindBeforeMin
      if (before !== null) int(before, 0, 525600, '提前提醒分钟数')
      const allDay = input.allDay === undefined ? old?.allDay ?? false : bool(input.allDay, '全天日程')
      const clockChanged = !old || old.startAt !== startAt || old.repeat !== repeat || old.remindBeforeMin !== before || old.allDay !== allDay
      const record: ScheduleItem = { id: input.id ?? randomUUID(), title: text(input.title, 200, '日程标题').trim(),
        notes: text(input.notes ?? old?.notes ?? '', 5000, '日程备注', true), startAt, endAt, allDay, repeat, remindBeforeMin: before,
        nextFireAt: null, snoozedUntil: null, lastTriggeredKey: clockChanged ? null : old.lastTriggeredKey,
        completedAt: old?.completedAt ?? null, revision: (old?.revision ?? 0) + 1, createdAt: old?.createdAt ?? this.time(), updatedAt: this.time() }
      record.nextFireAt = computeNextScheduleFireAt(this.time(), record, this.getOffWorkConfig(), this.getCalendars())?.fireAt ?? null
      this.run('INSERT INTO schedules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,notes=excluded.notes,start_at=excluded.start_at,end_at=excluded.end_at,all_day=excluded.all_day,repeat_rule=excluded.repeat_rule,remind_before_min=excluded.remind_before_min,next_fire_at=excluded.next_fire_at,snoozed_until=excluded.snoozed_until,last_triggered_key=excluded.last_triggered_key,completed_at=excluded.completed_at,revision=excluded.revision,updated_at=excluded.updated_at',
        record.id, record.title, record.notes, startAt, endAt, Number(allDay), repeat, before, record.nextFireAt, null, record.lastTriggeredKey,
        record.completedAt, record.revision, record.createdAt, record.updatedAt)
      this.cancelSourceAlerts('schedule', record.id)
      return record
    })
  }
  updateScheduleRuntime(id: string, patch: Partial<Pick<ScheduleItem, 'nextFireAt' | 'snoozedUntil' | 'lastTriggeredKey' | 'completedAt'>>, bumpRevision = false): ScheduleItem {
    return this.transaction(() => {
      const old = this.getSchedule(id)
      if (!old) throw new LifeStoreError('NOT_FOUND', '日程不存在')
      allowKeys(object(patch), ['nextFireAt', 'snoozedUntil', 'lastTriggeredKey', 'completedAt'])
      const next = { ...old, ...patch }
      for (const value of [next.nextFireAt, next.snoozedUntil, next.completedAt]) nullableTime(value, '日程状态时间')
      if (next.lastTriggeredKey !== null) parseLocalDateKey(next.lastTriggeredKey)
      this.run('UPDATE schedules SET next_fire_at=?,snoozed_until=?,last_triggered_key=?,completed_at=?,revision=revision+?,updated_at=? WHERE id=?',
        next.nextFireAt, next.snoozedUntil, next.lastTriggeredKey, next.completedAt, Number(bumpRevision), this.time(), id)
      return this.getSchedule(id)!
    })
  }
  deleteSchedule(id: string): void {
    this.transaction(() => {
      text(id, 200, '日程编号')
      if (this.run('DELETE FROM schedules WHERE id=?', id) !== 1) throw new LifeStoreError('NOT_FOUND', '日程不存在')
      this.cancelSourceAlerts('schedule', id)
    })
  }

  private memoRow(row: Row): MemoItem {
    return { id: String(row.id), title: String(row.title), content: String(row.content), pinned: n(row, 'pinned') === 1,
      completedAt: nt(row, 'completed_at'), archivedAt: nt(row, 'archived_at'), remindAt: nt(row, 'remind_at'),
      remindFiredAt: nt(row, 'remind_fired_at'), snoozedUntil: nt(row, 'snoozed_until'), revision: n(row, 'revision'),
      createdAt: n(row, 'created_at'), updatedAt: n(row, 'updated_at') }
  }
  getMemo(id: string): MemoItem | null {
    text(id, 200, '备忘录编号')
    const row = this.get('SELECT * FROM memos WHERE id=?', id)
    return row ? this.memoRow(row) : null
  }
  listMemos(query = '', includeArchived = true): MemoItem[] {
    text(query, 200, '搜索文字', true)
    const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`
    return this.all("SELECT * FROM memos WHERE (?=1 OR archived_at IS NULL) AND (id=? OR title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\') ORDER BY pinned DESC,updated_at DESC,id",
      Number(includeArchived), query, like, like).map(row => this.memoRow(row))
  }
  upsertMemo(input: MemoInput): MemoItem {
    allowKeys(object(input), ['id', 'title', 'content', 'pinned', 'remindAt', 'revision'])
    if (input.id !== undefined) text(input.id, 200, '备忘录编号')
    return this.transaction(() => {
      const old = input.id ? this.getMemo(input.id) : null
      if (old && input.revision !== old.revision) throw new LifeStoreError('STALE_REVISION', '备忘录已变化，请刷新后重试')
      if (!old && input.revision !== undefined) throw new LifeStoreError('NOT_FOUND', '备忘录已删除或不存在')
      const content = text(input.content, 20000, '备忘录正文', true)
      const title = text(input.title ?? old?.title ?? content.split(/\r?\n/)[0]!.slice(0, 200), 200, '备忘录标题').trim()
      const remindAt = input.remindAt === undefined ? old?.remindAt ?? null : nullableTime(input.remindAt, '备忘录提醒时间')
      const pinned = input.pinned === undefined ? old?.pinned ?? false : bool(input.pinned, '置顶')
      const record: MemoItem = { id: input.id ?? randomUUID(), title, content, pinned, remindAt,
        completedAt: old?.completedAt ?? null, archivedAt: old?.archivedAt ?? null,
        remindFiredAt: old && old.remindAt === remindAt ? old.remindFiredAt : null, snoozedUntil: null,
        revision: (old?.revision ?? 0) + 1, createdAt: old?.createdAt ?? this.time(), updatedAt: this.time() }
      this.run('INSERT INTO memos VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,content=excluded.content,pinned=excluded.pinned,completed_at=excluded.completed_at,archived_at=excluded.archived_at,remind_at=excluded.remind_at,remind_fired_at=excluded.remind_fired_at,snoozed_until=excluded.snoozed_until,revision=excluded.revision,updated_at=excluded.updated_at',
        record.id, title, content, Number(pinned), record.completedAt, record.archivedAt, remindAt, record.remindFiredAt, null, record.revision, record.createdAt, record.updatedAt)
      this.cancelSourceAlerts('memo', record.id)
      return record
    })
  }
  updateMemoState(id: string, patch: Partial<Pick<MemoItem, 'pinned' | 'completedAt' | 'archivedAt' | 'remindFiredAt' | 'snoozedUntil'>>, bumpRevision = false): MemoItem {
    return this.transaction(() => {
      const old = this.getMemo(id)
      if (!old) throw new LifeStoreError('NOT_FOUND', '备忘录不存在')
      allowKeys(object(patch), ['pinned', 'completedAt', 'archivedAt', 'remindFiredAt', 'snoozedUntil'])
      const next = { ...old, ...patch }
      bool(next.pinned, '置顶')
      for (const value of [next.completedAt, next.archivedAt, next.remindFiredAt, next.snoozedUntil]) nullableTime(value, '备忘录状态时间')
      this.run('UPDATE memos SET pinned=?,completed_at=?,archived_at=?,remind_fired_at=?,snoozed_until=?,revision=revision+?,updated_at=? WHERE id=?',
        Number(next.pinned), next.completedAt, next.archivedAt, next.remindFiredAt, next.snoozedUntil, Number(bumpRevision), this.time(), id)
      return this.getMemo(id)!
    })
  }
  deleteMemo(id: string): void {
    this.transaction(() => {
      text(id, 200, '备忘录编号')
      if (this.run('DELETE FROM memos WHERE id=?', id) !== 1) throw new LifeStoreError('NOT_FOUND', '备忘录不存在')
      this.cancelSourceAlerts('memo', id)
    })
  }

  getHolidayCache(year: number): HolidayCache | null {
    int(year, 1, 9999, '节假日年份')
    const row = this.get('SELECT * FROM holiday_cache WHERE year=?', year)
    return row ? { table: json(row.payload_json), sourceUrl: String(row.source), etag: st(row, 'etag'), fetchedAt: n(row, 'fetched_at') } : null
  }
  getCalendars(): Record<number, HolidayYearTable> {
    return Object.fromEntries(this.all('SELECT * FROM holiday_cache').map(row => {
      const year = n(row, 'year'), table = json<HolidayYearTable>(row.payload_json)
      return [year, resolveYearCalendar(year, { [year]: table })]
    }))
  }
  saveHolidayCache(table: HolidayYearTable, sourceUrl: string, etag: string | null = null): void {
    int(table.year, 1, 9999, '节假日年份'); text(sourceUrl, 2000, '节假日来源地址')
    if (etag !== null) text(etag, 500, '缓存版本', true)
    const checked = resolveYearCalendar(table.year, { [table.year]: table })
    if (checked.source !== 'remote' || Object.keys(checked.days).length === 0) throw new LifeStoreError('INVALID_INPUT', '联网节假日年表无效，未覆盖缓存')
    this.run('INSERT INTO holiday_cache VALUES (?,?,?,?,?) ON CONFLICT(year) DO UPDATE SET payload_json=excluded.payload_json,source=excluded.source,etag=excluded.etag,fetched_at=excluded.fetched_at',
      table.year, JSON.stringify(checked), sourceUrl, etag, this.time())
  }

  private alertRow(row: Row): StoredLifeAlert {
    return { alert: json<LifeAlert>(row.payload_json), cycleKey: String(row.cycle_key), state: row.state as AlertState,
      dueAt: n(row, 'due_at'), snoozedUntil: nt(row, 'snoozed_until'), subjectRevision: nt(row, 'subject_revision'), updatedAt: n(row, 'updated_at') }
  }
  getAlert(id: string): StoredLifeAlert | null {
    text(id, 200, '提醒编号')
    const row = this.get('SELECT * FROM life_alerts WHERE id=?', id)
    return row ? this.alertRow(row) : null
  }
  enqueueAlert(alert: LifeAlert, cycleKey: string, dueAt: number, subjectRevision: number | null = null): StoredLifeAlert {
    text(alert.id, 200, '提醒编号'); text(alert.sourceId, 200, '提醒源编号'); text(cycleKey, 300, '提醒周期')
    timestamp(dueAt, '提醒到期时间'); timestamp(alert.firedAt, '提醒生成时间')
    if (!['water', 'offwork', 'schedule', 'memo'].includes(alert.source)) throw new LifeStoreError('INVALID_INPUT', '提醒来源无效')
    if (subjectRevision !== null) int(subjectRevision, 1, Number.MAX_SAFE_INTEGER, '提醒输入版本')
    this.run('INSERT OR IGNORE INTO life_alerts VALUES (?,?,?,?,?,?,?,NULL,?,?)',
      alert.id, alert.source, alert.sourceId, cycleKey, 'pending', JSON.stringify(alert), dueAt, subjectRevision, this.time())
    const row = this.get('SELECT * FROM life_alerts WHERE source=? AND source_id=? AND cycle_key=?', alert.source, alert.sourceId, cycleKey)
    if (!row) throw new LifeStoreError('ID_CONFLICT', '提醒编号冲突')
    return this.alertRow(row)
  }
  updateAlert(id: string, state: AlertState, snoozedUntil: number | null = null, alert?: LifeAlert): StoredLifeAlert {
    if (!['pending', 'visible', 'snoozed', 'done', 'dismissed', 'expired'].includes(state)) throw new LifeStoreError('INVALID_INPUT', '提醒状态无效')
    nullableTime(snoozedUntil, '稍后提醒时间')
    const old = this.getAlert(id)
    if (!old) throw new LifeStoreError('NOT_FOUND', '提醒不存在')
    const payload = alert ?? old.alert
    if (payload.id !== id || payload.source !== old.alert.source || payload.sourceId !== old.alert.sourceId) throw new LifeStoreError('INVALID_INPUT', '提醒身份不可更换')
    this.run('UPDATE life_alerts SET state=?,snoozed_until=?,payload_json=?,updated_at=? WHERE id=?', state, snoozedUntil, JSON.stringify(payload), this.time(), id)
    return this.getAlert(id)!
  }
  listAlerts(activeOnly = true): StoredLifeAlert[] {
    return this.all("SELECT * FROM life_alerts WHERE (?=0 OR state IN ('pending','visible','snoozed')) ORDER BY due_at,id", Number(activeOnly)).map(row => this.alertRow(row))
  }
  cancelSourceAlerts(source: LifeAlert['source'], sourceId: string): void {
    this.run("UPDATE life_alerts SET state='dismissed',updated_at=? WHERE source=? AND source_id=? AND state IN ('pending','visible','snoozed')", this.time(), source, sourceId)
  }
  expireAlertsBefore(cutoff: number): number {
    timestamp(cutoff, '提醒过期边界')
    return this.run("UPDATE life_alerts SET state='expired',updated_at=? WHERE due_at<? AND state IN ('pending','visible')", this.time(), cutoff)
  }
}
