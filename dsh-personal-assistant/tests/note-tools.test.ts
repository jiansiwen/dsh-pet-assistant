/**
 * 随手记 AI 工具：记（自动带标题标签由模型传）、查（关键词/标签/时间列）、
 * 删（两段式确认：不带 confirm 绝不删）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { registerNoteTools } from '../src/note-tools.ts'
import { QuickNotesStore } from '../src/quick-notes.ts'

type Tool = {
  name: string
  execute(args: Record<string, unknown>): Promise<string>
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'note-tools-'))
  let clock = 1_700_000_000_000
  const codec = { encrypt: (value: string) => Buffer.from(value, 'utf8'), decrypt: (value: Buffer) => value.toString('utf8') }
  const store = new QuickNotesStore(path.join(dir, 'notes.json'), codec, () => clock)
  const tools = new Map<string, Tool>()
  const host = { tools: { register: (definition: unknown) => {
    const tool = definition as Tool
    tools.set(tool.name, tool)
    return () => { tools.delete(tool.name) }
  } } }
  const dispose = registerNoteTools(host, store)
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    JSON.parse(await tools.get(name)!.execute(args)) as Record<string, unknown>
  return { dir, store, tools, call, dispose, advance: (ms = 1000) => { clock += ms }, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('随手记工具', () => {
  it('注册三个工具，撤回后全部移除', () => {
    const h = setup()
    after(() => h.cleanup())
    assert.deepEqual([...h.tools.keys()].sort(), ['personal_assistant_note_delete', 'personal_assistant_note_save', 'personal_assistant_note_search'])
    h.dispose()
    assert.equal(h.tools.size, 0)
  })

  it('save 新建带 AI 起的标题与标签；带 id 只改传入字段', async () => {
    const h = setup()
    after(() => h.cleanup())
    const created = await h.call('personal_assistant_note_save', {
      title: '内网报销系统', body: '网址 https://oa.example.com/reimburse\n账号 zhangsan\n密码待填', tags: ['工作', '报销'],
    })
    assert.equal(created.saved, true)
    assert.equal(created.created, true)
    const note = created.note as Record<string, unknown>
    assert.equal(note.title, '内网报销系统')
    assert.deepEqual(note.tags, ['工作', '报销'])
    assert.equal(typeof note.id, 'string')
    // 修改：只传 id + body，标题和标签保持原样。
    const updated = await h.call('personal_assistant_note_save', { id: note.id, body: '网址 https://oa.example.com/reimburse\n账号 zhangsan\n密码：abc123' })
    assert.equal(updated.saved, true)
    assert.equal(updated.created, false)
    assert.equal((updated.note as Record<string, unknown>).title, '内网报销系统')
    assert.deepEqual((updated.note as Record<string, unknown>).tags, ['工作', '报销'])
    assert.ok(String((updated.note as Record<string, unknown>).body).includes('abc123'))
  })

  it('save 拒绝空内容（saved=false），类型不对由工具 schema 先拦下', async () => {
    const h = setup()
    after(() => h.cleanup())
    const empty = await h.call('personal_assistant_note_save', { title: ' ', body: '' })
    assert.equal(empty.saved, false)
    assert.match(String(empty.error), /要有标题或正文/)
    await assert.rejects(() => h.call('personal_assistant_note_save', { body: 'x', tags: 'not-array' }), /invalid arguments|must be an array/i)
    const missing = await h.call('personal_assistant_note_save', { id: 'nope', body: 'x' })
    assert.equal(missing.saved, false)
    assert.match(String(missing.error), /不存在或已被删除/)
  })

  it('search：记过的查得出、没记过的不乱匹配，支持标签和时间列条目', async () => {
    const h = setup()
    after(() => h.cleanup())
    await h.call('personal_assistant_note_save', { title: '报销网站', body: '内网 OA 报销系统', tags: ['工作'] })
    h.advance(24 * 3600_000)
    await h.call('personal_assistant_note_save', { title: '去交物业费', body: '物业在小区东门', tags: ['生活'] })
    const hit = await h.call('personal_assistant_note_search', { query: '报销' })
    assert.equal(hit.matched, 1)
    assert.equal((hit.notes as Array<Record<string, unknown>>)[0]?.title, '报销网站')
    const miss = await h.call('personal_assistant_note_search', { query: '根本没有记过的东西' })
    assert.equal(miss.matched, 0)
    assert.deepEqual(miss.notes, [])
    assert.equal(typeof miss.message, 'string')
    const byTag = await h.call('personal_assistant_note_search', { tags: ['生活'] })
    assert.deepEqual((byTag.notes as Array<Record<string, unknown>>).map(n => n.title), ['去交物业费'])
    // 按 YYYY-MM-DD 列某一天：to 含当天。
    const firstDay = new Date(1_700_000_000_000)
    const pad = (v: number) => String(v).padStart(2, '0')
    const day = `${firstDay.getFullYear()}-${pad(firstDay.getMonth() + 1)}-${pad(firstDay.getDate())}`
    const inDay = await h.call('personal_assistant_note_search', { from: day, to: day })
    assert.deepEqual((inDay.notes as Array<Record<string, unknown>>).map(n => n.title), ['报销网站'])
    const bad = await h.call('personal_assistant_note_search', { from: 'not-a-date' })
    assert.match(String(bad.error), /日期无效|时间无效/)
  })

  it('delete 两段式：不带 confirm 只回待确认不删，带 confirm=true 才删', async () => {
    const h = setup()
    after(() => h.cleanup())
    const saved = await h.call('personal_assistant_note_save', { title: '待删条目', body: '内容' })
    const id = (saved.note as Record<string, unknown>).id as string
    const asked = await h.call('personal_assistant_note_delete', { id })
    assert.equal(asked.deleted, false)
    assert.equal(asked.needsConfirmation, true)
    assert.equal((asked.note as Record<string, unknown>).title, '待删条目')
    assert.match(String(asked.message), /确认/)
    assert.ok(h.store.get(id) !== null, '未确认时不删除')
    const done = await h.call('personal_assistant_note_delete', { id, confirm: true })
    assert.equal(done.deleted, true)
    assert.equal(h.store.get(id), null)
    const again = await h.call('personal_assistant_note_delete', { id, confirm: true })
    assert.equal(again.deleted, false)
  })
})
