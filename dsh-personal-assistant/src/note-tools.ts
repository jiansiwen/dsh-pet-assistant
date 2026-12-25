/**
 * 随手记的 AI 工具面：记、查、删（标题/标签由模型按内容生成，不在代码里再调一次模型）。
 *
 * 删除是两段式：不带 confirm 调用只返回"待确认"和目标条目的内容，什么都不删；
 * 模型必须先把它念给用户确认，用户同意后再带 confirm=true 重试才真正删除。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { QuickNote, QuickNotesStore } from './quick-notes.ts'
import { formatLocalTime } from './store.ts'
import { startOfLocalDate } from './time.ts'

interface NoteToolHost {
  tools: { register(definition: unknown): () => void }
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function firstLine(body: string): string {
  const line = body.split(/\r?\n/u).map(item => item.trim()).find(item => item !== '') ?? ''
  return [...line].slice(0, 40).join('')
}

function view(note: QuickNote): Record<string, unknown> {
  return {
    id: note.id, title: note.title, body: note.body, tags: note.tags,
    createdAt: formatLocalTime(note.createdAt), updatedAt: formatLocalTime(note.updatedAt),
  }
}

/**
 * 解析时间参数：YYYY-MM-DD 按本机日期（from 取当天 00:00，to 含当天即取次日 00:00），
 * 其余交给 Date.parse（ISO 时间按原值，上界不含）。空值 = 不限制。
 */
function parseBound(value: unknown, edge: 'from' | 'to'): { ok: true; ms?: number } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') return { ok: true }
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, ms: value }
  if (typeof value !== 'string') return { ok: false, error: '时间需要是 YYYY-MM-DD 或 ISO 时间' }
  const text = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    const dayStart = startOfLocalDate(text)
    if (!Number.isFinite(dayStart)) return { ok: false, error: `日期无效：${text}` }
    if (edge === 'from') return { ok: true, ms: dayStart }
    const next = new Date(dayStart)
    next.setDate(next.getDate() + 1)
    return { ok: true, ms: next.getTime() }
  }
  const parsed = Date.parse(text)
  if (!Number.isFinite(parsed)) return { ok: false, error: `时间无效：${text}` }
  return { ok: true, ms: parsed }
}

export function registerNoteTools(host: NoteToolHost, notes: QuickNotesStore): () => void {
  const disposers: Array<() => void> = []
  const register = (definition: unknown): void => { disposers.push(host.tools.register(definition)) }
  const textRender = (_args: unknown, value: string) => [{ type: 'text' as const, text: value }]

  register(defineTool({
    name: 'personal_assistant_note_save',
    description: '记下或修改用户自己的随手记（本机加密保存的私人记事本，不是你的记忆；适合记网站、账号密码、工作流程、生活琐事）。用户说"帮我记一下…""记个…""存一下…"时调用：按内容自己起一个简短标题(title，不超过 40 字)，再打 2–4 个短标签(tags)，正文(body)照录用户说过的内容——用户没说的不要编造（例如没提密码就不要编密码，用户会自己到面板里补）。带 id 是修改已存在的那条，只传要改的字段（先用 personal_assistant_note_search 找到编号）。',
    parameters: {
      id: { type: 'string', description: '要修改的随手记编号；新建不填' },
      title: { type: 'string', description: '标题（简短概括，不超过 40 字）' },
      body: { type: 'string', description: '正文：用户说过的内容原样记下，不超过 20000 字' },
      tags: { type: 'array', items: { type: 'string' }, description: '2–4 个短标签（每个不超过 12 字）' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args: { id?: unknown; title?: unknown; body?: unknown; tags?: unknown }) {
      const bad = (error: string) => json({ saved: false, error })
      if (args.id !== undefined && typeof args.id !== 'string') return bad('id 必须是字符串')
      if (args.title !== undefined && typeof args.title !== 'string') return bad('title 必须是字符串')
      if (args.body !== undefined && typeof args.body !== 'string') return bad('body 必须是字符串')
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.some(tag => typeof tag !== 'string'))) {
        return bad('tags 必须是字符串数组')
      }
      try {
        const saved = notes.save({
          ...(args.id === undefined ? {} : { id: args.id }),
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(args.tags === undefined ? {} : { tags: args.tags as string[] }),
        })
        const label = saved.note.title || firstLine(saved.note.body) || '未命名'
        return json({
          saved: true, created: saved.created, note: view(saved.note),
          message: saved.created ? `已记入随手记「${label}」` : `已更新随手记「${label}」`,
        })
      } catch (error) {
        return bad(messageOf(error))
      }
    },
  }))

  register(defineTool({
    name: 'personal_assistant_note_search',
    description: '查用户自己的随手记（本机加密记事本）。用户问"我记过的…""那个网站/账号/流程是什么"时调用；也可按时间列条目，如"上周记了什么"（from/to 传 YYYY-MM-DD，含当天）。query 按空白拆成关键词，全部命中（标题/正文/标签）才算匹配：只返回记过的，没记过的不乱匹配，空结果就如实说没记过、可换关键词再查，不要编造。不传 query 时按标签/时间列条目。',
    parameters: {
      query: { type: 'string', description: '关键词，多个词用空格分隔；留空则按标签/时间列条目' },
      tags: { type: 'array', items: { type: 'string' }, description: '只查带这些标签的条目（可选）' },
      from: { type: 'string', description: '创建时间起：YYYY-MM-DD（含当天）或 ISO 时间' },
      to: { type: 'string', description: '创建时间止：YYYY-MM-DD（含当天）或 ISO 时间（上界不含）' },
      limit: { type: 'number', description: '最多返回条数，默认 50，上限 100' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args: { query?: unknown; tags?: unknown; from?: unknown; to?: unknown; limit?: unknown }) {
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.some(tag => typeof tag !== 'string'))) {
        return json({ matched: 0, notes: [], error: 'tags 必须是字符串数组' })
      }
      if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isFinite(args.limit))) {
        return json({ matched: 0, notes: [], error: 'limit 必须是数字' })
      }
      const from = parseBound(args.from, 'from')
      if (!from.ok) return json({ matched: 0, notes: [], error: from.error })
      const to = parseBound(args.to, 'to')
      if (!to.ok) return json({ matched: 0, notes: [], error: to.error })
      if (from.ms !== undefined && to.ms !== undefined && to.ms < from.ms) {
        return json({ matched: 0, notes: [], error: '时间范围无效：from 晚于 to' })
      }
      const result = notes.search({
        ...(typeof args.query === 'string' ? { query: args.query } : {}),
        ...(args.tags === undefined ? {} : { tags: args.tags as string[] }),
        ...(from.ms === undefined ? {} : { from: from.ms }),
        ...(to.ms === undefined ? {} : { to: to.ms }),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      })
      return json({
        matched: result.matched,
        notes: result.notes.map(view),
        ...(result.matched === 0 ? { message: '没有找到匹配的随手记：用户可能没记过，可以换关键词或去掉时间/标签限制再查，不要编造内容' } : {}),
      })
    },
  }))

  register(defineTool({
    name: 'personal_assistant_note_delete',
    description: '删除一条用户自己的随手记。删除不可恢复，必须先经用户确认：第一次调用不要带 confirm（什么都不删，只返回那条的内容和确认提示），把要删的标题/内容念给用户听，等用户明确同意后再带 confirm=true 重试才真正删除。',
    parameters: {
      id: { type: 'string', required: true, description: '要删除的随手记编号（来自 personal_assistant_note_search）' },
      confirm: { type: 'boolean', description: '用户已明确同意删除时传 true；否则不传' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args: { id?: unknown; confirm?: unknown }) {
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (id === '') return json({ deleted: false, error: '缺少要删除的随手记编号 id（先用 personal_assistant_note_search 查到它）' })
      const note = notes.get(id)
      if (note === null) return json({ deleted: false, error: '没有找到这条随手记（可能已经删了）；先用 personal_assistant_note_search 核对编号' })
      if (args.confirm !== true) {
        return json({
          deleted: false,
          needsConfirmation: true,
          note: view(note),
          message: `尚未删除。请先向用户确认：要删除随手记「${note.title || firstLine(note.body) || '未命名'}」吗？删除后不可恢复。用户明确同意后，再带 confirm=true 调用本工具。`,
        })
      }
      try {
        const removed = notes.remove(id)
        return json({ deleted: removed, id, title: note.title, message: removed ? '已删除这条随手记（不可恢复）' : '这条随手记已经不存在了' })
      } catch (error) {
        return json({ deleted: false, error: messageOf(error) })
      }
    },
  }))

  return () => {
    while (disposers.length > 0) {
      const dispose = disposers.pop()!
      try { dispose() } catch { /* 撤回失败不阻断其余撤回 */ }
    }
  }
}
