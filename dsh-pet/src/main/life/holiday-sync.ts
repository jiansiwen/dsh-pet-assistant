/** 手动节假日同步：固定公开数据源、有限响应与独立取消；构造时不联网。 */
import { getBuiltinHolidayYear, hasBuiltinHolidayYear, parseLocalDateKey, resolveYearCalendar } from '../../shared/cn-holidays.ts'
import type { HolidaySyncStatus, HolidayYearTable } from '../../shared/life-types.ts'
import type { HolidayCache, LifeStore } from './store.ts'

export const HOLIDAY_MAX_BYTES = 256 * 1024
export type HolidaySyncResult =
  | { ok: true; table: HolidayYearTable; notModified: boolean }
  | { ok: false; table: HolidayYearTable; fallback: 'cache' | 'builtin' | 'none'; error: string }
export interface HolidaySyncDeps {
  store: Pick<LifeStore, 'getHolidayCache' | 'saveHolidayCache'>
  now(): number
  fetcher?: (url: string, init: RequestInit) => Promise<Response>
  /** 测试可缩短超时，生产缺省为8秒，最大不超过8秒。 */
  timeoutMs?: number
}
interface SyncJob { controller: AbortController; promise: Promise<HolidaySyncResult>; subscribers: number }

function requireYear(year: number): void {
  if (!Number.isInteger(year) || year < 1 || year > 9999) throw new RangeError('节假日年份须为 1–9999')
}
export function holidayYearUrl(year: number): string {
  requireYear(year)
  return `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('节假日年表结构无效')
  return value as Record<string, unknown>
}
function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('节假日年表包含未知字段')
}

/** 只接受已核验的 holiday-cn 格式，不执行其元数据地址或任何文本内容。 */
export function parseHolidayPayload(raw: unknown, year: number, now: number): HolidayYearTable {
  requireYear(year)
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw new RangeError('同步时间无效')
  const value = object(raw)
  onlyKeys(value, ['$schema', '$id', 'year', 'papers', 'days'])
  if (value.year !== year) throw new Error('节假日年表年份与请求不一致')
  for (const key of ['$schema', '$id']) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 2048)) throw new Error('节假日元数据无效')
  }
  if (value.papers !== undefined && (!Array.isArray(value.papers) || value.papers.length > 10
    || value.papers.some(paper => typeof paper !== 'string' || paper.length > 2048))) throw new Error('节假日来源说明无效')
  if (!Array.isArray(value.days) || value.days.length < 1 || value.days.length > 366) throw new Error('节假日日期条数无效')
  const days: HolidayYearTable['days'] = {}
  for (const rawDay of value.days) {
    const day = object(rawDay)
    onlyKeys(day, ['date', 'name', 'isOffDay'])
    if (typeof day.date !== 'string' || parseLocalDateKey(day.date).getFullYear() !== year) throw new Error('节假日日期无效')
    if (typeof day.name !== 'string' || !day.name.trim() || day.name.length > 100 || typeof day.isOffDay !== 'boolean') throw new Error('节假日名称或放假标记无效')
    if (Object.hasOwn(days, day.date)) throw new Error('节假日年表包含重复日期')
    days[day.date] = { date: day.date, name: day.name.trim(), isOffDay: day.isOffDay }
  }
  return { year, source: 'remote', updatedAt: now, days }
}

function aborted(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('节假日同步已取消')
}
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(aborted(signal))
  return new Promise((resolve, reject) => {
    const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(aborted(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) })
  })
}
async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > HOLIDAY_MAX_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new Error('节假日响应超过256KB')
  }
  if (!response.body) throw new Error('节假日响应为空')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const onAbort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      if (signal.aborted) throw aborted(signal)
      const chunk = await reader.read()
      if (signal.aborted) throw aborted(signal)
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > HOLIDAY_MAX_BYTES) throw new Error('节假日响应超过256KB')
      chunks.push(chunk.value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
  } finally {
    signal.removeEventListener('abort', onAbort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class HolidaySync {
  private readonly deps: HolidaySyncDeps
  private readonly fetcher: NonNullable<HolidaySyncDeps['fetcher']>
  private readonly timeoutMs: number
  private readonly jobs = new Map<number, SyncJob>()
  private readonly errors = new Map<number, string>()
  private disposed = false

  constructor(deps: HolidaySyncDeps) {
    this.deps = deps
    this.fetcher = deps.fetcher ?? ((url, init) => fetch(url, init))
    this.timeoutMs = deps.timeoutMs ?? 8000
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 8000) throw new RangeError('同步超时须为 1–8000 毫秒')
  }

  private cached(year: number): HolidayCache | null {
    try {
      const cached = this.deps.store.getHolidayCache(year)
      if (!cached) return null
      const table = resolveYearCalendar(year, { [year]: cached.table })
      if (table.source !== 'remote' || Object.keys(table.days).length === 0) throw new Error('缓存年表无效')
      return { ...cached, table }
    } catch (error) {
      if (!this.errors.has(year)) this.errors.set(year, `缓存读取失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }
  private fallback(year: number, error: string): HolidaySyncResult {
    const cached = this.cached(year)
    return { ok: false, table: cached?.table ?? getBuiltinHolidayYear(year),
      fallback: cached ? 'cache' : hasBuiltinHolidayYear(year) ? 'builtin' : 'none', error }
  }
  getStatus(year: number): HolidaySyncStatus {
    requireYear(year)
    const cached = this.cached(year)
    return { year, source: cached ? 'remote' : 'builtin', syncedAt: cached?.fetchedAt ?? null, lastError: this.errors.get(year) ?? null }
  }

  async sync(year: number, signal?: AbortSignal): Promise<HolidaySyncResult> {
    requireYear(year)
    if (this.disposed || signal?.aborted) return this.fallback(year, '节假日同步已取消')
    let job = this.jobs.get(year)
    if (!job) {
      const controller = new AbortController()
      const created: SyncJob = { controller, subscribers: 0, promise: Promise.resolve(this.fallback(year, '同步尚未开始')) }
      created.promise = this.perform(year, controller).finally(() => { if (this.jobs.get(year) === created) this.jobs.delete(year) })
      this.jobs.set(year, created)
      job = created
    }
    const shared = job
    shared.subscribers++
    return new Promise(resolve => {
      let settled = false
      const finish = (result: HolidaySyncResult) => {
        if (settled) return
        settled = true
        shared.subscribers--
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const onAbort = () => {
        finish(this.fallback(year, '节假日同步已取消'))
        if (shared.subscribers === 0) shared.controller.abort(new Error('节假日同步已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      shared.promise.then(finish, error => finish(this.fallback(year, `同步失败：${String(error)}`)))
    })
  }

  private async perform(year: number, controller: AbortController): Promise<HolidaySyncResult> {
    const timer = setTimeout(() => controller.abort(new Error('节假日同步超时')), this.timeoutMs)
    try {
      const url = holidayYearUrl(year), cached = this.cached(year)
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (cached?.sourceUrl === url && cached.etag) headers['If-None-Match'] = cached.etag
      const response = await withAbort(this.fetcher(url, { headers, signal: controller.signal, redirect: 'error' }), controller.signal)
      if (response.url && response.url !== url) throw new Error('节假日响应来源不一致')
      if (controller.signal.aborted || this.disposed) throw new Error('节假日同步已取消')
      let table: HolidayYearTable
      if (response.status === 304) {
        if (!cached || cached.sourceUrl !== url) throw new Error('没有可复用的节假日缓存')
        table = cached.table
      } else {
        if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`节假日服务返回HTTP ${response.status}`) }
        table = parseHolidayPayload(await boundedJson(response, controller.signal), year, this.deps.now())
      }
      if (controller.signal.aborted || this.disposed) throw new Error('节假日同步已取消')
      this.deps.store.saveHolidayCache(table, url, response.headers.get('etag') ?? (response.status === 304 ? cached?.etag ?? null : null))
      this.errors.delete(year)
      return { ok: true, table, notModified: response.status === 304 }
    } catch (error) {
      const message = `同步失败：${error instanceof Error ? error.message : String(error)}`
      this.errors.set(year, message)
      return this.fallback(year, message)
    } finally { clearTimeout(timer) }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const job of this.jobs.values()) job.controller.abort(new Error('节假日同步已取消'))
  }
}
