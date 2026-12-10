import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hitTestBoxes, isSessionCommand, shouldDismissOverlay, stageMouseInteractiveAt, validBoxes } from '../src/main/overlay-state.ts'
import { entriesForPresentation, mergeEntries, mergeSession, overlayPosition, presentationCutoffOf, resolveChatDock } from '../src/renderer/session-view.ts'
import type { SessionEntry, SessionSnapshot } from '../src/session-types.js'

const box = { x1: 100, y1: 100, x2: 200, y2: 200 }
const outside = { x: 20, y: 20, time: 101 }
const visible = { open: true, running: false, blocked: false, after: 100, boxes: [box] }

test('运行中点击其他应用不收起；完成后原地下一次点击才收起', () => {
  assert.equal(shouldDismissOverlay({ ...visible, running: true }, outside), false)
  assert.equal(shouldDismissOverlay(visible, { ...outside, time: 99 }), false)
  assert.equal(shouldDismissOverlay(visible, { ...outside, time: 100 }), false)
  assert.equal(shouldDismissOverlay(visible, outside), true)
})
test('内部区域、菜单或管理交互不自动收起；隐藏状态不重复触发', () => {
  assert.equal(shouldDismissOverlay(visible, { x: 150, y: 150, time: 101 }), false)
  assert.equal(shouldDismissOverlay({ ...visible, blocked: true }, outside), false)
  assert.equal(shouldDismissOverlay({ ...visible, open: false }, outside), false)
})
test('固定头顶：完整可见时钉在头顶，被屏幕裁掉时改走避让', () => {
  const viewport = { width: 1536, height: 864 }
  const size = { width: 440, height: 400 }
  // 间隙 12px：横向取角色中心，底边离角色头顶 12px；side 表明这次挂在哪个方向。
  assert.deepEqual(overlayPosition({ x: 500, y: 700 }, size, 150, viewport, 'top'), { x: 355, y: 288, side: 'above' })
  // 贴屏幕顶部时头顶根本放不下：此时硬钉会把对话框推出屏幕，所以落到角色下方并夹回视口。
  assert.deepEqual(overlayPosition({ x: 100, y: 8 }, size, 150, viewport, 'top'), { x: 8, y: 170, side: 'below' })
})
test('演讲问答框严格头顶：空间不足也不换侧、不夹回，允许溢出屏幕', () => {
  const viewport = { width: 1536, height: 864 }
  const size = { width: 440, height: 400 }
  assert.deepEqual(overlayPosition({ x: 100, y: 8 }, size, 150, viewport, 'top-strict'), { x: -45, y: -404, side: 'above' })
  assert.deepEqual(overlayPosition({ x: 0, y: 400 }, size, 150, viewport, 'top-strict'), { x: -145, y: -12, side: 'above' })
})
test('会话框自动避边关闭时必须走严格头顶，不能回落到自动避让', () => {
  assert.equal(resolveChatDock('top'), 'top-strict')
  assert.equal(resolveChatDock('auto'), 'auto')
})
test('自适应：上方放不下时换到下方，左右也不够时换到侧面', () => {
  const viewport = { width: 1536, height: 864 }
  const size = { width: 440, height: 400 }
  assert.deepEqual(overlayPosition({ x: 700, y: 8 }, size, 150, viewport, 'auto'), { x: 555, y: 170, side: 'below' })
  assert.deepEqual(overlayPosition({ x: 0, y: 400 }, size, 150, viewport, 'auto'), { x: 162, y: 275, side: 'right' })
})
test('自适应：四个方向都放不下时选溢出最少的并整体夹回视口', () => {
  const positioned = overlayPosition(
    { x: 100, y: 100 },
    { width: 200, height: 200 },
    150,
    { width: 300, height: 300 },
    'auto',
  )
  // side 是给界面画朝向用的，跟坐标一起返回；夹回只改坐标，不改这次选中的方向。
  assert.deepEqual(positioned, { x: 75, y: 8, side: 'above' })
})
test('屏幕命中区域与命令只接受有效边界输入', () => {
  assert.equal(validBoxes([box]), true)
  assert.equal(validBoxes([{ ...box, x1: Infinity }]), false)
  assert.equal(validBoxes([{ ...box, x1: 201 }]), false)
  assert.equal(validBoxes(Array(65).fill(box)), false)
  assert.equal(isSessionCommand({ kind: 'prompt', bindingId: 'a', text: '你好' }), true)
  assert.equal(isSessionCommand({ kind: 'permission', bindingId: 'a', value: 'workspace-write' }), true)
  assert.equal(isSessionCommand({ kind: 'permission', bindingId: 'a', value: 'full\n/other' }), false)
  assert.equal(isSessionCommand({ kind: 'prompt', bindingId: '', text: '你好' }), false)
  assert.equal(isSessionCommand({ kind: 'prompt', bindingId: 'a', text: ' ' }), false)
  assert.equal(isSessionCommand({ kind: 'unknown', bindingId: 'a' }), false)
})

test('主进程命中校准：边界算内部，空区域和外部都不接收鼠标', () => {
  assert.equal(hitTestBoxes([box], 100, 100), true)
  assert.equal(hitTestBoxes([box], 200, 200), true)
  assert.equal(hitTestBoxes([box], 99, 150), false)
  assert.equal(hitTestBoxes([box], 150, 201), false)
  assert.equal(hitTestBoxes([], 150, 150), false)
})

test('主进程命中校准：窗口偏移正确换算，拖拽期间始终接收鼠标', () => {
  const bounds = { x: 1000, y: 200 }
  assert.equal(stageMouseInteractiveAt([box], { x: 1100, y: 300 }, bounds, false), true)
  assert.equal(stageMouseInteractiveAt([box], { x: 1200, y: 400 }, bounds, false), true)
  assert.equal(stageMouseInteractiveAt([box], { x: 1099, y: 300 }, bounds, false), false)
  assert.equal(stageMouseInteractiveAt([box], { x: 10, y: 10 }, bounds, true), true)
})
const entry = (id: string, seq: number, text: string): SessionEntry => ({ id, seq, text, role: 'assistant', kind: 'text' })
const snapshot = (bindingId: string, cursor: number, entries: SessionEntry[]): SessionSnapshot => ({
  sessionId: bindingId, bindingId, cursor, entries, title: '', status: 'running', hasMore: true, beforeSeq: 10,
  model: null, models: [], permissions: [], permission: null,
  capabilities: { prompt: true, cancel: true, models: false, permissions: false, history: true },
})
test('按消息身份去重并替换流式文本，不追加同一条回声', () => {
  assert.deepEqual(mergeEntries([entry('a', 1, '你')], [entry('a', 1, '你好'), entry('b', 2, '下一条')]),
    [entry('a', 1, '你好'), entry('b', 2, '下一条')])
})
test('增量保留历史页边界，过期游标不覆盖新内容，换绑清空旧历史', () => {
  const first = snapshot('a', 20, [entry('old', 10, '旧消息')])
  const update = snapshot('a', 22, [entry('new', 21, '新消息')])
  update.beforeSeq = 21
  const merged = mergeSession(first, update)
  assert.equal(merged.entries.length, 2)
  assert.equal(merged.beforeSeq, 10)
  assert.equal(mergeSession(merged, first), merged)
  assert.deepEqual(mergeSession(merged, { ...update, reset: true }).entries, update.entries)
  assert.equal(mergeSession(merged, snapshot('b', 1, [])).entries.length, 0)
})

test('撤下未提交的流式条目，保留已经显示的历史；同一步的新尝试仍能追加', () => {
  const first = snapshot('a', 5, [entry('old', 1, '历史'), entry('preview', 4, '未提交')])
  const update = { ...snapshot('a', 6, []), removedEntryIds: ['preview'] }
  const after = mergeSession(first, update)
  assert.deepEqual(after.entries.map(item => item.text), ['历史'])
  assert.deepEqual(mergeSession(after, snapshot('a', 7, [entry('preview', 6, '新尝试')])).entries.map(item => item.text), ['历史', '新尝试'])
})

// ===== 演示隐私模式（M5-05）：只决定渲染哪些，不删数据 =====

test('演示模式：分界之前的一律不可见，之后新产生的照常显示', () => {
  const before = [entry('a', 1, '私人对话'), entry('b', 2, '更私人的内容')]
  const cutoff = presentationCutoffOf(before)
  assert.equal(cutoff, 2, '分界应是当前最大 seq')

  const { visible, hidden } = entriesForPresentation([...before, entry('c', 3, '演示中的新内容')], cutoff)
  assert.deepEqual(visible.map(item => item.id), ['c'], '只有分界之后的可见')
  assert.equal(hidden, 2, '被藏起来的条数要对得上，界面要显示它')

  // 关掉演示模式（cutoff = null）：同一批数据原样全部回来 —— 证明这里只过滤、没删除。
  const restored = entriesForPresentation([...before, entry('c', 3, '演示中的新内容')], null)
  assert.equal(restored.visible.length, 3)
  assert.equal(restored.hidden, 0)
})

test('演示模式：往上翻历史插入更早的条目时，分界不跟着漂移', () => {
  const cutoff = presentationCutoffOf([entry('b', 5, '开启时的最新一条')])
  // 翻历史把 seq 更小的条目插到数组**前面**：按下标分界会错位，按 seq 不会。
  const afterPaging = [entry('z', 1, '更早的历史'), entry('b', 5, '开启时的最新一条'), entry('c', 6, '新消息')]
  const { visible, hidden } = entriesForPresentation(afterPaging, cutoff)
  assert.deepEqual(visible.map(item => item.id), ['c'], '翻出来的旧历史不能被露出来')
  assert.equal(hidden, 2)
})

test('演示模式：空历史没有可分界的对象，返回 null 表示不隐藏', () => {
  assert.equal(presentationCutoffOf([]), null)
  const { visible, hidden } = entriesForPresentation([entry('a', 1, '第一条')], null)
  assert.equal(visible.length, 1)
  assert.equal(hidden, 0)
})
