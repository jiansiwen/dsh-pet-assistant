/**
 * 随手记存储：CRUD、AES 加密落盘、关键词/标签/时间检索、损坏文件如实报错。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { QuickNotesError, QuickNotesStore } from '../src/quick-notes.ts'
import { fileKeyCodec } from '../src/sub-assistant-secrets.ts'

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'quick-notes-'))
  const file = path.join(dir, 'quick-notes.json')
  const key = path.join(dir, 'quick-notes.key')
  let clock = 1_700_000_000_000
  const dirs = [dir]
  const create = () => new QuickNotesStore(file, fileKeyCodec(key), () => clock)
  return {
    dir, file, key, dirs,
    create,
    advance: (ms = 1000) => { clock += ms },
    now: () => clock,
    cleanup: () => { for (const item of dirs) rmSync(item, { recursive: true, force: true }) },
  }
}

describe('随手记存储', () => {
  it('新建、修改、删除与按更新时间倒序', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    const first = store.save({ title: '内网报销', body: 'https://oa.example.com/reimburse\n账号：zhangsan', tags: ['工作', '报销'] })
    assert.equal(first.created, true)
    h.advance()
    const second = store.save({ body: '周末去交物业费', tags: ['生活'] })
    assert.equal(second.created, true)
    assert.equal(second.note.title, '')
    assert.equal(store.list().map(note => note.id)[0], second.note.id, '新的在前')
    h.advance()
    const updated = store.save({ id: first.note.id, body: 'https://oa.example.com/reimburse\n账号：zhangsan\n密码：到桌面记事本查看' })
    assert.equal(updated.created, false)
    assert.equal(updated.note.createdAt, first.note.createdAt)
    assert.ok(updated.note.updatedAt > first.note.updatedAt)
    assert.deepEqual(updated.note.tags, ['工作', '报销'], '没传的字段保持原值')
    assert.equal(store.list()[0]?.id, first.note.id, '刚改过的排最前')
    assert.equal(store.remove(first.note.id), true)
    assert.equal(store.remove(first.note.id), false, '重复删除返回 false')
    assert.deepEqual(store.list().map(note => note.id), [second.note.id])
  })

  it('落盘内容加密：明文不出现，密钥文件在，重新加载一致', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    const saved = store.save({ title: '银行网站', body: '账号 6222 密码 hunter2-secret', tags: ['账号密码'] })
    const raw = readFileSync(h.file, 'utf8')
    assert.ok(!raw.includes('银行网站'), '标题不应明文落盘')
    assert.ok(!raw.includes('hunter2-secret'), '正文不应明文落盘')
    assert.ok(!raw.includes('账号密码'), '标签不应明文落盘')
    assert.ok(existsSync(h.key), '密钥文件应已创建')
    const reloaded = h.create()
    const again = reloaded.get(saved.note.id)
    assert.equal(again?.title, '银行网站')
    assert.equal(again?.body, '账号 6222 密码 hunter2-secret')
    assert.deepEqual(again?.tags, ['账号密码'])
  })

  it('关键词全部命中才算匹配：记过的查得出、没记过的不乱匹配', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    store.save({ title: '报销网站', body: '内网 OA 报销系统 https://oa.example.com', tags: ['工作'] })
    store.save({ title: '会议室预订', body: 'OA 里搜会议室，提前一天订', tags: ['工作', '流程'] })
    const both = store.search({ query: 'OA 报销' })
    assert.equal(both.matched, 1)
    assert.equal(both.notes[0]?.title, '报销网站')
    assert.equal(store.search({ query: '不存在的关键词' }).matched, 0)
    assert.equal(store.search({ query: 'oa' }).matched, 2, '不区分大小写')
    assert.equal(store.search({ query: '流程' }).matched, 1, '标签也参与匹配')
    assert.equal(store.search({ query: '' }).matched, 2)
  })

  it('按标签与创建时间范围列条目（含当天边界）', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    const day1 = h.now()
    store.save({ title: '周一记的', body: 'a', tags: ['工作'] })
    h.advance(24 * 3600_000)
    const day2 = h.now()
    store.save({ title: '周二记的', body: 'b', tags: ['生活'] })
    h.advance(24 * 3600_000)
    store.save({ title: '周三记的', body: 'c', tags: ['工作', '流程'] })
    assert.deepEqual(store.search({ tags: ['工作'] }).notes.map(n => n.title), ['周三记的', '周一记的'])
    const only2 = store.search({ from: day2, to: day2 + 24 * 3600_000 })
    assert.deepEqual(only2.notes.map(n => n.title), ['周二记的'])
    const sinceDay2 = store.search({ from: day2 })
    assert.deepEqual(sinceDay2.notes.map(n => n.title), ['周三记的', '周二记的'])
    const limited = store.search({ limit: 1 })
    assert.equal(limited.matched, 3)
    assert.equal(limited.notes.length, 1)
    assert.ok(day1 < day2)
  })

  it('校验：空条目、超长字段与不存在的编号如实报错且不落坏数据', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    assert.throws(() => store.save({ title: '  ', body: '' }), /要有标题或正文/)
    assert.throws(() => store.save({ body: 'x'.repeat(20_001) }), /正文最长/)
    assert.throws(() => store.save({ title: 't', tags: Array.from({ length: 13 }, (_, i) => `tag${i}`) }), /标签最多/)
    assert.throws(() => store.save({ id: 'no-such-id', body: 'x' }), /不存在或已被删除/)
    assert.equal(store.list().length, 0)
    assert.equal(existsSync(h.file), false, '一次都没保存成功时不创建数据文件')
  })

  it('数据文件损坏或密文被改时如实报错，不静默清空', () => {
    const h = setup()
    after(() => h.cleanup())
    const store = h.create()
    store.save({ title: '重要记录', body: '不能丢的内容' })
    const good = readFileSync(h.file, 'utf8')
    // 篡改密文：文件形状仍合法，但解不开。
    const tampered = JSON.parse(good) as { version: number; entries: Array<{ data: string }> }
    const data = tampered.entries[0]!.data
    tampered.entries[0]!.data = Buffer.from('broken-ciphertext').toString('base64')
    writeFileSync(h.file, JSON.stringify(tampered), 'utf8')
    assert.throws(() => h.create(), (error: unknown) => error instanceof QuickNotesError && /无法解密/.test(error.message))
    assert.equal(readFileSync(h.file, 'utf8').includes('broken-ciphertext'), false)
    // 不是 JSON：损坏报错，原文件不动。
    writeFileSync(h.file, 'not-json-at-all', 'utf8')
    assert.throws(() => h.create(), (error: unknown) => error instanceof QuickNotesError && /损坏/.test(error.message))
    assert.equal(readFileSync(h.file, 'utf8'), 'not-json-at-all')
    assert.ok(data.length > 0)
  })
})
