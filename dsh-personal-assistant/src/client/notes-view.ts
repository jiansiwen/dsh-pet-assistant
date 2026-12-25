/**
 * 工作台「随手记」tab 的回包解析与本页纯逻辑（搜索/标签/时间显示）。
 * 读不到、坏了都归 unavailable：区分「还没记过」与「暂时读不到」，不画假列表。
 */

export interface NoteRow {
  id: string
  title: string
  body: string
  tags: string[]
  createdAt: number
  updatedAt: number
}

export interface NotesSnapshot {
  unavailable: boolean
  message: string | null
  notes: NoteRow[]
}

export const NOTES_UNAVAILABLE: NotesSnapshot = { unavailable: true, message: null, notes: [] }

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function parseNotes(text: string): NotesSnapshot {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { ...NOTES_UNAVAILABLE, message: '暂时读不到随手记' } }
  const body = record(parsed)
  if (!body || body.ok === false) {
    return { ...NOTES_UNAVAILABLE, message: typeof body?.message === 'string' ? body.message : '暂时读不到随手记' }
  }
  if (!Array.isArray(body.notes)) return { ...NOTES_UNAVAILABLE, message: '随手记回执不完整，请刷新核对' }
  const notes = body.notes.flatMap(item => {
    const row = record(item)
    if (!row || typeof row.id !== 'string' || row.id === '') return []
    return [{
      id: row.id,
      title: typeof row.title === 'string' ? row.title : '',
      body: typeof row.body === 'string' ? row.body : '',
      tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
      updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
    }]
  })
  return { unavailable: false, message: null, notes }
}

/** 列表里的显示名：有标题用标题，没有就用正文首行，再没有叫「未命名」。 */
export function noteDisplayTitle(note: NoteRow): string {
  if (note.title.trim() !== '') return note.title.trim()
  const line = note.body.split(/\r?\n/u).map(item => item.trim()).find(item => item !== '') ?? ''
  return [...line].slice(0, 40).join('') || '未命名'
}

/** 标签输入框 → 标签数组：逗号、顿号、分号、空白都当分隔。 */
export function parseNoteTags(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[,，、;；\s]+/u)) {
    const tag = raw.trim()
    if (tag !== '' && !out.includes(tag)) out.push(tag)
  }
  return out
}

/** 面板本地筛选：关键词全部命中（标题/正文/标签），可按标签限定；与 AI 侧同一套匹配口径。 */
export function filterNotes(notes: readonly NoteRow[], query: string, tag: string | null): NoteRow[] {
  const terms = query.normalize('NFKC').toLowerCase().split(/\s+/u).filter(term => term !== '')
  return notes.filter(note => {
    if (tag !== null && !note.tags.includes(tag)) return false
    if (terms.length === 0) return true
    const hay = `${note.title}\n${note.body}\n${note.tags.join(' ')}`.normalize('NFKC').toLowerCase()
    return terms.every(term => hay.includes(term))
  })
}

export function allNoteTags(notes: readonly NoteRow[]): string[] {
  const seen: string[] = []
  for (const note of notes) {
    for (const tag of note.tags) if (!seen.includes(tag)) seen.push(tag)
  }
  return seen
}

export function formatNoteTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
