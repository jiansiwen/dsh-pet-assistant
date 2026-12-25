/**
 * 随手记：用户自己的本机加密记事本（标题 + 自由正文 + 标签）。
 *
 * 与 AI 记忆是两套东西：随手记不是"助理记住的事"，而是用户的私人记录
 * （网站、账号密码、工作流程、生活琐事），按用户要求存取，不进记忆体系。
 *
 * 落盘形态：单个 JSON 文件，每条内容的 JSON（title/body/tags）用 AES-256-GCM 加密成
 * base64 写入 data 字段；id 与时间戳明文保存，用于排序。密钥是本机首次使用时生成的
 * 0600 随机密钥文件（沿用 sub-assistant-secrets 的 fileKeyCodec 先例）。
 *
 * 搜索在内存里解密后做关键词匹配：记事本量级（上限 2000 条）足够快，
 * 也不给加密内容建明文索引。文件损坏或解不开时如实报错，绝不静默清空。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { writePrivateFile } from './private-file.ts'
import type { SecretCodec } from './sub-assistant-secrets.ts'

export interface QuickNote {
  id: string
  title: string
  body: string
  tags: string[]
  createdAt: number
  updatedAt: number
}

export interface QuickNoteInput {
  id?: string
  title?: string
  body?: string
  tags?: string[]
}

export interface QuickNoteSearch {
  /** 空白分隔的关键词；全部命中才算匹配（标题/正文/标签里找）。 */
  query?: string
  /** 必须同时包含的标签（不区分大小写）。 */
  tags?: string[]
  /** 创建时间下界（含）。 */
  from?: number
  /** 创建时间上界（不含）。 */
  to?: number
  limit?: number
}

export const NOTE_LIMITS = {
  maxNotes: 2000,
  titleChars: 200,
  bodyChars: 20_000,
  tagCount: 12,
  tagChars: 30,
  fileBytes: 8 * 1024 * 1024,
  searchDefault: 50,
  searchMax: 100,
} as const

export class QuickNotesError extends Error {}

type StoredEntry = { id: string; createdAt: number; updatedAt: number; data: string }
type StoredState = { version: 1; entries: StoredEntry[] }
type StoredPayload = { title: string; body: string; tags: string[] }

function fail(message: string): never {
  throw new QuickNotesError(message)
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase()
}

function cloneNote(note: QuickNote): QuickNote {
  return { ...note, tags: [...note.tags] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanTitle(raw: unknown): string {
  if (typeof raw !== 'string') fail('标题必须是文字')
  const title = raw.replace(/\s+/gu, ' ').trim()
  if ([...title].length > NOTE_LIMITS.titleChars) fail(`标题最长 ${NOTE_LIMITS.titleChars} 字`)
  return title
}

function cleanBody(raw: unknown): string {
  if (typeof raw !== 'string') fail('正文必须是文字')
  if ([...raw].length > NOTE_LIMITS.bodyChars) fail(`正文最长 ${NOTE_LIMITS.bodyChars} 字`)
  return raw.trim()
}

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) fail('标签必须是字符串列表')
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') fail('标签必须是字符串列表')
    const tag = item.replace(/\s+/gu, ' ').trim()
    if (tag === '') continue
    if ([...tag].length > NOTE_LIMITS.tagChars) fail(`单个标签最长 ${NOTE_LIMITS.tagChars} 字`)
    if (!out.includes(tag)) out.push(tag)
  }
  if (out.length > NOTE_LIMITS.tagCount) fail(`标签最多 ${NOTE_LIMITS.tagCount} 个`)
  return out
}

function splitTerms(query: string | undefined): string[] {
  if (typeof query !== 'string') return []
  return normalize(query).split(/\s+/u).filter(term => term !== '')
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export class QuickNotesStore {
  private readonly filePath: string
  private readonly codec: SecretCodec
  private readonly now: () => number
  private readonly entries = new Map<string, { note: QuickNote; data: string }>()

  constructor(filePath: string, codec: SecretCodec, now: () => number = Date.now) {
    this.filePath = filePath
    this.codec = codec
    this.now = now
    let raw: string
    try {
      if (statSync(filePath).size > NOTE_LIMITS.fileBytes) fail('随手记数据文件过大')
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      if (error instanceof QuickNotesError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      fail('无法读取随手记数据文件，原文件未修改')
    }
    try {
      const state: unknown = JSON.parse(raw)
      if (!isRecord(state) || Object.keys(state).some(key => !['version', 'entries'].includes(key))
        || state.version !== 1 || !Array.isArray(state.entries)
        || state.entries.length > NOTE_LIMITS.maxNotes) fail('随手记数据文件格式无效')
      const seen = new Set<string>()
      for (const item of state.entries) {
        if (!isRecord(item) || Object.keys(item).some(key => !['id', 'createdAt', 'updatedAt', 'data'].includes(key))) {
          fail('随手记数据文件格式无效')
        }
        const { id, createdAt, updatedAt, data } = item
        if (typeof id !== 'string' || id === '' || id.length > 64 || seen.has(id)) fail('随手记数据文件格式无效')
        if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
          fail('随手记数据文件格式无效')
        }
        if (typeof data !== 'string' || data === '') fail('随手记数据文件格式无效')
        seen.add(id)
        const payload = this.decode(data)
        this.entries.set(id, { note: { id, createdAt, updatedAt, ...payload }, data })
      }
    } catch (error) {
      if (error instanceof QuickNotesError) throw error
      fail('随手记数据文件损坏，无法加载，原文件未修改')
    }
  }

  /** 全部随手记，按更新时间倒序。 */
  list(): QuickNote[] {
    return [...this.entries.values()]
      .map(item => cloneNote(item.note))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  }

  get(id: string): QuickNote | null {
    const found = this.entries.get(id)
    return found ? cloneNote(found.note) : null
  }

  /**
   * 关键词/标签/创建时间范围查。全部关键词都命中才算匹配（标题+正文+标签一起找），
   * 没记过的东西不返回；`matched` 是截断前的命中数。
   */
  search(input: QuickNoteSearch = {}): { matched: number; notes: QuickNote[] } {
    const terms = splitTerms(input.query)
    const wantTags = (Array.isArray(input.tags) ? input.tags : [])
      .filter((tag): tag is string => typeof tag === 'string')
      .map(tag => normalize(tag).trim())
      .filter(tag => tag !== '')
    const from = finiteOrUndefined(input.from)
    const to = finiteOrUndefined(input.to)
    const rawLimit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : NOTE_LIMITS.searchDefault
    const limit = Math.min(Math.max(rawLimit, 1), NOTE_LIMITS.searchMax)
    const matched = this.list().filter(note => {
      if (from !== undefined && note.createdAt < from) return false
      if (to !== undefined && note.createdAt >= to) return false
      if (wantTags.length > 0) {
        const have = new Set(note.tags.map(normalize))
        if (!wantTags.every(tag => have.has(tag))) return false
      }
      if (terms.length > 0) {
        const hay = normalize(`${note.title}\n${note.body}\n${note.tags.join(' ')}`)
        if (!terms.every(term => hay.includes(term))) return false
      }
      return true
    })
    return { matched: matched.length, notes: matched.slice(0, limit) }
  }

  /**
   * 新建或修改一条。带 id 是修改（只改传入的字段），不带是新建；
   * 新建时标题或正文至少有一个非空。落盘失败时内存状态也不变。
   */
  save(input: QuickNoteInput): { created: boolean; note: QuickNote } {
    const id = input.id === undefined ? undefined : cleanId(input.id)
    const existing = id === undefined ? null : this.entries.get(id)?.note ?? null
    if (id !== undefined && existing === null) fail('这条随手记不存在或已被删除')
    const title = input.title === undefined ? (existing?.title ?? '') : cleanTitle(input.title)
    const body = input.body === undefined ? (existing?.body ?? '') : cleanBody(input.body)
    const tags = input.tags === undefined ? (existing?.tags ?? []) : cleanTags(input.tags)
    if (title === '' && body === '' && tags.length === 0) fail('随手记要有标题或正文，不能是空的')
    if (existing === null && this.entries.size >= NOTE_LIMITS.maxNotes) fail(`随手记最多保存 ${NOTE_LIMITS.maxNotes} 条`)
    const now = this.now()
    const note: QuickNote = existing === null
      ? { id: randomUUID(), title, body, tags, createdAt: now, updatedAt: now }
      : { ...existing, title, body, tags, updatedAt: Math.max(now, existing.updatedAt) }
    const data = this.encode({ title, body, tags })
    const entry: StoredEntry = { id: note.id, createdAt: note.createdAt, updatedAt: note.updatedAt, data }
    const next = new Map(this.entries)
    next.set(note.id, { note, data })
    this.commit(next)
    return { created: existing === null, note: cloneNote(note) }
  }

  /** 删除一条；不存在返回 false（不抛错，由调用方决定怎么说明）。 */
  remove(id: string): boolean {
    const clean = cleanId(id)
    if (!this.entries.has(clean)) return false
    const next = new Map(this.entries)
    next.delete(clean)
    this.commit(next)
    return true
  }

  private commit(next: Map<string, { note: QuickNote; data: string }>): void {
    const state: StoredState = {
      version: 1,
      entries: [...next.values()].map(item => ({
        id: item.note.id, createdAt: item.note.createdAt, updatedAt: item.note.updatedAt, data: item.data,
      })),
    }
    try {
      writePrivateFile(this.filePath, JSON.stringify(state))
    } catch {
      fail('随手记保存失败，原数据未修改')
    }
    this.entries.clear()
    for (const [id, item] of next) this.entries.set(id, item)
  }

  private encode(payload: StoredPayload): string {
    try {
      return this.codec.encrypt(JSON.stringify(payload)).toString('base64')
    } catch {
      fail('随手记加密失败，原数据未修改')
    }
  }

  private decode(data: string): StoredPayload {
    let parsed: unknown
    try {
      parsed = JSON.parse(this.codec.decrypt(Buffer.from(data, 'base64')))
    } catch {
      fail('随手记数据无法解密，原文件未修改')
    }
    if (!isRecord(parsed)) fail('随手记数据无法解密，原文件未修改')
    const { title, body, tags } = parsed
    if (typeof title !== 'string' || typeof body !== 'string' || !Array.isArray(tags)
      || tags.some(tag => typeof tag !== 'string')) fail('随手记数据无法解密，原文件未修改')
    return { title, body, tags: tags as string[] }
  }
}

function cleanId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 64) fail('随手记编号无效')
  return raw.trim()
}
