/**
 * 桌宠侧随手记通道：固定路径、来源校验、入参白名单与回包投影。
 */
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import type { NotesResult } from '../src/main/notes-management.ts'

const handlers = new Map<string, (...args: unknown[]) => Promise<NotesResult>>()
mock.module('electron', { namedExports: {
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<NotesResult>) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
} })
const { registerNotesManagement, projectNotes, NOTES_CHANNELS } = await import('../src/main/notes-management.ts')

const pagePath = 'D:/java/openCode2026/dsh-github/dsh-pet/dist/renderer/index.html'
const pageURL = pathToFileURL(pagePath).href
function stage() {
  let url = pageURL
  const mainFrame = { url }
  return {
    isDestroyed() { return false },
    webContents: { mainFrame, getURL: () => url },
    navigate(next: string) { url = next; mainFrame.url = next },
  }
}
let win: ReturnType<typeof stage> | null
let requests: Array<{ method: string; pathname: string; body: unknown; subject: string }>
let response: { status: number; body: unknown }

function mount() {
  return registerNotesManagement({
    getStageWindow: () => win as never,
    pagePath,
    request: async (method, pathname, body, subject) => {
      requests.push({ method, pathname, body, subject })
      return response
    },
  })
}
const event = () => ({ sender: win!.webContents, senderFrame: win!.webContents.mainFrame })
const row = (patch: Record<string, unknown> = {}) => ({
  id: 'n-1', title: '报销网站', body: 'OA 报销系统', tags: ['工作'], createdAt: 100, updatedAt: 200, ...patch,
})

beforeEach(() => {
  handlers.clear()
  win = stage()
  requests = []
  response = { status: 200, body: { ok: true, notes: [row()] } }
})

test('读取走固定路径，回包只投影认识的字段', async () => {
  mount()
  response.body = { ok: true, notes: [row(), { id: '' }, { id: 'n-2', title: 42, body: 'x', tags: ['a', 7], createdAt: 'bad' }], secret: '不外传' }
  const result = await handlers.get(NOTES_CHANNELS.state)!(event())
  assert.deepEqual(requests, [{ method: 'GET', pathname: '/companion/v1/notes', body: undefined, subject: 'owner' }])
  assert.equal(result.ok, true)
  if (!result.ok) throw new Error('expected ok')
  assert.deepEqual(result.notes, [
    { id: 'n-1', title: '报销网站', body: 'OA 报销系统', tags: ['工作'], createdAt: 100, updatedAt: 200 },
    { id: 'n-2', title: '', body: 'x', tags: ['a'], createdAt: 0, updatedAt: 0 },
  ])
})

test('保存只带白名单字段，带 id 是修改，不带是新建', async () => {
  mount()
  const create = await handlers.get(NOTES_CHANNELS.save)!(event(), { title: '新条目', body: '多行\n正文', tags: ['工作'] })
  assert.equal(create.ok, true)
  assert.deepEqual(requests.at(-1), {
    method: 'POST', pathname: '/companion/v1/notes',
    body: { title: '新条目', body: '多行\n正文', tags: ['工作'] }, subject: 'owner',
  })
  const update = await handlers.get(NOTES_CHANNELS.save)!(event(), { id: 'n-1', body: '只改正文' })
  assert.equal(update.ok, true)
  assert.deepEqual(requests.at(-1)?.body, { id: 'n-1', body: '只改正文' })
})

test('保存前拒绝未知字段与非法类型，不发请求', async () => {
  mount()
  for (const bad of [
    { id: 'n-1', secret: 'x' },
    { body: 'x', tags: 'not-array' },
    { id: '' },
    { title: 'x'.repeat(401) },
  ]) {
    const result = await handlers.get(NOTES_CHANNELS.save)!(event(), bad)
    assert.equal(result.ok, false)
    assert.equal((result as { error: string }).error, 'invalid_input')
  }
  assert.equal(requests.length, 0)
})

test('删除走固定路径，坏编号在请求前拒绝', async () => {
  mount()
  const done = await handlers.get(NOTES_CHANNELS.remove)!(event(), 'n-1')
  assert.equal(done.ok, true)
  assert.deepEqual(requests.at(-1), { method: 'POST', pathname: '/companion/v1/notes/n-1/delete', body: {}, subject: 'owner' })
  for (const bad of ['', '   ', '../etc', 42, null]) {
    const result = await handlers.get(NOTES_CHANNELS.remove)!(event(), bad)
    assert.equal(result.ok, false)
  }
  assert.equal(requests.length, 1)
})

test('非当前舞台来源、导航后的页面一律拒绝且不发请求', async () => {
  mount()
  const outsider = { sender: { mainFrame: {} }, senderFrame: {} }
  assert.equal(((await handlers.get(NOTES_CHANNELS.state)!(outsider)) as { error: string }).error, 'denied')
  win!.navigate('file:///tmp/other.html')
  assert.equal(((await handlers.get(NOTES_CHANNELS.state)!(event())) as { error: string }).error, 'denied')
  assert.equal(((await handlers.get(NOTES_CHANNELS.save)!(event(), { body: 'x' })) as { error: string }).error, 'denied')
  assert.equal(requests.length, 0)
})

test('上游 422 透出原因，非 2xx 与坏回包都如实报错', async () => {
  mount()
  response = { status: 422, body: { code: 'INVALID_INPUT', message: '正文最长 20000 字' } }
  const invalid = await handlers.get(NOTES_CHANNELS.save)!(event(), { body: 'x' })
  assert.equal(invalid.ok, false)
  assert.equal((invalid as { message: string }).message, '正文最长 20000 字')
  response = { status: 500, body: {} }
  assert.equal(((await handlers.get(NOTES_CHANNELS.state)!(event())) as { error: string }).error, 'unavailable')
  response = { status: 200, body: { ok: true } }
  assert.equal(((await handlers.get(NOTES_CHANNELS.state)!(event())) as { error: string }).error, 'invalid_response')
})

test('projectNotes 对非对象回包返回 null，空列表是合法回包', () => {
  assert.equal(projectNotes(null), null)
  assert.equal(projectNotes({ ok: true }), null)
  assert.deepEqual(projectNotes({ ok: true, notes: [] }), [])
})
