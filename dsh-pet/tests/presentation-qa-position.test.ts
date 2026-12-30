import assert from 'node:assert/strict'
import { test } from 'node:test'
import { locateQaPosition } from '../src/renderer/presentation-qa-position.ts'

test('问答定位沿真实播放句序前进，相同句子不跳回开头', () => {
  const answer = '再读一遍。 再读一遍。\n最后一句。'
  const receipt = { turnId: 'q', index: 0, text: '再读一遍。' }
  const first = locateQaPosition(answer, receipt, null)
  assert.deepEqual(first?.range, { start: 0, end: 5 })
  const second = locateQaPosition(answer, { ...receipt, index: 1 }, first)
  assert.deepEqual(second?.range, { start: 6, end: 11 })
  assert.deepEqual(locateQaPosition(answer + ' 流式追加。', { ...receipt, index: 1 }, second), second)
  assert.equal(locateQaPosition(answer, receipt, second), null, '晚到的旧句不回跳')
})

test('声音与原文的锚对不上时留空，不伪造或借用另一轮的阅读位置', () => {
  const answer = '前缀。 保留引用。 保留引用。'
  const prior = locateQaPosition(answer, { turnId: 'old', index: 0, text: '前缀。' }, null)
  assert.ok(prior)
  assert.equal(locateQaPosition(answer, { turnId: 'new', index: 1, text: '保留引用。' }, prior), null)
  const answerWithMarkup = '播放的 **强调** 文本。'
  assert.deepEqual(locateQaPosition(answerWithMarkup, { turnId: 'new', index: 0, text: '播放的 强调 文本。' }, null)?.range,
    { start: 0, end: answerWithMarkup.length }, '实际朗读省略粗体标记仍能跟随')
  assert.deepEqual(locateQaPosition('> 实际回答。\n实际**回答**。', { turnId: 'new', index: 0, text: '实际回答。' }, null)?.range,
    { start: 8, end: 17 }, '引用里有同样的文字也不能当成朗读位置')
  assert.equal(locateQaPosition('改写的回答。', { turnId: 'new', index: 0, text: '另外回答。' }, null), null)
  assert.deepEqual(locateQaPosition('> 实际回答。\n实际回答。', { turnId: 'new', index: 0, text: '实际回答。' }, null)?.range,
    { start: 8, end: 13 }, '高亮对应真正回答而非被跳过的引用')
  assert.equal(locateQaPosition(answer, { turnId: 'new', index: -1, text: '前缀。' }, null), null)
})
