import assert from 'node:assert/strict'
import { test } from 'node:test'
import { focusBox, type FocusBox, type FocusRegion } from '../src/main/doc-focus.ts'

const at = (x: number, y: number, width = 0.2, height = 0.1): FocusBox => [x, y, width, height]
const regions: FocusRegion[] = [
  { text: '一个总助理，带领一支专家助理团', box: at(0.1, 0) },
  { text: '总助理', box: at(0.4, 0.3) },
  { text: '01', box: at(0, 0.6, 0.05) },
  { text: '研究专家', box: at(0.1, 0.6) },
  { text: '数据专家', box: at(0.5, 0.6) },
  { text: '协作机制：子助理独立会话 / 记忆；默认只读，写文件先提案、再审批。', box: at(0.1, 0.9, 0.8) },
]

test('整句在哪块就框哪块，不把顺带提到的小标题也圈进来', () => {
  assert.deepEqual(focusBox('一个总助理，带领一支专家助理团。', regions), regions[0]!.box)
  assert.deepEqual(focusBox('总助理。', regions), regions[1]!.box)
  assert.deepEqual(focusBox('1，研究专家。', regions), regions[3]!.box, '序号是念稿时并进来的')
  assert.deepEqual(focusBox('默认只读，写文件先提案、再审批。', regions), regions[5]!.box)
})

test('讲稿一句点到好几块：框住它们合起来的范围', () => {
  const box = focusBox('下面分别是研究专家和数据专家。', regions)!
  assert.deepEqual(box.map(value => Math.round(value * 100) / 100), [0.1, 0.6, 0.6, 0.1])
})

test('对不上就不框；几个常见字碰巧一样不算', () => {
  for (const sentence of ['我们接着往下看。', '好。', '。', '大家可以记一下这个文件。']) assert.equal(focusBox(sentence, regions), null, sentence)
  assert.equal(focusBox('下午', [{ text: '上午下午分段', box: at(0, 0) }]), null)
})

test('合起来占了大半页就等于没框，改框最像的那一块', () => {
  const wide: FocusRegion[] = [{ text: '开场背景', box: at(0, 0, 1, 0.1) }, { text: '最后的结论', box: at(0, 0.9, 1, 0.1) }]
  assert.ok(focusBox('从开场背景一路讲到最后的结论。', wide)![3] < 0.2)
})

test('图片：说"请看图"时框图；讲稿里没提到页面文字的句子讲的就是那张图', () => {
  const picture = at(0.5, 0.2, 0.4, 0.5)
  const page: FocusRegion[] = [{ text: '标题在这里', box: at(0, 0) }, { text: '', box: picture }]
  const script = '左边是入口。点进去就能看到待办。'
  assert.deepEqual(focusBox('这段是图片，我跳过，请大家看屏幕自行看一下。', page), picture)
  assert.deepEqual(focusBox('大家先看一下这张图。', page), picture)
  assert.deepEqual(focusBox('点进去就能看到待办。', page, script), picture)
  assert.equal(focusBox('点进去就能看到待办。', page), null, '不是图片讲稿里的话，不能乱指')
  const two = [...page, { text: '', box: at(0.1, 0.3) }]
  assert.equal(focusBox('左边是入口。', two, script), null, '两张图分不清讲哪张，就不指')
})
