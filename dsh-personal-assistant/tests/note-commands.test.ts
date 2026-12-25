/**
 * 随手记命令编解码：多行正文、中文、特殊符号都要能原样往返；坏 token 一律返回 null。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { encodeNoteCommand, parseNoteCommand } from '../src/note-commands.ts'

describe('随手记命令编解码', () => {
  it('save 往返：多行正文、中文、标签与 id 原样保留', () => {
    const command = {
      action: 'save' as const,
      title: '内网报销',
      body: '第一步：打开 https://oa.example.com\n第二步：账号 zhangsan\n密码：abc123!@#',
      tags: ['工作', '报销'],
    }
    const token = encodeNoteCommand(command)
    assert.ok(!/\s/u.test(token), 'token 里不能有空白（命令按空格分词）')
    assert.deepEqual(parseNoteCommand(`/assistant-note-set ${token}`), command)
    assert.deepEqual(parseNoteCommand(token), command, '没有斜杠前缀也能解析')
    const withId = { action: 'save' as const, id: 'abc-123', body: '改一句\n换行也行' }
    assert.deepEqual(parseNoteCommand(`/assistant-note-set ${encodeNoteCommand(withId)}`), withId)
  })

  it('delete 往返', () => {
    const command = { action: 'delete' as const, id: 'note-42' }
    assert.deepEqual(parseNoteCommand(`/assistant-note-set ${encodeNoteCommand(command)}`), command)
  })

  it('坏输入一律返回 null：空、乱码、缺字段、未知动作、夹空白', () => {
    for (const bad of [undefined, '', '/assistant-note-set', '/assistant-note-set 中文乱码', '/assistant-note-set a b c']) {
      assert.equal(parseNoteCommand(bad), null, String(bad))
    }
    const encodeRaw = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
    for (const payload of [
      { action: 'wat' },
      { action: 'delete' },
      { action: 'delete', id: '' },
      { action: 'delete', id: 'x', extra: 1 },
      { action: 'save' },
      { action: 'save', body: 42 },
      { action: 'save', tags: ['a', 1] },
      { action: 'save', body: 'x', unknown: true },
      { action: 'save', id: '  ' , body: 'x' },
    ]) {
      assert.equal(parseNoteCommand(`/assistant-note-set ${encodeRaw(payload)}`), null, JSON.stringify(payload))
    }
  })
})
