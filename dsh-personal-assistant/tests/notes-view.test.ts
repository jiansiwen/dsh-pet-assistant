/**
 * 工作台「随手记」视图纯逻辑：回包解析、显示名、标签解析、筛选与时间格式。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  NOTES_UNAVAILABLE, allNoteTags, filterNotes, formatNoteTime, noteDisplayTitle,
  parseNoteTags, parseNotes, type NoteRow,
} from '../src/client/notes-view.ts'

const note = (patch: Partial<NoteRow>): NoteRow => ({
  id: 'n1', title: '', body: '', tags: [], createdAt: 1, updatedAt: 1, ...patch,
})

describe('随手记回包解析', () => {
  it('正常回包解析成行；缺字段按空值兜底', () => {
    const snap = parseNotes(JSON.stringify({ ok: true, notes: [
      { id: 'a', title: '报销', body: 'OA 报销系统', tags: ['工作'], createdAt: 10, updatedAt: 20 },
      { id: 'b', body: '只有正文' },
      { nope: true },
    ] }))
    assert.equal(snap.unavailable, false)
    assert.equal(snap.notes.length, 2)
    assert.equal(snap.notes[0]?.title, '报销')
    assert.deepEqual(snap.notes[1]?.tags, [])
    assert.equal(snap.notes[1]?.title, '')
  })

  it('读不到/坏了归 unavailable，并带一句能显示的原因', () => {
    for (const text of ['', 'not json', JSON.stringify({ ok: false, message: '随手记暂时读不到' }), JSON.stringify({ ok: true })]) {
      const snap = parseNotes(text)
      assert.equal(snap.unavailable, true, text)
      assert.deepEqual(snap.notes, [])
    }
    assert.equal(NOTES_UNAVAILABLE.unavailable, true)
    assert.ok(parseNotes('garbage').message)
  })
})

describe('随手记展示与筛选', () => {
  it('显示名：有标题用标题，没有用正文首行，再没有叫未命名', () => {
    assert.equal(noteDisplayTitle(note({ title: '标题', body: '正文' })), '标题')
    assert.equal(noteDisplayTitle(note({ body: '\n\n第一行正文\n第二行' })), '第一行正文')
    assert.equal(noteDisplayTitle(note({ title: '   ', body: '  ' })), '未命名')
  })

  it('标签输入框：逗号、顿号、空白都算分隔并去重', () => {
    assert.deepEqual(parseNoteTags('工作，报销、账号 工作  密码'), ['工作', '报销', '账号', '密码'])
    assert.deepEqual(parseNoteTags('   '), [])
  })

  it('筛选：关键词全部命中（标题/正文/标签），可按标签限定', () => {
    const notes = [
      note({ id: 'a', title: '报销网站', body: '内网 OA 报销系统', tags: ['工作'] }),
      note({ id: 'b', title: '交物业费', body: '小区东门', tags: ['生活'] }),
    ]
    assert.deepEqual(filterNotes(notes, '', null).map(n => n.id), ['a', 'b'])
    assert.deepEqual(filterNotes(notes, 'OA 报销', null).map(n => n.id), ['a'])
    assert.deepEqual(filterNotes(notes, '报销 物业费', null).map(n => n.id), [], '多个词要全部命中')
    assert.deepEqual(filterNotes(notes, '', '生活').map(n => n.id), ['b'])
    assert.deepEqual(filterNotes(notes, '报销', '生活').map(n => n.id), [])
    assert.deepEqual(allNoteTags(notes), ['工作', '生活'])
  })

  it('时间格式 YYYY-MM-DD HH:mm，非法值给空串', () => {
    const ms = new Date(2026, 11, 19, 8, 5).getTime()
    assert.equal(formatNoteTime(ms), '2026-12-19 08:05')
    assert.equal(formatNoteTime(0), '')
  })
})
