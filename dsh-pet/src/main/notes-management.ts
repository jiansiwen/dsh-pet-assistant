/**
 * 随手记（用户自己的本机记事本）的桌面通道。
 *
 * 只有当前舞台的本地入口能读写（与 assistant-settings 同一套发送方校验）；
 * 数据在插件侧（AES 加密落盘），这里经 owner 凭据转发 /companion/v1/notes，
 * 并逐字段投影回包，绝不把未经核对的响应交给渲染器。
 */
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { pathToFileURL } from 'node:url'

export const NOTES_CHANNELS = { state: 'assistant-notes-state', save: 'assistant-notes-save', remove: 'assistant-notes-delete' } as const

export interface NoteRow { id: string; title: string; body: string; tags: string[]; createdAt: number; updatedAt: number }
export interface NoteSaveInput { id?: string; title?: string; body?: string; tags?: string[] }
export type NotesResult = { ok: true; notes: NoteRow[] } | { ok: false; error: string; message: string }

interface Options {
  getStageWindow(): BrowserWindow | null
  pagePath: string
  request(method: string, pathname: string, body: unknown, subject: 'owner'): Promise<{ status: number; body: unknown }>
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number, what: string): string {
  if (typeof value !== 'string') throw new Error(`${what}必须是文字`)
  if (value.length > max) throw new Error(`${what}过长`)
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) throw new Error(`${what}包含无效字符`)
  return value
}

/** 回包逐字段投影：只留界面认识的字段，id 为空的条目直接丢掉。 */
export function projectNotes(body: unknown): NoteRow[] | null {
  const payload = record(body)
  if (!payload || !Array.isArray(payload.notes)) return null
  return payload.notes.flatMap(item => {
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
}

const failure = (error: string, message: string): NotesResult => ({ ok: false, error, message })

export function registerNotesManagement(options: Options): () => void {
  const pageURL = pathToFileURL(options.pagePath).href
  let disposed = false
  let busy = false
  const allowed = (event: IpcMainInvokeEvent): boolean => {
    try {
      const win = options.getStageWindow()
      return !disposed && !!win && !win.isDestroyed() && event.sender === win.webContents
        && event.senderFrame !== null && event.senderFrame === win.webContents.mainFrame
        && event.senderFrame === event.sender.mainFrame
        && event.senderFrame.url === pageURL && win.webContents.getURL() === pageURL
    } catch { return false }
  }
  const denied = () => failure('denied', '请求不是来自当前舞台的本地入口，未执行。')

  const call = async (event: IpcMainInvokeEvent, method: string, pathname: string, body?: unknown): Promise<NotesResult> => {
    let result: { status: number; body: unknown }
    try {
      result = await options.request(method, pathname, body, 'owner')
    } catch {
      return failure('unavailable', '连接中断，随手记暂时读不到；请确认助理已连接后刷新。')
    }
    if (!allowed(event)) return denied()
    if (result.status === 400 || result.status === 422) {
      const message = record(result.body)?.message
      return failure('invalid_input', typeof message === 'string' && message !== '' && message.length <= 200 ? message : '随手记内容无效，没有保存。')
    }
    if (result.status < 200 || result.status >= 300) {
      const payload = record(result.body)
      if (result.status === 503 && payload?.code === 'DEVICE_OFFLINE') return failure('runtime_offline', '任务运行时尚未就绪或已停止，请稍后刷新核对；不会自动重发。')
      return failure('unavailable', '随手记服务暂时不可用，请刷新核对。')
    }
    const notes = projectNotes(result.body)
    if (notes === null) return failure('invalid_response', '随手记回执不完整，请刷新核对；不会自动重发。')
    return { ok: true, notes }
  }

  ipcMain.handle(NOTES_CHANNELS.state, async event => allowed(event) ? call(event, 'GET', '/companion/v1/notes') : denied())

  ipcMain.handle(NOTES_CHANNELS.save, async (event, raw: unknown): Promise<NotesResult> => {
    if (!allowed(event)) return denied()
    if (busy) return failure('busy', '正在提交，请勿重复操作。')
    const input: Record<string, unknown> = {}
    try {
      const value = record(raw)
      if (!value || Object.keys(value).some(key => !['id', 'title', 'body', 'tags'].includes(key))) throw new Error('bad')
      if (value.id !== undefined) {
        const id = cleanText(value.id, 100, '编号').trim()
        if (id === '') throw new Error('bad')
        input.id = id
      }
      if (value.title !== undefined) input.title = cleanText(value.title, 400, '标题')
      if (value.body !== undefined) input.body = cleanText(value.body, 40_000, '正文')
      if (value.tags !== undefined) {
        if (!Array.isArray(value.tags) || value.tags.length > 32) throw new Error('bad')
        input.tags = value.tags.map(tag => cleanText(tag, 200, '标签'))
      }
    } catch {
      return failure('invalid_input', '随手记字段无效：请检查标题、正文和标签后重试。')
    }
    busy = true
    try { return await call(event, 'POST', '/companion/v1/notes', input) } finally { busy = false }
  })

  ipcMain.handle(NOTES_CHANNELS.remove, async (event, id: unknown): Promise<NotesResult> => {
    if (!allowed(event)) return denied()
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/u.test(id.trim())) return failure('invalid_input', '缺少要删除的随手记编号。')
    if (busy) return failure('busy', '正在提交，请勿重复操作。')
    busy = true
    try { return await call(event, 'POST', `/companion/v1/notes/${encodeURIComponent(id.trim())}/delete`, {}) } finally { busy = false }
  })

  return () => {
    disposed = true
    for (const channel of Object.values(NOTES_CHANNELS)) ipcMain.removeHandler(channel)
  }
}
