/**
 * 工作台「随手记」tab 的命令编码。
 *
 * 为什么不在命令里按空格分词传字段：随手记正文可以是任意多行文字（账号密码、工作流程、
 * 生活琐事），命令通道按空白切词会把正文切碎、换行也留不住。这里把整个请求体
 * 序列化成 JSON 再 base64url 成**一个** token：命令里只有一个不含空白的词，
 * 多长多乱的内容都原样送到服务端。真正的写仍走 /companion/v1/notes 的本人路由。
 */

export type NoteCommand =
  | { action: 'save'; id?: string; title?: string; body?: string; tags?: string[] }
  | { action: 'delete'; id: string }

export const NOTE_SET_USAGE = '用法：/assistant-note-set <编码后的随手记内容>（由工作台「随手记」页生成）'

const MAX_TOKEN = 120_000
const MAX_BODY = 40_000
const MAX_TITLE = 400
const MAX_TAGS = 32
const MAX_TAG = 200

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

function fromBase64Url(token: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(token)) return null
  const padded = token.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (token.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** 把一条随手记写操作编码成命令 token（单个不含空白的词）。 */
export function encodeNoteCommand(command: NoteCommand): string {
  return toBase64Url(JSON.stringify(command))
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** 从命令原始输入解析出落库请求体；形状不对一律返回 null（不猜、不截断）。 */
export function parseNoteCommand(rawInput: string | undefined): NoteCommand | null {
  const raw = (rawInput ?? '').trim()
  if (raw === '') return null
  const token = (raw.startsWith('/') ? raw.slice(raw.indexOf(' ') + 1) : raw).trim()
  if (token === '' || token.length > MAX_TOKEN || /\s/u.test(token)) return null
  const json = fromBase64Url(token)
  if (json === null) return null
  let parsed: unknown
  try { parsed = JSON.parse(json) } catch { return null }
  const payload = record(parsed)
  if (!payload) return null
  if (payload.action === 'delete') {
    if (Object.keys(payload).some(key => !['action', 'id'].includes(key))) return null
    const value = payload.id
    if (typeof value !== 'string' || value.length > 100 || value.trim() === '') return null
    return { action: 'delete', id: value.trim() }
  }
  if (payload.action !== 'save') return null
  if (Object.keys(payload).some(key => !['action', 'id', 'title', 'body', 'tags'].includes(key))) return null
  let id: string | undefined
  let title: string | undefined
  let body: string | undefined
  let tags: string[] | undefined
  if (payload.id !== undefined) {
    const value = payload.id
    if (typeof value !== 'string' || value.length > 100 || value.trim() === '') return null
    id = value.trim()
  }
  if (payload.title !== undefined) {
    const value = payload.title
    if (typeof value !== 'string' || value.length > MAX_TITLE) return null
    title = value
  }
  if (payload.body !== undefined) {
    const value = payload.body
    if (typeof value !== 'string' || value.length > MAX_BODY) return null
    body = value
  }
  if (payload.tags !== undefined) {
    const value = payload.tags
    if (!Array.isArray(value) || value.length > MAX_TAGS) return null
    const list: string[] = []
    for (const tag of value) {
      if (typeof tag !== 'string' || tag.length > MAX_TAG) return null
      list.push(tag)
    }
    tags = list
  }
  if (title === undefined && body === undefined && tags === undefined) return null
  return {
    action: 'save',
    ...(id === undefined ? {} : { id }),
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    ...(tags === undefined ? {} : { tags }),
  }
}
