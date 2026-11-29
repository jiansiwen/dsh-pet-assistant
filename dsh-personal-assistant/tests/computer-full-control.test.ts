import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { BeforeEffectError } from '../src/assistant-approval.ts'
import { createComputerHost, registerComputerTools } from '../src/computer.ts'
import { validKeyCombo } from '../src/computer-full.ts'

const target = { windowId: '3741140', pid: 22516, processPath: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
  processStartedAt: '639313061532709452', className: 'MozillaWindowClass', title: '拉卡拉协同办公系统 — Mozilla Firefox',
  left: -9, top: -9, width: 1938, height: 1048 }
const account = { runtimeId: [42, 1, 1], name: '账号', type: 'ControlType.Edit', className: '', left: 1000, top: 400, width: 200, height: 30, isPassword: false }
const captchaBox = { runtimeId: [42, 1, 2], name: '请输入验证码', type: 'ControlType.Edit', className: 'input1', left: 1000, top: 500, width: 120, height: 30, isPassword: false }
const captchaImage = { runtimeId: [42, 1, 3], name: '', type: 'ControlType.Image', className: '', left: 1130, top: 500, width: 80, height: 30, isPassword: false }
const loginButton = { runtimeId: [42, 1, 4], name: '登录', type: 'ControlType.Button', className: 'hand lgsm', left: 1000, top: 600, width: 200, height: 40, isPassword: false }
const password = { runtimeId: [42, 1, 5], name: '密码', type: 'ControlType.Edit', className: '', left: 1000, top: 450, width: 200, height: 30, isPassword: true }

/** 结构合法的最小 PNG：截图校验只看签名、IHDR 尺寸与块结构。 */
function png(width: number, height: number): string {
  const chunk = (type: string, data: Buffer) => {
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    return Buffer.concat([size, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', Buffer.from([1, 2, 3, 4])),
    chunk('IEND', Buffer.alloc(0))]).toString('base64')
}

function fixture(options: { full?: boolean; seesImages?: boolean; autoOn?: boolean; withPassword?: boolean; foregroundIsBrowser?: boolean; managed?: boolean; native?: any } = {}) {
  const tools = new Map<string, any>()
  const calls: Array<Record<string, any>> = []
  const submissions: Array<{ subject: string; tool: string; quiet: boolean | undefined }> = []
  const strict: unknown[] = []
  const saved: Array<{ data: Buffer; mediaType: string; name: string }> = []
  const run = async (_script: string, payload: Record<string, unknown>) => {
    calls.push(structuredClone(payload))
    switch (payload.action) {
      case 'xfind': return { ok: true, action: 'xfind', target }
      case 'snapshot': return { ok: true, target: options.foregroundIsBrowser ? target : { ...target, pid: 35292,
        processPath: 'D:\\java\\DeepSeek Harness\\DeepSeek Harness.exe', className: 'Chrome_WidgetWin_1', title: '会议室预订员｜工作会话 — DeepSeek Harness' } }
      case 'xlook': return { ok: true, target, truncated: false, focused: null, document: '拉卡拉协同办公系统',
        tree: ['[0] ControlType.Edit "账号" value="jiansiwen_sh"', '[-] ControlType.Edit "受保护输入" (密码框)', '[1] ControlType.Edit "请输入验证码" value=""',
          '[2] ControlType.Image "" id=hand', '[3] ControlType.Button "登录"'],
        elements: options.withPassword ? [account, captchaBox, captchaImage, loginButton, password] : [account, captchaBox, captchaImage, loginButton] }
      case 'xact': return { ok: true, action: 'xact', kind: payload.kind,
        headless: !!payload.control && ['invoke', 'setvalue', 'focus', 'select', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'scrollto'].includes(String(payload.kind)),
        target: { ...target, title: payload.kind === 'click' ? '拉卡拉协同办公系统 - 首页 — Mozilla Firefox' : target.title },
        point: { x: 1100, y: 620 }, method: payload.kind === 'type' ? 'keyboard' : payload.kind, verified: false }
      case 'xcapture': return { ok: true, target, region: { left: 1126, top: 496, width: 88, height: 38 }, pixelWidth: 360, pixelHeight: 155,
        zoomed: true, pngBase64: png(360, 155) }
      case 'xshot': {
        const rect = payload.rect as { left: number; top: number; width: number; height: number } | undefined
        const displays = [
          { index: 1, name: '\\\\.\\DISPLAY1', left: 0, top: 0, width: 1920, height: 1080, primary: true },
          { index: 2, name: '\\\\.\\DISPLAY2', left: 1920, top: 0, width: 1920, height: 1080, primary: false },
        ]
        if (rect) {
          return { ok: true, action: 'xshot', region: rect, pixelWidth: 400, pixelHeight: 200, pngBase64: png(400, 200),
            displays, display: null, foreground: { windowId: target.windowId, title: target.title, process: 'firefox', own: false, pid: target.pid, processStartedAt: target.processStartedAt },
            cursor: [1200, 540] }
        }
        const display = payload.display === 2 ? 2 : 1
        const chosen = displays[display - 1]
        return { ok: true, action: 'xshot', region: { left: chosen.left, top: chosen.top, width: chosen.width, height: chosen.height },
          pixelWidth: 1600, pixelHeight: 900, pngBase64: png(1600, 900), displays, display,
          foreground: { windowId: target.windowId, title: target.title, process: 'firefox', own: false, pid: target.pid, processStartedAt: target.processStartedAt },
          cursor: [chosen.left + 960, chosen.top + 540] }
      }
      case 'xdo': {
        const displays = [{ index: 1, name: '\\\\.\\DISPLAY1', left: 0, top: 0, width: 1920, height: 1080, primary: true }]
        return { ok: true, action: 'xdo', kind: payload.kind,
          point: payload.x !== undefined ? { x: payload.x, y: payload.y } : null,
          method: payload.kind === 'activate' ? target.title : payload.kind,
          foreground: { windowId: target.windowId, title: target.title, process: 'firefox', own: false, pid: target.pid, processStartedAt: target.processStartedAt },
          cursor: [960, 540], verified: false,
          ...(payload.after === true ? { displays, shot: { region: { left: 0, top: 0, width: 1920, height: 1080 }, pixelWidth: 1600, pixelHeight: 900, pngBase64: png(1600, 900), display: 1 } } : {}) }
      }
      case 'xopen': return { ok: true, target, browser: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe' }
      case 'look': return { ok: true, target, tree: [], elements: [], truncated: false }
    }
    throw new Error(`未预期的动作 ${String(payload.action)}`)
  }
  const bridge = {
    submitAssistant: (submission: unknown) => { strict.push(submission); return { proposalId: 'strict-1' } },
    invalidateAssistantApprovals: () => {},
    desktopBinding: (agent: { id?: string }) => agent?.id === 'desktop-session' ? binding : null,
    submitAssistantAuto: async (submission: { subject: string; tool: string; execute(): unknown }, opts?: { quiet?: boolean }) => {
      submissions.push({ subject: submission.subject, tool: submission.tool, quiet: opts?.quiet })
      if (options.autoOn === false) return { proposal: { proposalId: 'pending-1' } }
      submission.execute()
      return { proposal: { proposalId: 'auto-1' }, auto: { ok: true } }
    },
  }
  let binding = 'binding-1'
  const fullOn = () => options.full ?? true
  // 桌宠派活给成员时锁定的是"当时"的桌面绑定；完全操作模式下重塑绑定不该把正在干活的成员踢断。
  const desktopSession = options.managed
    ? { binding: 'binding-1', desktopOrigin: true, isCurrent: () => (fullOn() ? true : binding === 'binding-1') }
    : undefined
  const attachments = {
    imageLimits: { maxImageBytes: 5_000_000, maxMessageImageBytes: 5_000_000, maxImagePixels: 4_000_000, maxImageDimension: 2000,
      maxImagesPerMessage: 10, mediaTypes: ['image/png'] },
    saveImage: async (input: { data: Buffer; mediaType: string; name: string }) => {
      saved.push({ ...input, data: Buffer.from(input.data) })
      return { attachmentId: `att-${saved.length}`, mediaType: 'image/png', bytes: input.data.length,
        width: input.data.readUInt32BE(16), height: input.data.readUInt32BE(20) }
    },
  }
  const llm = { resolveModelInfo: async () => ({ inputModalities: options.seesImages === false ? ['text'] : ['text', 'image'] }) }
  const ctx = { get: (name: string) => name === 'llm' ? llm : name === 'attachments' ? attachments : undefined, on: () => () => {} }
  const exec = { agent: { id: options.managed ? 'member-child-1' : 'desktop-session', options: { provider: 'lakala-pri', model: 'deepseek-flash' }, ctx,
    session: { requestHeader: () => undefined } }, signal: new AbortController().signal }
  const dispose = registerComputerTools({ tools: { register(def: any) { tools.set(def.name, def); return () => tools.delete(def.name) } } },
    { scriptDir: 'C:\\fixture', shotDir: 'C:\\fixture', approvalMode: () => 'manual', bridge: bridge as never, log: () => {}, run,
      ...(desktopSession ? { desktopSession } : {}), ...(options.native ? { native: options.native } : {}),
      ...(options.platform ? { platform: options.platform } : {}), fullControl: () => options.full ?? true })
  const call = async (name: string, args: unknown) => JSON.parse(await tools.get(`personal_assistant_computer_${name}`)!.execute(args, exec))
  const shoot = async (args: unknown) => await tools.get('personal_assistant_computer_screenshot')!.execute(args, exec) as { text: string; image?: Record<string, unknown> }
  const act = async (args: unknown) => await tools.get('personal_assistant_computer_act')!.execute(args, exec) as { text: string; image?: Record<string, unknown> }
  const raw = async (name: string, args: unknown) => await tools.get(`personal_assistant_${name}`)!.execute(args, exec)
  const nativeCall = async (name: string, args: unknown) => JSON.parse(await tools.get(`personal_assistant_${name}`)!.execute(args, exec))
  return { tools, exec, raw, nativeCall, calls, submissions, strict, saved, call, shoot, act, dispose, rebind: () => { binding = 'binding-2' },
    setAutoOn: (value: boolean) => { options.autoOn = value } }
}

test('免审批模式下 look 一步完成：按程序名找到窗口并读出带编号的网页控件，不走逐次审批', async () => {
  const f = fixture()
  try {
    const result = await f.call('look', { window: 'firefox', webOnly: true })
    assert.equal(result.ok, true)
    assert.equal(typeof result.targetId, 'string')
    assert.equal(result.page, '拉卡拉协同办公系统')
    assert.match(result.controls.join('\n'), /请输入验证码/)
    assert.deepEqual(f.calls.map(item => item.action), ['xfind', 'xlook'])
    assert.equal(f.calls[1].compact, true)
    assert.equal(f.calls[1].webOnly, true)
    assert.deepEqual(f.calls[1].target, target)
    assert.equal(f.strict.length, 0, '不应走逐次审批')
    assert.equal(f.submissions[0].quiet, true, '自动批准时不推送待批快照，避免审批窗口抢前台')
    assert.match(f.submissions[0].subject, /^computer:full:look:/)
  } finally { f.dispose() }
})

test('按编号输入验证码、点登录：一步执行无需 apply，页面跳转改了标题也能继续操作', async () => {
  const f = fixture()
  try {
    const { targetId } = await f.call('look', { window: 'firefox', webOnly: true })
    const typed = await f.call('type', { targetId, index: 1, text: 'AB3K', clear: true })
    assert.equal(typed.ok, true)
    assert.equal(f.calls.at(-1)?.action, 'xact')
    assert.equal(f.calls.at(-1)?.kind, 'type')
    assert.deepEqual(f.calls.at(-1)?.control, captchaBox)
    assert.equal(f.calls.at(-1)?.text, 'AB3K')
    assert.equal(f.calls.at(-1)?.clear, true)
    const clicked = await f.call('click', { targetId, index: 3 })
    assert.equal(clicked.ok, true)
    assert.deepEqual(f.calls.at(-1)?.control, loginButton)
    assert.equal(clicked.window, '拉卡拉协同办公系统 - 首页 — Mozilla Firefox')
    await f.call('click', { targetId, index: 0, button: 'double' })
    assert.equal(f.calls.at(-1)?.kind, 'double')
    assert.equal(f.calls.at(-1)?.target.title, '拉卡拉协同办公系统 - 首页 — Mozilla Firefox', '目标随回执更新，不因标题变化作废')
    const apply = await f.call('apply', { actionId: 'anything' })
    assert.equal(apply.ok, false)
    assert.match(apply.error, /不需要 apply/)
    assert.equal((await f.call('click', { targetId, index: 9 })).ok, false, '越界编号不执行')
    assert.equal((await f.call('click', { targetId })).ok, false, '没有位置不执行')
    assert.equal((await f.call('type', { targetId, index: 1, text: '一行\n两行' })).ok, false)
    assert.equal((await f.call('key', { targetId, keys: '{ENTER}' })).ok, true)
    assert.equal(f.calls.at(-1)?.keys, '{ENTER}')
  } finally { f.dispose() }
})

test('用户明确授权后密码框可以被输入（不再本地拒绝）', async () => {
  const f = fixture({ withPassword: true })
  try {
    const { targetId } = await f.call('look', { window: 'firefox', webOnly: true })
    const typed = await f.call('type', { targetId, index: 4, text: 'secret' })
    assert.equal(typed.ok, true)
    assert.equal(f.calls.at(-1)?.text, 'secret')
  } finally { f.dispose() }
})

test('截图直接给当前模型看：只截验证码并放大，返回图片块与 shotId，截图坐标可直接点击', async () => {
  const f = fixture()
  try {
    const { targetId } = await f.call('look', { window: 'firefox', webOnly: true })
    const value = await f.shoot({ targetId, index: 2 })
    assert.ok(value.image, value.text)
    assert.equal(value.image.attachmentId, 'att-1')
    assert.deepEqual(f.calls.at(-1)?.control, captchaImage)
    assert.equal(f.calls.at(-1)?.action, 'xcapture')
    assert.equal(f.saved[0].mediaType, 'image/png')
    const rendered = f.tools.get('personal_assistant_computer_screenshot').output.render({}, value) as Array<{ type: string }>
    assert.deepEqual(rendered.map(block => block.type), ['text', 'image'])
    const shotId = JSON.parse(value.text).shotId as string
    assert.ok(shotId)
    const clicked = await f.call('click', { targetId, shotId, imageX: 180, imageY: 77 })
    assert.equal(clicked.ok, true)
    assert.equal(f.calls.at(-1)?.x, 1170)
    assert.equal(f.calls.at(-1)?.y, 515)
    assert.equal((await f.call('click', { targetId, shotId, imageX: 999, imageY: 1 })).ok, false, '超出截图范围不点')
  } finally { f.dispose() }
})

test('当前模型不能看图又没带 question 时拒绝截图，且不截屏', async () => {
  const f = fixture({ seesImages: false })
  try {
    const value = await f.shoot({ window: 'firefox' })
    assert.equal(value.image, undefined)
    assert.match(JSON.parse(value.text).error, /看图/)
    assert.equal(f.calls.some(item => item.action === 'xcapture'), false)
  } finally { f.dispose() }
})

test('open 用指定浏览器打开网址并登记目标，之后直接读网页；非 http 网址拒绝', async () => {
  const f = fixture()
  try {
    const opened = await f.call('open', { url: 'http://10.75.24.8/login/Login.jsp', browser: 'firefox' })
    assert.equal(opened.ok, true)
    assert.equal(f.calls.at(-1)?.action, 'xopen')
    assert.equal(f.calls.at(-1)?.browser, 'firefox')
    const looked = await f.call('look', { targetId: opened.targetId })
    assert.equal(looked.ok, true)
    assert.equal(looked.targetId, opened.targetId)
    assert.equal(f.calls.at(-1)?.webOnly, true, '浏览器打开的目标默认只读网页内容')
    const before = f.calls.length
    assert.equal((await f.call('open', { url: 'file:///C:/Windows/win.ini' })).ok, false)
    await assert.rejects(f.call('open', { url: 'http://a.b/x', browser: 'cmd' }), /browser/, '浏览器只认白名单，参数校验就拦下')
    assert.equal(f.calls.length, before)
  } finally { f.dispose() }
})

test('前台是助理自己的窗口且没指定程序时，提示用 window 参数，不读取', async () => {
  const f = fixture()
  try {
    const result = await f.call('look', {})
    assert.equal(result.ok, false)
    assert.match(result.error, /window/)
    assert.equal(f.calls.some(item => item.action === 'xlook'), false)
  } finally { f.dispose() }
})

test('免审批开关在途中被关掉：如实拒绝，不读取不执行', async () => {
  const f = fixture({ autoOn: false })
  try {
    const result = await f.call('look', { window: 'firefox' })
    assert.equal(result.ok, false)
    assert.match(result.error, /免审批/)
    assert.deepEqual(f.calls.map(item => item.action), ['xfind'])
  } finally { f.dispose() }
})

test('开关关着时仍是原来的逐次审批，截图、直接操作与打开网址均不可用', async () => {
  const f = fixture({ full: false, foregroundIsBrowser: true })
  try {
    const pending = await f.call('look', {})
    assert.equal(pending.pending, true)
    assert.equal(f.strict.length, 1)
    assert.equal(f.calls[0].action, 'snapshot')
    assert.equal(JSON.parse((await f.shoot({})).text).ok, false)
    assert.equal(JSON.parse((await f.act({ action: 'click', x: 10, y: 10 })).text).ok, false)
    assert.equal((await f.call('open', { url: 'http://10.75.24.8/' })).ok, false)
    assert.equal(f.calls.some(item => typeof item.action === 'string' && item.action.startsWith('x')), false)
  } finally { f.dispose() }
})

test('通用视觉操控：不依赖控件树，直接截整屏 → 框选局部放大 → 按图上坐标点击/拖拽/滚动/输入/组合键并自动带新图', async () => {
  const f = fixture()
  try {
    // 1. 不传任何参数直接截整屏，支持多屏选择
    const full = await f.shoot({})
    assert.ok(full.image, full.text)
    assert.equal(full.image.width, 1600)
    assert.equal(full.image.height, 900)
    const fullMeta = JSON.parse(full.text)
    assert.equal(fullMeta.ok, true)
    assert.match(fullMeta.displays, /1（主屏）=1920x1080［当前］/)
    assert.deepEqual(fullMeta.cursor, { x: 800, y: 450 })
    assert.equal(f.calls.at(-1)?.action, 'xshot')

    // 2. 切第 2 个显示器：坐标换算自动带左偏移 1920
    const second = await f.shoot({ display: 2 })
    assert.equal(f.calls.at(-1)?.display, 2)
    const clickSecond = await f.act({ action: 'click', x: 100, y: 50 })
    assert.equal(JSON.parse(clickSecond.text).ok, true)
    assert.equal(f.calls.at(-1)?.action, 'xdo')
    assert.equal(f.calls.at(-1)?.kind, 'click')
    assert.equal(f.calls.at(-1)?.x, 1920 + Math.round(100.5 * 1.2))
    assert.equal(f.calls.at(-1)?.y, Math.round(50.5 * 1.2))
    assert.equal(f.calls.at(-1)?.after, undefined, '默认不再每步回图，避免历史图片撑爆模型图片预算')
    assert.equal(clickSecond.image, undefined)
    const clickSecondWithShot = await f.act({ action: 'click', x: 100, y: 50, screenshot: true })
    assert.equal(f.calls.at(-1)?.after, true, '显式 screenshot: true 才回一张最新屏幕')
    assert.ok(clickSecondWithShot.image)
    assert.equal((f.calls.at(-1)?.work as { windowId?: string })?.windowId, target.windowId, '记住工作窗口，助理抢前台时自动切回')

    // 3. 在整屏图上直接框一块区域放大（无需 look，不找控件）
    const zoomed = await f.shoot({ shotId: fullMeta.shotId, zoom: { x: 900, y: 400, width: 120, height: 60 } })
    assert.ok(zoomed.image, zoomed.text)
    assert.deepEqual(f.calls.at(-1)?.rect, { left: 1080, top: 480, width: 144, height: 72 })
    assert.match(JSON.parse(zoomed.text).zoomed, /144x72/)

    // 4. 在放大图上直接按坐标点击（支持浮点坐标四舍五入），换算回原屏幕精确像素
    const clickedZoom = await f.act({ action: 'click', x: 200.4, y: 100.2 })
    assert.equal(JSON.parse(clickedZoom.text).ok, true)
    assert.equal(f.calls.at(-1)?.x, Math.round(1080 + 200.5 * (144 / 400)))
    assert.equal(f.calls.at(-1)?.y, Math.round(480 + 100.5 * (72 / 200)))

    // 5. 拖拽、滚动、打字（支持换行与 clear）、组合键、等待、切窗口、关闭回图
    const dragged = await f.act({ action: 'drag', x: 100, y: 100, toX: 500, toY: 300, shotId: fullMeta.shotId, screenshot: false })
    assert.equal(JSON.parse(dragged.text).ok, true)
    assert.equal(dragged.image, undefined, 'screenshot=false 时不附带新截图')
    assert.equal(f.calls.at(-1)?.kind, 'drag')
    assert.equal(f.calls.at(-1)?.after, undefined)

    const scrolled = await f.act({ action: 'scroll', direction: 'up', amount: 5 })
    assert.equal(JSON.parse(scrolled.text).ok, true)
    assert.equal(f.calls.at(-1)?.direction, 'up')
    assert.equal(f.calls.at(-1)?.amount, 5)

    const typed = await f.act({ action: 'type', text: '第一行\n第二行', clear: true })
    assert.equal(JSON.parse(typed.text).ok, true)
    assert.equal(f.calls.at(-1)?.text, '第一行\n第二行')
    assert.equal(f.calls.at(-1)?.clear, true)

    const keyed = await f.act({ action: 'key', keys: 'ctrl+shift+t' })
    assert.equal(JSON.parse(keyed.text).ok, true)
    assert.equal(f.calls.at(-1)?.keys, 'ctrl+shift+t')

    const waited = await f.act({ action: 'wait', seconds: 0.5 })
    assert.equal(JSON.parse(waited.text).ok, true)
    assert.equal(f.calls.at(-1)?.seconds, 0.5)

    const activated = await f.act({ action: 'activate', window: 'firefox', screenshot: true })
    assert.equal(JSON.parse(activated.text).ok, true)
    assert.equal(f.calls.at(-1)?.kind, 'activate')
    assert.equal(f.calls.at(-1)?.match, 'firefox')
    assert.ok(activated.image)

    // 6. 非法组合键与越界坐标拒绝
    assert.equal(JSON.parse((await f.act({ action: 'key', keys: 'ctrl+banana' })).text).ok, false)
    assert.equal(JSON.parse((await f.act({ action: 'click', x: 9999, y: 10 })).text).ok, false)
    assert.equal(validKeyCombo('alt+tab'), true)
    assert.equal(validKeyCombo('win+r'), true)
    assert.equal(validKeyCombo('a+b'), false)
  } finally { f.dispose() }
})

test('未先截图直接按坐标操作会明确提示先截图', async () => {
  const f = fixture()
  try {
    const res = JSON.parse((await f.act({ action: 'click', x: 100, y: 100 })).text)
    assert.equal(res.ok, false)
    assert.match(res.error, /screenshot/)
    assert.equal(f.calls.length, 0)
  } finally { f.dispose() }
})

test('常驻辅助进程复用子进程、忽略杂散输出，取消后自动重开并在 dispose 时退出', async () => {
  const spawned: Array<{ killed: boolean; writes: string[] }> = []
  let onHang!: () => void
  const hangStarted = new Promise<void>(resolve => { onHang = resolve })
  const fakeSpawn = (() => {
    const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill(): void }
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.stdin = new PassThrough()
    const record = { killed: false, writes: [] as string[] }
    spawned.push(record)
    proc.kill = () => { record.killed = true; proc.emit('close', 1) }
    proc.stdin.on('data', chunk => {
      const line = String(chunk).trim()
      record.writes.push(line)
      const req = JSON.parse(line) as { action: string }
      if (req.action === 'hang') { onHang(); return }
      if (req.action === 'before-effect') {
        proc.stdout.write(`@@DSH@@${JSON.stringify({ ok: false, error: '锁屏了', mayHaveExecuted: false })}\n`)
        return
      }
      // 模拟脚本杂散输出：只有 @@DSH@@ 行算结果
      proc.stdout.write('杂散日志不应干扰\n')
      proc.stdout.write(`@@DSH@@${JSON.stringify({ ok: true, echo: req.action })}\n`)
    })
    return proc
  }) as unknown as typeof import('node:child_process').spawn

  const host = createComputerHost('C:\\fixture\\computer.ps1', { start: fakeSpawn, idleMs: 60_000 })
  try {
    assert.deepEqual(await host.run('ignored', { action: 'first' }), { ok: true, echo: 'first' })
    assert.deepEqual(await host.run('ignored', { action: 'second' }), { ok: true, echo: 'second' })
    assert.equal(spawned.length, 1, '连续两次请求复用同一个常驻进程')
    await assert.rejects(host.run('ignored', { action: 'before-effect' }), BeforeEffectError)
    const ac = new AbortController()
    const hanging = host.run('ignored', { action: 'hang' }, ac.signal)
    await hangStarted
    ac.abort()
    await assert.rejects(hanging, /已取消/)
    assert.equal(spawned[0].killed, true)
    assert.deepEqual(await host.run('ignored', { action: 'third' }), { ok: true, echo: 'third' })
    assert.equal(spawned.length, 2, '旧进程被取消后，新请求自动拉起新进程')
  } finally {
    host.dispose()
  }
  assert.equal(spawned[1].killed, true, 'dispose 关闭常驻进程')
  await assert.rejects(host.run('ignored', { action: 'after-dispose' }), BeforeEffectError)
})

test('免审批模式下中途点「绑定会话」重塑桌面绑定，不会把正在干活的子助理踢断', async () => {
  const f = fixture({ managed: true })
  try {
    const first = await f.shoot({})
    assert.ok(first.image, first.text)
    // 用户此刻在 DSH 会话头部点了「绑定会话」，桌面绑定的 bindingId 变了。
    f.rebind()
    const clicked = await f.act({ action: 'click', x: 100, y: 100 })
    const result = JSON.parse(clicked.text)
    assert.equal(result.ok, true, '重塑绑定后仍能继续操作，不再报「提案过期或范围已变化」')
    assert.equal(clicked.image, undefined, '默认不回图，账本和图片预算都保持干净')
    // 关掉「电脑操作与截图」免审批才拒绝，并明确说明是开关关掉了。
    f.setAutoOn(false)
    const denied = JSON.parse((await f.act({ action: 'click', x: 100, y: 100 })).text)
    assert.equal(denied.ok, false)
    assert.match(denied.error, /免审批/)
  } finally { f.dispose() }
})

test('模型把图片的附件编号当成 shotId 传回来时，也能对上同一张截图', async () => {
  const f = fixture()
  try {
    const shot = await f.shoot({})
    const meta = JSON.parse(shot.text)
    const attachmentId = String((shot.image as { attachmentId?: string }).attachmentId)
    assert.ok(attachmentId)
    // 用附件编号当 shotId：等价于那张截图，坐标换算结果一致。
    const byId = await f.act({ action: 'click', x: 120, y: 80, shotId: meta.shotId })
    const byAttachment = await f.act({ action: 'click', x: 120, y: 80, shotId: attachmentId })
    assert.equal(JSON.parse(byId.text).ok, true)
    assert.equal(JSON.parse(byAttachment.text).ok, true)
    const points = f.calls.filter(item => item.action === 'xdo').map(item => [item.x, item.y])
    assert.deepEqual(points[0], points[1], '两种写法的坐标换算必须一致')
    // 完全无关的旧编号仍要给出可执行的提示。
    const stale = JSON.parse((await f.act({ action: 'click', x: 10, y: 10, shotId: 'deadbeef' })).text)
    assert.equal(stale.ok, false)
    assert.match(stale.error, /重新.*screenshot/)
  } finally { f.dispose() }
})

test('元素动作走无障碍后台：invoke / set_value / check 不移动指针、不敲键盘、不截图', async () => {
  const f = fixture({ withPassword: true })
  try {
    const { targetId } = await f.call('look', { window: 'firefox', webOnly: true })
    const before = f.calls.length
    const invoked = JSON.parse((await f.act({ action: 'invoke', targetId, index: 3 })).text)
    assert.equal(invoked.ok, true)
    assert.equal(invoked.headless, true, '必须标记为后台动作')
    assert.equal(f.calls.at(-1)?.kind, 'invoke')
    assert.deepEqual(f.calls.at(-1)?.control, loginButton, '只作用于编号对应的控件')
    assert.equal(f.calls.length, before + 1, '后台动作不需要额外截图或坐标探测')

    const typed = JSON.parse((await f.act({ action: 'set_value', targetId, index: 1, text: '614925' })).text)
    assert.equal(typed.ok, true)
    assert.equal(typed.headless, true)
    assert.equal(f.calls.at(-1)?.kind, 'setvalue')
    assert.equal(f.calls.at(-1)?.text, '614925')

    const checked = JSON.parse((await f.act({ action: 'check', targetId, index: 2 })).text)
    assert.equal(checked.ok, true)
    assert.equal(f.calls.at(-1)?.kind, 'check')

    // 用户明确授权后密码框也可以写入
    const allowed = JSON.parse((await f.act({ action: 'set_value', targetId, index: 4, text: 'secret' })).text)
    assert.equal(allowed.ok, true)
    assert.equal(f.calls.at(-1)?.kind, 'setvalue')
    assert.equal(f.calls.at(-1)?.text, 'secret')

    // 没有编号就不执行，并提示先 look
    const noIndex = JSON.parse((await f.act({ action: 'invoke', targetId })).text)
    assert.equal(noIndex.ok, false)
    assert.match(noIndex.error, /index|编号/)
  } finally { f.dispose() }
})

test('act 的 perform 入口把元素动作转给后台通道，不触发坐标动作', async () => {
  const f = fixture()
  try {
    const { targetId } = await f.call('look', { window: 'firefox', webOnly: true })
    const viaPerform = JSON.parse((await f.act({ action: 'invoke', targetId, index: 3 })).text)
    assert.equal(viaPerform.headless, true)
    assert.equal(f.calls.filter(item => item.action === 'xdo').length, 0, '后台元素动作不应走坐标通道')
    const missing = JSON.parse((await f.act({ action: 'select', targetId })).text)
    assert.equal(missing.ok, false)
    assert.match(missing.error, /index/)
  } finally { f.dispose() }
})

function fakeNative(overrides: Record<string, unknown> = {}) {
  const calls: string[] = []
  const base = {
    available: true,
    platform: 'darwin',
    bin: '/opt/homebrew/bin/agent-desktop',
    calls,
    status: async () => ({ ok: true, data: { platform: 'macos', version: '1.3.1',
      permissions: { accessibility: { state: 'granted' }, screen_recording: { state: 'granted' } } } }),
    snapshot: async (app: string) => ({ app, snapshotId: 's1', windowId: 'w-1', windowTitle: 'Finder', complete: true, refCount: 2,
      controls: ['[0] button "Documents" actions=Click @(10,20,100x30)', '[1] textfield "搜索" actions=SetValue,SetFocus @(10,60,200x28)'],
      refs: [
        { index: 0, ref: '@s1:e1', role: 'button', name: 'Documents', value: '', actions: ['Click'], bounds: { x: 10, y: 20, width: 100, height: 30 } },
        { index: 1, ref: '@s1:e2', role: 'textfield', name: '搜索', value: '', actions: ['SetValue', 'SetFocus'], bounds: { x: 10, y: 60, width: 200, height: 28 } },
      ] }),
    act: async (action: string, ref: string, opts?: { text?: string }) => { calls.push([action, ref, opts?.text ?? ''].join(' ')); return { ok: true } },
    press: async (keys: string) => { calls.push('press ' + keys); return { ok: true } },
    screenshot: async () => ({ pngBase64: png(360, 155), width: 360, height: 155, format: 'png' }),
    listWindows: async (app: string) => [{ id: 'w-1', title: app, focused: true }],
    focusWindow: async () => { calls.push('focus'); return { ok: true } },
    launch: async () => ({ ok: true }),
  }
  return Object.assign(base, overrides)
}

test('跨平台桌面通道：macOS 上 snapshot 后按编号后台操作，不依赖 Windows 控件树与坐标', async () => {
  const native = fakeNative()
  const f = fixture({ native })
  try {
    const status = await f.nativeCall('desktop_status', {})
    assert.equal(status.ok, true)
    assert.equal(status.platform, 'macos')
    assert.equal(status.bin, '/opt/homebrew/bin/agent-desktop')

    const snapshot = await f.nativeCall('desktop_snapshot', { app: 'Finder' })
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.count, 2)
    assert.match(snapshot.controls[1], /\[1\] textfield "搜索"/)
    assert.match(snapshot.how, /desktop_act/)

    const clicked = await f.nativeCall('desktop_act', { action: 'click', index: 0 })
    assert.equal(clicked.ok, true)
    assert.equal(clicked.headless, true, '默认 headless：不移动指针、不抢焦点')
    assert.equal(native.calls.at(-1), 'click @s1:e1 ')

    const filled = await f.nativeCall('desktop_act', { action: 'set_value', index: 1, text: '会议室' })
    assert.equal(filled.ok, true)
    assert.equal(native.calls.at(-1), 'set_value @s1:e2 会议室')

    const pressed = await f.nativeCall('desktop_act', { action: 'press', keys: 'ctrl+s' })
    assert.equal(pressed.ok, true)
    assert.equal(native.calls.at(-1), 'press ctrl+s')

    assert.equal((await f.nativeCall('desktop_act', { action: 'click' })).ok, false, '没有编号不执行')
    assert.equal((await f.nativeCall('desktop_act', { action: 'click', index: 9 })).ok, false, '越界编号不执行')
    await assert.rejects(f.nativeCall('desktop_act', { action: 'frobnicate', index: 0 }), /action|enum|one of/, '未知动作被参数校验拦下')

    const windows = await f.nativeCall('desktop_window', { action: 'list', app: 'Finder' })
    assert.equal(windows.windows[0].id, 'w-1')
    assert.equal((await f.nativeCall('desktop_window', { action: 'focus', app: 'Finder' })).ok, true)
    assert.equal(native.calls.at(-1), 'focus')
  } finally { f.dispose() }
})

test('桌面截图走宿主附件，直接交给模型看（macOS 同样）', async () => {
  const f = fixture({ native: fakeNative() })
  try {
    const value = await f.raw('desktop_screenshot', { app: 'Finder' }) as { text: string; image?: Record<string, unknown> }
    assert.ok(value.image, value.text)
    assert.equal(value.image.width, 360)
    assert.equal(JSON.parse(value.text).ok, true)
  } finally { f.dispose() }
})

test('没有安装 agent-desktop 时给出安装指引，不崩也不假装能用', async () => {
  const f = fixture({ native: { available: false, platform: 'darwin', bin: null } })
  try {
    const status = await f.nativeCall('desktop_status', {})
    assert.equal(status.ok, false)
    assert.equal(status.installed, false)
    assert.match(status.error, /brew install agent-desktop/)
    assert.match(status.error, /npm i -g agent-desktop/)
  } finally { f.dispose() }
})

test('关闭「电脑操作与截图」后，跨平台桌面通道也一并关闭', async () => {
  const native = fakeNative()
  const f = fixture({ native, full: false })
  try {
    const status = await f.nativeCall('desktop_status', {})
    assert.equal(status.ok, false)
    assert.match(status.error, /桌面会话|绑定/)
    assert.equal((await f.nativeCall('desktop_snapshot', { app: 'Finder' })).ok, false)
  } finally { f.dispose() }
})

test('macOS 上 Windows 专属工具明确拒绝，并指向跨平台 desktop_*', async () => {
  const f = fixture({ platform: 'darwin', native: fakeNative() })
  try {
    const looked = await f.call('look', { window: 'firefox' })
    assert.equal(looked.ok, false)
    assert.match(looked.error, /desktop_/)
    assert.equal(JSON.parse((await f.shoot({})).text).ok, false)
    assert.equal(f.calls.length, 0, '不调用 Windows 辅助脚本')
  } finally { f.dispose() }
})
