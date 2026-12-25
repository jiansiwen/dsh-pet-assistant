/**
 * 随手记的本人桌面路由（/companion/v1/notes）：列表、保存、删除与拒绝形状。
 * 不牵扯成员管理本体：直接构造 MemberManagement 并只给 notes 存储。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { MemberManagement } from '../src/member-management.ts'
import { QuickNotesStore } from '../src/quick-notes.ts'

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'note-routes-'))
  let clock = 1_700_000_000_000
  const codec = { encrypt: (value: string) => Buffer.from(value, 'utf8'), decrypt: (value: Buffer) => value.toString('utf8') }
  const store = new QuickNotesStore(path.join(dir, 'notes.json'), codec, () => clock)
  const management = new MemberManagement({ notes: store } as never)
  return { dir, store, management, advance: (ms = 1000) => { clock += ms }, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('/companion/v1/notes 路由', () => {
  it('GET 列表 → POST 保存 → 带 id 修改 → 删除，每次都回最新列表', async () => {
    const h = setup()
    after(() => h.cleanup())
    const empty = await h.management.request('GET', '/companion/v1/notes', null)
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.body, { ok: true, notes: [] })

    const created = await h.management.request('POST', '/companion/v1/notes', { title: '报销网站', body: 'OA 报销系统\n账号 zhangsan', tags: ['工作'] })
    assert.equal(created.status, 200)
    const body = created.body as { ok: boolean; note: { id: string; title: string }; notes: Array<{ id: string }> }
    assert.equal(body.ok, true)
    assert.equal(body.note.title, '报销网站')
    assert.equal(body.notes.length, 1)
    const id = body.note.id

    h.advance()
    const updated = await h.management.request('POST', '/companion/v1/notes', { id, body: '只改了正文' })
    assert.equal(updated.status, 200)
    const afterUpdate = updated.body as { note: { title: string; body: string } }
    assert.equal(afterUpdate.note.title, '报销网站', '未传的字段保持原值')
    assert.equal(afterUpdate.note.body, '只改了正文')

    const removed = await h.management.request('POST', `/companion/v1/notes/${id}/delete`, {})
    assert.equal(removed.status, 200)
    assert.deepEqual((removed.body as { notes: unknown[] }).notes, [])
  })

  it('坏字段 422、未知接口 404、存储未装配 503', async () => {
    const h = setup()
    after(() => h.cleanup())
    const badKey = await h.management.request('POST', '/companion/v1/notes', { body: 'x', secret: 1 })
    assert.equal(badKey.status, 422)
    assert.equal((badKey.body as { code: string }).code, 'INVALID_INPUT')
    const empty = await h.management.request('POST', '/companion/v1/notes', { title: '  ' })
    assert.equal(empty.status, 422)
    assert.match(String((empty.body as { message: string }).message), /要有标题或正文/)
    const missing = await h.management.request('GET', '/companion/v1/notes/abc/nope', null)
    assert.equal(missing.status, 404)

    const withoutStore = new MemberManagement({} as never)
    const unavailable = await withoutStore.request('GET', '/companion/v1/notes', null)
    assert.equal(unavailable.status, 503)
    assert.equal((unavailable.body as { code: string }).code, 'NOTES_UNAVAILABLE')
  })
})
