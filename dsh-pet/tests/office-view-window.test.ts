import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { pathToFileURL } from 'node:url'

const handlers = new Map<string, (...args: any[]) => any>()
let failLoad = false
let waitForLoad = Promise.resolve()
let current: FakeWindow
class FakeWindow {
  destroyed = false
  visible = false
  readonly events = new Map<string, Array<() => void>>()
  readonly sent: Array<{ channel: string; payload: unknown }> = []
  webContents = {
    mainFrame: { url: '' },
    getURL: () => this.webContents.mainFrame.url,
    send: (channel: string, payload?: unknown) => this.sent.push({ channel, payload }),
    on() {}, setWindowOpenHandler() {},
    session: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, webRequest: { onBeforeRequest() {} } },
  }
  constructor() { current = this }
  setMenuBarVisibility() {}
  once(event: string, callback: () => void) { this.on(event, callback) }
  on(event: string, callback: () => void) { this.events.set(event, [...(this.events.get(event) ?? []), callback]) }
  show() { this.visible = true }
  showInactive() { this.visible = true }
  isVisible() { return this.visible }
  isMinimized() { return false }
  focus() {}
  maximize() {}
  getBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
  close() {
    this.destroyed = true
    for (const callback of this.events.get('closed') ?? []) callback()
  }
  isDestroyed() { return this.destroyed }
  async loadFile(file: string) {
    await waitForLoad
    if (failLoad) throw new Error('隔离模拟窗口加载失败')
    this.webContents.mainFrame.url = pathToFileURL(file).href
  }
}
mock.module('electron', { namedExports: {
  BrowserWindow: FakeWindow,
  ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler), removeHandler: (name: string) => handlers.delete(name) },
} })

const { OfficeViewWindow } = await import('../src/main/office-view-window.ts')
const file = 'D:\\隔离测试\\read.md'
const doc = { path: file, name: 'read.md', fingerprint: '摘要', format: 'markdown' as const, pageCount: null,
  sections: [{ index: 0, heading: '标题', text: '内容', pageNumber: null }] }
const options = { open: async () => ({ ok: true as const, doc }), read: async () => Buffer.from('# 标题\n内容'),
  check: async () => ({ ok: true as const }) }

test('阅读窗口保留最新段号与受控原文读取', async () => {
  failLoad = false
  const view = new OfficeViewWindow(options)
  const dispose = view.registerIpc()
  try {
    assert.equal((await view.show(file, { index: 0, pageNumber: null })).ok, true)
    assert.equal(current.visible, true, '返回成功时窗口已显示，而不是仅创建')
    view.gotoSection(2, null)
    const event = { sender: current.webContents, senderFrame: current.webContents.mainFrame }
    const session = await handlers.get('office-view-session')!(event)
    assert.equal(session.initialSection.index, 2)
    const bytes = await handlers.get('office-view-bytes')!(event, session.token, session.fingerprint)
    assert.equal(Buffer.from(bytes).toString('utf8'), '# 标题\n内容')
  } finally { view.close(); dispose() }
})

test('窗口移动、缩放和全屏切换只通知抬高舞台，bounds 可供初始站位计算', async () => {
  let shown = 0
  const view = new OfficeViewWindow({ ...options, onShown: () => { shown++ } })
  assert.equal((await view.show(file)).ok, true)
  assert.deepEqual(view.bounds(), { x: 0, y: 0, width: 1200, height: 800 })
  for (const event of ['move', 'resize', 'enter-full-screen', 'leave-full-screen']) {
    for (const callback of current.events.get(event) ?? []) callback()
  }
  assert.equal(shown, 4)
  view.close()
})

test('标题栏和阅读器的关闭事件各通知一次，旧窗口关闭不能杀掉新窗口', async () => {
  const closed: string[] = []
  const view = new OfficeViewWindow({ ...options, onClosed: doc => closed.push(doc.fingerprint) })
  assert.equal((await view.show(file)).ok, true)
  const old = current
  old.close()
  assert.equal(view.isOpen(), false)
  assert.deepEqual(closed, [doc.fingerprint])
  assert.equal((await view.show(file)).ok, true)
  old.close()
  assert.equal(view.isOpen(), true)
  view.close()
  assert.deepEqual(closed, [doc.fingerprint, doc.fingerprint])
  assert.equal((await view.show(file)).ok, true)
  view.close(false)
  assert.equal(closed.length, 2, '主进程自身结束不再递归发关闭事件')
})

test('阅读窗口加载失败向调用方返回错误，不冒充已打开', async () => {
  failLoad = true
  const view = new OfficeViewWindow(options)
  const result = await view.show(file)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /加载失败/u)
  assert.equal(view.isOpen(), false)
  failLoad = false
})

test('独立讲解开窗前复核文件与授权，不展示已撤销的文件', async () => {
  const view = new OfficeViewWindow({ ...options, check: async () => ({ ok: false as const, error: '授权已撤销' }) })
  const expected = { fingerprint: doc.fingerprint, allowed: () => true }
  assert.deepEqual(await view.show(file, null, expected), { ok: false, error: '授权已撤销' })
  assert.equal(view.isOpen(), false)
})

test('打开 HTML 时会话失效：不显示迟到的文档窗', async () => {
  let finish!: () => void
  waitForLoad = new Promise(resolve => { finish = resolve })
  const view = new OfficeViewWindow(options)
  let stillBound = true
  try {
    const result = view.show(file, null, { fingerprint: doc.fingerprint, allowed: () => stillBound })
    await new Promise(resolve => setImmediate(resolve))
    const window = current
    assert.equal(view.isOpen(), true, '本地窗口已创建、等待读取 HTML')
    assert.equal(window.visible, false)
    stillBound = false
    finish()
    assert.equal((await result).ok, false)
    assert.equal(window.visible, false)
    assert.equal(view.isOpen(), false)
  } finally { finish(); view.close() }
})

test('加载中关窗返回取消，不能按普通加载失败继续朗读', async () => {
  let finish!: () => void
  waitForLoad = new Promise(resolve => { finish = resolve })
  const view = new OfficeViewWindow(options)
  try {
    const opening = view.show(file)
    await new Promise(resolve => setImmediate(resolve))
    current.close()
    finish()
    const result = await opening
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, true)
    assert.equal(view.isOpen(), false)
  } finally { finish(); view.close() }
})

test('Office 问答桥只接收已登记页面、本阅读令牌和本场演讲的动作', async () => {
  const actions: unknown[][] = []
  const view = new OfficeViewWindow({ ...options, onQaAction: async (...args) => { actions.push(args); return { ok: true } } })
  const dispose = view.registerIpc()
  const invoke = handlers.get('office-view-qa-action')!
  const snapshot = handlers.get('office-view-session')!
  try {
    const readyQa = { sessionId: 'talk', visible: false }
    assert.equal(view.setQa(readyQa), false)
    assert.ok((await view.show(file)).ok)
    const event = { sender: current.webContents, senderFrame: current.webContents.mainFrame }
    const { token } = snapshot(event)
    assert.equal(snapshot(event).qa, null, '普通阅读不显示问答')
    current.visible = false
    assert.equal(view.setQa(readyQa), true)
    assert.equal(current.visible, false, '开讲及关闭问答不会强行恢复窗口')
    assert.deepEqual(snapshot(event).qa, readyQa)
    assert.equal((await invoke(event, token, 'send', 'talk', '不打开就发')).ok, false)
    assert.equal((await invoke(event, token, 'show', 'talk')).ok, true)
    const visibleQa = { ...readyQa, visible: true, turnId: 'q', answer: '第一句。第二句。', readAloud: true,
      spoken: { turnId: 'q', index: 0, text: '第一句。' }, playing: true }
    assert.equal(view.setQa(visibleQa), true)
    assert.equal(current.visible, true, '明确提问时才无焦点恢复阅读窗')
    assert.deepEqual(current.sent.at(-1), { channel: 'office-view-command', payload: { type: 'qa', token, state: visibleQa } })
    assert.deepEqual(snapshot(event).qa, visibleQa)
    current.visible = false
    assert.equal(view.setQa({ ...visibleQa, answer: '新增一句' }), true)
    assert.equal(current.visible, false, '用户再隐藏窗口时，不被后续输出强行打开')

    const foreign = { ...event, sender: { ...event.sender } }
    const subframe = { ...event, senderFrame: { ...event.senderFrame } }
    for (const args of [[foreign, token, 'send', 'talk', '问题'], [subframe, token, 'show', 'talk'],
      [event, 'bad', 'send', 'talk', '问题'], [event, token, 'send', 'old-talk', '问题'],
      [event, token, 'command', 'talk'], [event, token, 'resume', 'talk', '多余内容'],
      [event, token, 'send', 'talk', '   '], [event, token, 'send', 'talk', '字'.repeat(8001)]]) {
      assert.equal((await invoke(...args)).ok, false)
    }
    assert.equal((await invoke(event, token, 'send', 'talk', '  第二个问题？  ')).ok, true)
    assert.equal((await invoke(event, token, 'dismiss', 'talk')).ok, true)
    assert.equal((await invoke(event, token, 'resume', 'talk')).ok, true)
    assert.deepEqual(actions, [['show', 'talk'], ['send', 'talk', '第二个问题？'], ['dismiss', 'talk'], ['resume', 'talk']])

    assert.ok((await view.show(file)).ok)
    assert.equal(snapshot(event).qa, null, '替换阅读会话时撤下问答')
    assert.notEqual(snapshot(event).token, token)
    assert.equal((await invoke(event, token, 'show', 'talk')).ok, false)
    assert.equal(view.setQa(readyQa), true)
    const fresh = snapshot(event).token
    current.close()
    assert.equal((await invoke(event, fresh, 'show', 'talk')).ok, false)
    assert.equal(view.setQa(readyQa), false)
  } finally { view.close(); dispose() }
  assert.equal(handlers.has('office-view-qa-action'), false)
})
