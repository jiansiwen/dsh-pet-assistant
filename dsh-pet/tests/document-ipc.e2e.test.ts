/**
 * 文档 IPC 集成测试：沿用 desktop.e2e.test.ts 的 Electron 模块替身装配真实主进程。
 * 文档读取、授权、指纹、提示词、讲解状态与播出回调均用生产实现。
 * 播放器替身只记录请求，继承真实 Narrator；用假音频传输手动确认完成，不复制状态机。
 * 桥接故意允许取消后迟到的回复，验证主进程不能只依赖传输取消来防止旧讲解复活。
 */
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { DOC_CONTINUE_ACKS, DOC_FOLLOWUP_ACKS, DOC_RESUME_ACKS, DOC_STOP_ACKS, DOC_THINKING_ACKS } from '../src/main/greetings.ts'
import type { BridgeCallbacks, ChatReply } from '../src/main/harness.ts'
import type { InterruptLevel, SpeechRequest } from '../src/main/speech.ts'
import { Narrator, type NarratorHooks, type TtsTransport, type TtsWorkerEvent } from '../src/main/tts.ts'
import { AudioCaptureService, type CaptureDeps, type CaptureReceipt, type ProcessorLike } from '../src/renderer/audio-capture.ts'
import { installAudioBridge, type AudioBridgeApi, type AudioGrantsPayload } from '../src/renderer/barge-in.ts'
import type { DocQaState, DocRoots, DocState } from '../src/renderer/types.js'
import type { SessionCommand, SessionEntry, SessionResult, SessionSnapshot, VoiceTurn, VoiceTurnCompletion } from '../src/session-types.ts'
import type { PresentationQa, PresentationQaAction, PresentationQaActionHandler } from '../src/shared/presentation-qa.ts'
import { DOC_QUESTION_WINDOW_MS } from '../src/voice-conversation.ts'

/** tsconfig 的 lib 停在 ES2022，这里按 tts-edge-worker.test.ts 的写法自备一个延迟量。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

const sandbox = mkdtempSync(path.join(tmpdir(), 'dsh-document-ipc-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = path.join(sandbox, 'dsh-home')
// 只替换系统密钥包装边界；会议数据库与音频授权仍使用生产实现，且所有数据都在沙盒内。
mock.module('../src/main/dpapi.ts', {
  namedExports: {
    getDataKey: () => ({ status: 'ok', key: Buffer.alloc(32, 9) }),
    keyFilePath: (dir: string) => path.join(dir, 'meetings-key.bin'),
  },
})
const authorized = path.join(sandbox, 'authorized')
mkdirSync(authorized)
const documentPath = path.join(authorized, '讲解样本.txt')
const outsidePath = path.join(sandbox, '未授权样本.txt')
const paragraphs = ['第一段原文：授权范围只包含所选目录。', '第二段原文：缓存根据内容摘要失效。', '第三段原文：播出完成才推进位置。']
const explanation = '先说明授权范围。再解释目录边界。最后补充撤销方式。'
writeFileSync(outsidePath, '这份文档没有获得授权。', 'utf8')

const chatEvents = new EventEmitter()
const uiEvents = new EventEmitter()
let fakeMeetingTranscription = false
let fakeAsrText = '测试会议转写'
type FakeAsrResult = { ok: true; text: string } | { ok: false; error: string }
const defaultFakeTranscribeWav = async (): Promise<FakeAsrResult> => fakeMeetingTranscription
  ? { ok: true, text: fakeAsrText }
  : { ok: false, error: '隔离测试不调用识别模型' }
let fakeTranscribeWav = defaultFakeTranscribeWav
let confirmMeetingPresentation: () => Promise<{ response: number }> = async () => ({ response: 1 })
let pickedOpenPath = authorized
const defaultPickOpen = async () => ({ canceled: false, filePaths: [pickedOpenPath] })
let pickOpen = defaultPickOpen
const externalUrls: string[] = []
let dshFocusFails = false
let claimDesktopCommand: () => Promise<{ status: number; body: unknown }> = async () => ({ status: 200, body: { claimed: true } })
let desktopResultStatus = 200
const meetingPresentationDialogs: Array<Record<string, unknown>> = []
const session: SessionSnapshot = {
  sessionId: '测试会话', bindingId: '测试绑定', cursor: 0, title: '入口回归', status: 'idle', entries: [], hasMore: false,
  model: null, models: [], permission: null, permissions: [],
  capabilities: { prompt: true, cancel: true, models: false, permissions: false, history: true },
}
let bridgeCallbacks: BridgeCallbacks
let initialAutoApproval: unknown
/** 主进程讲解前会查一次成员目录；测试按需返回“小会”。 */
let presentationMembers: { enabled: boolean; members: Array<{ profile: Record<string, unknown> }> } = { enabled: true, members: [] }
/** 文档静默预读是否成功：默认 false，让既有源模式用例继续走"附原文"兜底；新用例置 true 验证只发问题。 */
let docPreloadOk = false
const docPreloads: Array<{ assistantId: string; docKey: string; text: string }> = []
const docCloses: Array<{ assistantId: string; docKey: string }> = []
/** 备课接口：默认当作模型看不了图、也没写成，讲解应退回"我跳过"。 */
const noDocScript = (): unknown => ({ ok: false, code: 'IMAGE_UNSUPPORTED' })
let docScriptReply = noDocScript
const defaultDocScope = 'a'.repeat(64)
const nativeOpenRequests: Array<{ method: string; subject?: string; body: unknown }> = []
const defaultNativeOpen = async (): Promise<{ status: number; body: unknown }> =>
  ({ status: 200, body: { ok: true, sessionId: 'native-doc-session', opened: true } })
let nativeOpenReceipt = defaultNativeOpen
let docDialogReceipt = (_body: { assistantId?: string; docKey?: string; includeHistory?: boolean }): unknown => ({
  ok: true, scopeKey: defaultDocScope, sessionId: null, assistantId: _body.assistantId ?? null, prepared: false, preparedFingerprint: null,
})
const docScriptRequests: Array<{ heading: string; visuals: unknown[]; images: Array<{ mediaType: string }> }> = []
const sessionCommands: SessionCommand[] = []
const desktopReplies: Array<{ id: string; ok: boolean; result?: unknown; error?: string }> = []
const chats: Array<{
  text: string
  assistantId?: string
  signal?: AbortSignal
  onDelta?: (text: string) => void
  onProgress?: (entries: readonly SessionEntry[]) => void
  bindingId?: string
  docKey?: string
  docSessionId?: string
  docScope?: string
  docQuestion?: string | null
  resolve: (reply: ChatReply) => void
}> = []
class FakeBridge {
  async connect(callbacks: BridgeCallbacks): Promise<void> {
    bridgeCallbacks = callbacks
    callbacks.onStatus('connected')
    callbacks.onEvent?.({ type: 'session/update', payload: { ...session } })
  }
  async getSession(): Promise<SessionResult> { return { ok: true, state: { ...session } } }
  async sessionCommand(command: SessionCommand): Promise<SessionResult> {
    sessionCommands.push(command)
    return { ok: true }
  }
  chat(text: string, assistantId?: string, signal?: AbortSignal, onDelta?: (text: string) => void, bindingId?: string,
    options?: { cancelOnAbort?: boolean; docKey?: string; docSessionId?: string; docScope?: string; docQuestion?: string | null; onProgress?: (entries: readonly SessionEntry[]) => void }): Promise<ChatReply> {
    const deferredReply = deferred<ChatReply>()
    chats.push({ text, assistantId, signal, onDelta, onProgress: options?.onProgress, bindingId, docKey: options?.docKey,
      docSessionId: options?.docSessionId, docScope: options?.docScope, docQuestion: options?.docQuestion, resolve: deferredReply.resolve })
    chatEvents.emit('chat')
    return deferredReply.promise
  }
  async reportPetState(): Promise<void> {}
  async companionRequest(method: string, route: string, body: { id: string; ok?: boolean; result?: unknown; error?: string }, subject?: string): Promise<{ status: number; body: unknown }> {
    if (route === '/companion/v1/desktop/claim') return claimDesktopCommand()
    // 讲解/纪要会先查有没有会议+文档成员；默认没有，按用例返回。
    if (route === '/companion/v1/members') return { status: 200, body: presentationMembers }
    if (route === '/companion/v1/members/doc-dialog') return { status: 200, body: docDialogReceipt(body as unknown as Parameters<typeof docDialogReceipt>[0]) }
    if (route === '/companion/v1/members/doc-open-native') {
      nativeOpenRequests.push({ method, subject, body })
      return nativeOpenReceipt()
    }
    // 文档预读/关闭是独立文档会话通道，不算桌面命令回执，不进 desktopReplies。
    if (route === '/companion/v1/members/doc-preload') {
      docPreloads.push(body as unknown as { assistantId: string; docKey: string; text: string })
      return { status: 200, body: { ok: docPreloadOk } }
    }
    if (route === '/companion/v1/members/doc-script') {
      docScriptRequests.push(body as unknown as (typeof docScriptRequests)[number])
      return { status: 200, body: docScriptReply() }
    }
    if (route === '/companion/v1/members/doc-close') {
      docCloses.push(body as unknown as { assistantId: string; docKey: string })
      return { status: 200, body: { ok: true } }
    }
    desktopReplies.push(body as { id: string; ok: boolean; result?: unknown; error?: string })
    return { status: desktopResultStatus, body: {} }
  }
  // 提醒投递定时器每 3 秒轮询一次；文档测试没有普通任务库，永远领不到东西。
  async nextDesktopReminder(): Promise<null> { return null }
  async claimDesktopReminder(): Promise<boolean> { return false }
  async receiptDesktopReminder(): Promise<void> {}
  async desktopMailNotices(): Promise<null> { return null }
  async claimDesktopMailNotice(): Promise<null> { return null }
  async receiptDesktopMailNotice(): Promise<boolean> { return false }
  get connected(): boolean { return true }
  async startSession(): Promise<{ ok: true; outcome: string; owned: boolean }> {
    sessionStarts += 1
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '桌面开启绑定', reset: true } })
    return { ok: true, outcome: 'created', owned: true }
  }
  dispose(): void {
    for (const chat of chats) chat.resolve({ ok: false, error: '测试已结束' })
  }
}
let sessionStarts = 0
mock.module('../src/main/harness.ts', {
  namedExports: {
    BridgeClient: FakeBridge,
    readBridgeInfo: () => null,
    probeHealth: () => { throw new Error('文档测试不得连接真实运行时') },
  },
})
const wpsOpens: string[] = []
let wpsInstalled = false
const readingViews: Array<{ path: string; format: string; content: string; sections: number[] }> = []
const officeBounds = { x: 1180, y: 120, width: 1200, height: 800 }
let officeView: FakeOfficeViewWindow
let awaitOfficeOpen = async (): Promise<void> => {}
type FakeOfficeOptions = { open(target: string): Promise<any>; read(doc: any): Promise<Uint8Array>; onShown?(): void;
  onClosed?(doc: { path: string; fingerprint: string }): void; onQaAction?: PresentationQaActionHandler }
class FakeOfficeViewWindow {
  private doc: { path: string; fingerprint: string; format: string } | null = null
  private readonly options: FakeOfficeOptions
  qa: PresentationQa | null = null
  constructor(options: FakeOfficeOptions) {
    this.options = options
    officeView = this
  }
  async show(target: string, start?: { index: number }, expected?: { fingerprint: string; allowed(): boolean }) {
    const result = await this.options.open(target)
    if (!result.ok) return result
    await awaitOfficeOpen()
    if (expected && (!expected.allowed() || result.doc.fingerprint !== expected.fingerprint)) {
      return { ok: false, error: '阅读请求已失效' }
    }
    const content = Buffer.from(await this.options.read(result.doc)).toString('utf8')
    this.doc = result.doc
    this.qa = null
    readingViews.push({ path: target, format: result.doc.format, content, sections: start ? [start.index] : [] })
    this.options.onShown?.()
    return { ok: true }
  }
  gotoSection(index: number, _pageNumber?: number | null) { readingViews.at(-1)?.sections.push(index) }
  readonly focused: Array<{ page: number; box: readonly number[] } | null> = []
  focus(target: { page: number; box: readonly number[] } | null) { this.focused.push(target) }
  setQa(qa: PresentationQa | null) { if (!this.doc) return false; this.qa = qa; return true }
  qaAction(action: PresentationQaAction, sessionId: string, text?: string) { return this.options.onQaAction!(action, sessionId, text) }
  isOpen() { return this.doc !== null }
  isShowing(target: string, fingerprint: string) { return this.doc?.path === target && this.doc.fingerprint === fingerprint }
  bounds() { return this.doc === null ? null : { ...officeBounds } }
  /** 模拟内置阅读窗口移动或缩放后的 onShown，只应抬桌宠层级。 */
  move(next: Partial<typeof officeBounds>) { Object.assign(officeBounds, next); this.simulateShown() }
  resize(next: Partial<typeof officeBounds>) { Object.assign(officeBounds, next); this.simulateShown() }
  simulateShown() { this.options.onShown?.() }
  close(notify = true) { const old = this.doc; this.doc = null; this.qa = null; if (old && notify) this.options.onClosed?.(old) }
  registerIpc() { return () => {} }
}
// 真的会去拉起 PowerPoint，测试里不许。
mock.module('../src/main/office-export.ts', { namedExports: { exportPptxSlides: async () => ({ images: [Buffer.from('png'), Buffer.from('png')] }) } })
mock.module('../src/main/office-view-window.ts', {
  namedExports: { OfficeViewWindow: FakeOfficeViewWindow },
})
// 探测缓存的判定必须用**真实现**：接手替身时如果在这里重抄一份规则，产品一改就悄悄漂移。
// 只把"拉起真实辅助脚本"的那部分换成替身。
const realWpsControl = await import('../src/main/wps-control.ts')
mock.module('../src/main/wps-control.ts', {
  namedExports: {
    cachedWpsProbe: realWpsControl.cachedWpsProbe,
    nextWpsProbe: realWpsControl.nextWpsProbe,
    WPS_PROBE_TTL_MS: realWpsControl.WPS_PROBE_TTL_MS,
    WPS_PROBE_FAIL_TTL_MS: realWpsControl.WPS_PROBE_FAIL_TTL_MS,
    // 端到端不得拉起真实 WPS 辅助脚本：替身一律报"未安装"，只记录被要求打开的真实路径。
    createWpsController: () => ({
      platform: 'win32', unverifiedOnDevice: false,
      locate: async () => wpsInstalled
        ? { ok: true, value: { platform: 'win32', executable: 'C:\\WPS\\wps.exe', installDir: 'C:\\WPS', source: 'test' }, evidence: {} }
        : { ok: false, error: { code: 'not-installed', message: '未安装 WPS', guidance: '请先安装 WPS' }, evidence: {} },
      open: async (file: string) => {
        wpsOpens.push(file)
        return { ok: false, error: { code: 'not-installed', message: '未安装 WPS', guidance: '请先安装 WPS' }, evidence: {} }
      },
      syncTo: async () => { throw new Error('未打开时不得同步') },
      status: async () => { throw new Error('未打开时不得查询') },
      dispose() {},
    }),
  },
})
mock.module('../src/main/wake.ts', {
  namedExports: { startWakeListener: () => {}, stopWakeListener: () => {} },
})
// 会议命令会打开设置页；隔离测试不能借此启动真实全局鼠标监听。
mock.module('../src/main/pointer-watch.ts', {
  namedExports: { PointerWatcher: class { setEnabled(): void {} dispose(): void {} } },
})
mock.module('../src/main/asr.ts', {
  namedExports: {
    createStreamingSession: () => { throw new Error('隔离测试不得加载真实识别模型') },
    pcm16Base64ToFloat32: () => new Float32Array(0),
    streamingAvailable: () => false,
    transcribeWav: () => fakeTranscribeWav(),
    warmSenseVoiceAsr: () => false,
    warmStreamingAsr: () => false,
  },
})
// 桌面装配会预热固定话术；这两处必须隔离，不能在测试时联网或启动真实播放器。
mock.module('../src/main/edge-tts.ts', {
  namedExports: {
    DEFAULT_TTS_VOICE: 'zh-CN-XiaoxiaoNeural',
    synthesizeSpeech: async () => Buffer.from('隔离语音'),
  },
})
mock.module('../src/main/play-host.ts', {
  namedExports: {
    PlayHost: class {
      async start(): Promise<boolean> { return true }
      async waitReady(): Promise<boolean> { return true }
      isReady(): boolean { return true }
      play(): null { return null }
      stop(): void {}
    },
  },
})

let deliver: (event: TtsWorkerEvent) => void
let playing: { id: string; b64: string } | null = null
const audioCommands: Array<{ speak?: { id: string; b64: string }; stop?: object }> = []
function fakeAudio(opened: (event: TtsWorkerEvent) => void): TtsTransport {
  deliver = opened
  queueMicrotask(() => opened({ ready: true }))
  return {
    write(line) {
      const command = JSON.parse(line) as (typeof audioCommands)[number]
      audioCommands.push(command)
      if (command.speak) {
        assert.equal(playing, null, '不能同时派发两句音频')
        playing = command.speak
      } else if (command.stop) {
        const id = playing?.id ?? ''
        playing = null
        // 与进程管道一样异步确认，不能在 Narrator.apply 尚未收尾时重入。
        queueMicrotask(() => opened({ cancelled: { id } }))
      }
    },
    close() { playing = null },
  }
}
let playbackMode: (() => string) | null = null
mock.module('../src/main/tts-renderer-transport.ts', {
  namedExports: {
    RendererPlayback: class { open = fakeAudio; receipt() {} },
    createSwitchingTransport: (select: () => string) => { playbackMode = select; return fakeAudio },
  },
})
let narrator: FakeNarrator
class FakeNarrator extends Narrator {
  requests: SpeechRequest[] = []
  interrupts: InterruptLevel[] = []
  callbacks: NarratorHooks
  constructor(open: typeof fakeAudio, hooks: NarratorHooks, options?: ConstructorParameters<typeof Narrator>[2]) {
    super(open, hooks, { upcoming: options?.upcoming })
    this.callbacks = hooks
    narrator = this
  }
  override speak(request: SpeechRequest): void {
    this.requests.push(request)
    super.speak(request)
  }
  override interrupt(level: InterruptLevel): void {
    this.interrupts.push(level)
    super.interrupt(level)
  }
}
mock.module('../src/main/tts.ts', {
  namedExports: { Narrator: FakeNarrator, spawnTtsEdgeWorker: fakeAudio },
})

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
const ipcListeners = new Map<string, (...args: unknown[]) => void>()
const appHandlers = new Map<string, (event: { preventDefault(): void }) => void>()
const messages: Array<{ channel: string; payload: unknown }> = []
let audioGrantsListener: ((grants: AudioGrantsPayload) => void) | null = null
const quit = deferred<void>()
let windows = 0
let stage: FakeBrowserWindow
const stageBounds = { x: 320, y: 180, width: 960, height: 720 }
const presentationWorkArea = { x: 0, y: 0, width: 1920, height: 1080 }
const cursorScreenPoint = { x: 1400, y: 300 }
class FakeBrowserWindow {
  webContents = {
    mainFrame: {},
    send(channel: string, payload: unknown) {
      messages.push({ channel, payload })
      uiEvents.emit('message')
      if (channel === 'audio-grants') audioGrantsListener?.(payload as AudioGrantsPayload)
    },
    on() {},
    setWindowOpenHandler() {},
  }
  bounds = { ...stageBounds }
  visible = true
  moveTopCalls = 0
  showInactiveCalls = 0
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  constructor(options?: { show?: boolean; width?: number; height?: number }) {
    windows++
    if (windows === 1) stage = this
    this.visible = options?.show !== false
    if (options?.width !== undefined) this.bounds.width = options.width
    if (options?.height !== undefined) this.bounds.height = options.height
  }
  getBounds() { return { ...this.bounds } }
  setBounds(next: Partial<typeof this.bounds>) { this.bounds = { ...this.bounds, ...next } }
  isVisible(): boolean { return this.visible }
  show(): void { this.visible = true }
  showInactive(): void { this.visible = true; this.showInactiveCalls++ }
  hide(): void { this.visible = false }
  moveTop(): void { this.moveTopCalls++ }
  focus(): void {}
  async loadFile(): Promise<void> {}
  setAlwaysOnTop(): void {}
  setVisibleOnAllWorkspaces(): void {}
  setIgnoreMouseEvents(): void {}
  isDestroyed(): boolean { return false }
  on(event: string, listener: (...args: unknown[]) => void): this {
    const listeners = this.listeners.get(event) ?? new Set()
    listeners.add(listener)
    this.listeners.set(event, listeners)
    return this
  }
}
class FakeTray {
  on(): void {}
  isDestroyed(): boolean { return false }
  setContextMenu(): void {}
  setToolTip(): void {}
  destroy(): void {}
}
mock.module('electron', {
  namedExports: {
    app: {
      requestSingleInstanceLock: () => true,
      whenReady: () => Promise.resolve(),
      on: (event: string, handler: (event: { preventDefault(): void }) => void) => appHandlers.set(event, handler),
      quit: () => quit.resolve(),
      getPath: (name: string) => path.join(sandbox, `electron-${name}`),
      // macOS 上装配会调 app.dock.hide()。测试在任意平台跑，缺了就是 undefined 崩。
      dock: { hide: () => {} },
      // Windows 通知需要在装配时设置 AppUserModelId（32dc4d0 引入）。
      setAppUserModelId: () => {},
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: {
      handle(channel: string, handler: (...args: unknown[]) => unknown) {
        assert.ok(!ipcHandlers.has(channel), `重复注册 ${channel}`)
        ipcHandlers.set(channel, handler)
      },
      on: (channel: string, handler: (...args: unknown[]) => void) => ipcListeners.set(channel, handler),
      removeHandler: (channel: string) => ipcHandlers.delete(channel),
      removeAllListeners: (channel: string) => ipcListeners.delete(channel),
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { ...presentationWorkArea } }),
      getCursorScreenPoint: () => ({ ...cursorScreenPoint }),
      getDisplayMatching: () => ({ workArea: { ...presentationWorkArea } }),
      on() {},
    },
    // 提醒投递装配会构造系统通知；文档测试没有待投递提醒，但它不能因缺替身而整包导入失败。
    Notification: class {
      static isSupported(): boolean { return true }
      on(): void {}
      show(): void {}
    },
    dialog: { showOpenDialog: () => pickOpen(),
      showMessageBox: async (options: Record<string, unknown>) => { meetingPresentationDialogs.push(options); return confirmMeetingPresentation() } },
    globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    shell: {
      openPath: () => { throw new Error('文档测试不得打开外部应用') },
      async openExternal(url: string) {
        externalUrls.push(url)
        assert.equal(url, 'dsh://open', '只允许固定的 DSH 唤起 URI')
        if (dshFocusFails) throw new Error('测试：无法唤起 DSH')
      },
    },
    // 会议回环声的桌面采集授权（M4-03）：装配时注册一次。文档测试里没有会议在录，
    // 这个 handler 永远不该被调用，给了就报错。
    session: {
      defaultSession: {
        setDisplayMediaRequestHandler: () => {},
      },
    },
    desktopCapturer: {
      getSources: () => { throw new Error('文档测试不得抓屏') },
    },
    // 模型下载走 Electron 的 net.fetch；文档测试不联网，给了就报错。
    net: {
      fetch: () => { throw new Error('文档测试不得发起网络请求') },
    },
    nativeImage: {
      // resize 的结果要能接 setTemplateImage —— macOS 分支会把托盘图标标成单色蒙版。
      createFromPath: () => ({ resize: () => ({ setTemplateImage: () => {} }) }),
      createEmpty: () => ({ setTemplateImage: () => {} }),
      createFromBuffer: (bytes: Buffer) => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: () => bytes }),
    },
    Tray: FakeTray,
    // 装配时会问一次麦克风权限（macOS 上没声明用途说明会被系统直接终止进程）。
    // 文档测试不关心语音，给一个"已授权"的替身，避免弹系统对话框。
    systemPreferences: {
      getMediaAccessStatus: () => 'granted',
      askForMediaAccess: async () => true,
    },
    // 系统密钥库替身：只加前缀就够验"落盘是密文、读回一致"，真加密归真机验。
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(`enc:${value}`),
      decryptString: (value: Buffer) => {
        const text = value.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('解不开')
        return text.slice(4)
      },
    },
  },
})

async function invoke<T = ChatReply>(channel: string, ...args: unknown[]): Promise<T> {
  const handler = ipcHandlers.get(channel)
  assert.ok(handler, `真实主进程未注册 ${channel}`)
  return await handler({ sender: stage.webContents, senderFrame: stage.webContents.mainFrame }, ...args) as T
}
function prompt(text: string, spoken = false): Promise<SessionResult & { reply?: string }> {
  return invoke('session-command', { kind: 'prompt', bindingId: session.bindingId, text, spoken })
}
function send(channel: string, ...args: unknown[]): void {
  const listener = ipcListeners.get(channel)
  assert.ok(listener, `真实主进程未注册 ${channel}`)
  listener({ sender: stage.webContents, senderFrame: stage.webContents.mainFrame }, ...args)
}
function sent<T>(channel: string): T[] {
  return messages.filter(message => message.channel === channel).map(message => message.payload as T)
}
type AsrBeginResult = { ok: boolean; requestId?: string; streaming?: boolean; direct?: boolean; error?: string }
type AsrTranscribeResult = { ok: boolean; text?: string; error?: string; stale?: boolean }
let currentAsrRequestId: string | null = null
/** 真实 IPC 已按请求签发听写授权；后续转写和流式收尾必须携带同一 requestId。 */
async function beginAsr(options: { bargeIn?: boolean; voiceprint?: boolean; documentSessionId?: string } = {}): Promise<AsrBeginResult> {
  const result = await invoke<AsrBeginResult>('asr-begin', options)
  if (result.ok) {
    assert.equal(typeof result.requestId, 'string')
    assert.ok(result.requestId)
    currentAsrRequestId = result.requestId
  }
  return result
}
async function transcribeAsr(requestId: string, wav = ''): Promise<AsrTranscribeResult> {
  try {
    return await invoke<AsrTranscribeResult>('asr-transcribe', requestId, wav)
  } finally {
    // 旧请求迟到收尾不能清掉新请求的授权。
    if (currentAsrRequestId === requestId) currentAsrRequestId = null
  }
}
async function releaseAsr(): Promise<void> {
  if (currentAsrRequestId !== null) await transcribeAsr(currentAsrRequestId)
}
function qaState(): DocQaState {
  const state = sent<DocQaState>('doc-qa').at(-1)
  assert.ok(state, '真实主进程应推送问答框状态')
  return state
}
/** 答完先问一句，之后才开始短暂追问窗口，不提前挤走答案。 */
function assertQaWaiting(expectedAnswer?: string): DocQaState {
  const state = qaState()
  assert.equal(state.visible, true)
  assert.equal(state.status, 'idle')
  assert.equal(state.answerWindowOpen, true)
  assert.ok(state.turns.length > 0)
  if (expectedAnswer !== undefined) assert.equal(state.turns.at(-1)?.answer, expectedAnswer)
  assert.equal(playingText(), DOC_FOLLOWUP_ACKS[0], '答完先反问，再开麦')
  assert.equal(finishSentence(true), DOC_FOLLOWUP_ACKS[0])
  assert.equal(sent<{ maxWaitMs: number }>('doc-followup-listen').at(-1)?.maxWaitMs, 30_000)
  assert.equal(narrator.isSpeaking(), false)
  assert.equal(playing, null)
  assert.equal(outline().active, true, '回答结束后讲解成员仍在场')
  return state
}
function outline(): Extract<DocState, { kind: 'outline' }> {
  const state = sent<DocState>('doc-state').at(-1)
  assert.equal(state?.kind, 'outline')
  return state as Extract<DocState, { kind: 'outline' }>
}
function assertProgress(next: number, completed: number[] = []): void {
  const state = outline()
  assert.equal(state.next, next)
  assert.deepEqual(state.sections.filter(section => section.spoken).map(section => section.index), completed)
}
async function chatAt(index: number): Promise<(typeof chats)[number]> {
  while (chats.length <= index) await once(chatEvents, 'chat', { signal: AbortSignal.timeout(2000) })
  return chats[index]
}
const DOC_ACK_TEXTS = new Set<string>([...DOC_STOP_ACKS, ...DOC_THINKING_ACKS, ...DOC_FOLLOWUP_ACKS, ...DOC_RESUME_ACKS, ...DOC_CONTINUE_ACKS])
function playingText(): string {
  return playing ? Buffer.from(playing.b64, 'base64').toString('utf8') : ''
}
/** 讲解即时反馈短句（好的你说/稍等我想一下/继续）是产品行为，测试关心的是正文：先放掉它们。 */
function drainDocAcks(): void {
  while (playing && DOC_ACK_TEXTS.has(playingText())) finishSentence(true)
}
function finishSentence(onlyCurrent = false): string {
  for (;;) {
    const current = playing
    assert.ok(current, '没有等待完成的音频句子')
    const text = Buffer.from(current.b64, 'base64').toString('utf8')
    playing = null
    deliver({ finished: { id: current.id } })
    if (onlyCurrent || !DOC_ACK_TEXTS.has(text)) return text
  }
}
async function startExplanation(from = 0): Promise<(typeof chats)[number]> {
  const chatIndex = chats.length
  const result = await invoke('doc-explain', documentPath, from, true, '讲解助理')
  assert.equal(result.ok, true, result.error)
  assert.match(narrator.requests.at(-1)!.utteranceId, /^doc-outline:/)
  assert.equal(chats.length, chatIndex, '开场范围说明未播完，不能提前向模型请求正文')
  finishSentence()
  return chatAt(chatIndex)
}
async function answer(chat: (typeof chats)[number], text = explanation): Promise<void> {
  const before = messages.length
  chat.resolve({ ok: true, reply: text })
  await nextTurn()
  if (chat.text.includes('整份文档的段落提纲：') && !chat.signal?.aborted) {
    while (!chat.signal?.aborted && !messages.slice(before).some(item => item.channel === 'doc-reply' || item.channel === 'doc-notice')) {
      await once(uiEvents, 'message', { signal: AbortSignal.timeout(2000) })
    }
  }
}

before(async () => {
  await import('../src/main/index.ts')
  await nextTurn()
  assert.equal(windows, 1, '真实装配创建一个替身舞台，不加载真实宠物界面')
  assert.ok(narrator.callbacks.onSpoken, '使用真实主进程注册的播出记录回调')
  initialAutoApproval = (await invoke<{ meetingDocumentAutoApprove?: boolean }>('get-state')).meetingDocumentAutoApprove
})
beforeEach(async () => {
  writeFileSync(documentPath, paragraphs.join('\n\n'), 'utf8')
  pickedOpenPath = authorized
  pickOpen = defaultPickOpen
  const roots = await invoke<DocRoots>('doc-add-root')
  assert.ok(roots.roots.includes(authorized), '必须经过原生目录选择 IPC 授权临时文档')
  chats.length = 0
  sessionCommands.length = 0
  desktopReplies.length = 0
  // 每个用例切换一次会话绑定，清掉上个用例真实保留的插话上下文；同一用例内仍验证原有续讲语义。
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '测试隔离绑定' } })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session } })
  messages.length = 0
  narrator.requests.length = 0
  narrator.interrupts.length = 0
  audioCommands.length = 0
  confirmMeetingPresentation = async () => ({ response: 0 })
  claimDesktopCommand = async () => ({ status: 200, body: { claimed: true } })
  desktopResultStatus = 200
  presentationMembers = { enabled: true, members: [] }
  docPreloadOk = false
  docPreloads.length = 0
  docCloses.length = 0
  docScriptReply = noDocScript
  docDialogReceipt = body => ({ ok: true, scopeKey: defaultDocScope, sessionId: null, assistantId: body.assistantId ?? null, prepared: false, preparedFingerprint: null })
  nativeOpenRequests.length = 0
  nativeOpenReceipt = defaultNativeOpen
  externalUrls.length = 0
  dshFocusFails = false
  docScriptRequests.length = 0
  wpsInstalled = false
  wpsOpens.length = 0
  meetingPresentationDialogs.length = 0
  readingViews.length = 0
  awaitOfficeOpen = async () => {}
  fakeMeetingTranscription = false
  fakeAsrText = '测试会议转写'
  fakeTranscribeWav = defaultFakeTranscribeWav
  stage.bounds = { ...stageBounds }
  stage.visible = true
  stage.moveTopCalls = 0
  stage.showInactiveCalls = 0
  Object.assign(presentationWorkArea, { x: 0, y: 0, width: 1920, height: 1080 })
  Object.assign(cursorScreenPoint, { x: 1400, y: 300 })
  Object.assign(officeBounds, { x: 1180, y: 120, width: 1200, height: 800 })
  // 讲解形态钉在 ai：这套 e2e 考察的是"逐段先向模型要一段讲解"的既有链路（换段、插话、
  // 续讲、进度落盘、部分完成都建立在这条链上）。产品默认已经改成 source（照原文念稿），
  // 而那不是这批用例的对象 —— 显式声明模式，免得将来默认值一动就整片红。
  // 原文朗读模式由文件末尾「原文朗读」那两条用例单独覆盖。
  await invoke('save-settings', { meetingDocumentAutoApprove: false, docSpeechMode: 'ai', memberHandover: false })
})
afterEach(async () => {
  await releaseAsr()
  await prompt('结束讲解')
  for (const chat of chats) chat.resolve({ ok: false, error: '测试收尾' })
  await nextTurn()
  assert.equal(narrator.isSpeaking(), false)
  assert.equal(playing, null)
})
after(async () => {
  try {
    const close = appHandlers.get('before-quit')
    if (close) {
      close({ preventDefault() {} })
      await quit.promise
    }
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(sandbox, { recursive: true, force: true })
    mock.restoreAll()
  }
})

/** 使用真实音频桥和共享采集，只把设备与浏览器计时器换成隔离替身。 */
function meetingAudioWiring() {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
  const timers: Array<{ fn: () => void; ms: number }> = []
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length } },
  })
  Object.defineProperty(globalThis, 'AudioContext', {
    configurable: true,
    value: class {
      readonly currentTime = 0
      readonly destination = {}
      async decodeAudioData() { return { duration: 10 } }
      createBufferSource() { return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} } }
      createGain() { return { gain: { value: 1, setValueAtTime() {} }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { onaudioprocess: null, connect() {}, disconnect() {} } }
    },
  })
  let processor: ProcessorLike | null = null
  let opens = 0
  let stopped = 0
  let now = performance.now()
  const handovers: Array<() => import('../src/renderer/dictation.ts').DictationHandover | null> = []
  const deps: CaptureDeps = {
    getUserMedia: async () => {
      opens++
      return { getTracks: () => [{ stop: () => { stopped++ }, addEventListener() {}, removeEventListener() {} }] }
    },
    createContext: () => ({
      sampleRate: 16000, destination: {},
      createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      createScriptProcessor: () => {
        const node: ProcessorLike = { onaudioprocess: null, connect() {}, disconnect() {} }
        if (processor === null) processor = node
        return node
      },
      close: async () => {},
    }),
    now: () => now,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
    clearTimeout: () => {},
  }
  const capture = new AudioCaptureService(deps, { frameSize: 320 })
  const api: AudioBridgeApi = {
    onAudioGrants: callback => { audioGrantsListener = callback; return () => { audioGrantsListener = null } },
    audioSync: () => invoke<AudioGrantsPayload>('audio-sync'),
    kwsFeed() {}, audioConsumerLost() {},
    onCaptureResume: () => () => {},
    onTtsPlay: () => () => {}, onTtsStop: () => () => {},
    ttsPlaybackReceipt() {}, bargeInDetected: () => send('barge-in-detected'), bargeInMetrics() {},
  }
  const bridge = installAudioBridge(api, { onBargeIn: take => handovers.push(take) }, capture)
  return {
    capture,
    handovers,
    play: () => bridge.player.play('隔离播放', 'AAAA'),
    pump(level = 0.1) {
      now += 20
      processor?.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(320).fill(level) } })
    },
    opens: () => opens,
    stopped: () => stopped,
    dispose() {
      bridge.dispose()
      capture.stopAll()
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (previousAudioContext) Object.defineProperty(globalThis, 'AudioContext', previousAudioContext)
      else Reflect.deleteProperty(globalThis, 'AudioContext')
    },
  }
}

const meetingConsent = {
  name: '隔离会议', sources: 'mic', consented: true,
  consentText: '测试人员知晓隔离会议录音', retentionDays: 30,
}

async function finishAudioMeeting(meetingId: string): Promise<void> {
  // 空听写不会调用识别器；确保失败断言也不会把主进程的听写状态留给下一个测试。
  await releaseAsr()
  const state = await invoke<{ meetingId: string | null }>('meeting-state')
  if (state.meetingId === meetingId) {
    await invoke('meeting-stop', meetingId)
    await invoke('meeting-flush-done', meetingId)
  }
}

test('会议播报时，真实授权经音频桥使会议与插话共享同一个采集设备', async () => {
  const wiring = meetingAudioWiring()
  let meetingId = ''
  try {
    await nextTurn()
    const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
    assert.equal(started.ok, true, started.error)
    meetingId = started.meetingId
    await wiring.capture.subscribe({ kind: 'meeting', token: meetingId, onFrame() {} })
    narrator.callbacks.onSpeaking!(true)
    await nextTurn()
    assert.equal(wiring.capture.isGranted('barge-in'), true, '会议插话状态必须真实下发给共享采集')
    assert.deepEqual(wiring.capture.snapshot().consumers.sort(), ['barge-in', 'meeting'])
    assert.equal(wiring.opens(), 1, '两种消费者不能各开一个麦克风')
    const lost = ipcListeners.get('audio-consumer-lost')!
    lost({ sender: stage.webContents, senderFrame: stage.webContents.mainFrame }, 'barge-in', '隔离设备中断')
    assert.deepEqual(wiring.capture.snapshot().consumers, ['meeting'], '插话故障只释放插话订阅')
    assert.equal(wiring.capture.isGranted('meeting', meetingId), true)
  } finally {
    if (meetingId) await finishAudioMeeting(meetingId)
    wiring.dispose()
  }
  assert.equal(wiring.stopped(), 1, '最后一个消费者退出后释放设备')
})

test('插话切换听写的真实 IPC 不撤销会议订阅，听写结束后会议继续收到帧', async () => {
  const wiring = meetingAudioWiring()
  const receipts: CaptureReceipt[] = []
  let meetingFrames = 0
  let meetingId = ''
  try {
    await nextTurn()
    const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
    assert.equal(started.ok, true, started.error)
    meetingId = started.meetingId
    await wiring.capture.subscribe({
      kind: 'meeting', token: meetingId, onFrame: () => { meetingFrames++ }, onEnd: receipt => receipts.push(receipt),
    })
    wiring.pump()
    narrator.callbacks.onSpeaking!(true)
    await nextTurn()
    await wiring.play()
    for (let i = 0; i < 40; i++) wiring.pump(0.01)
    const framesBeforeHandover = meetingFrames
    for (let i = 0; i < 12 && wiring.handovers.length === 0; i++) wiring.pump(0.1)
    assert.equal(wiring.handovers.length, 1, '实际插话检测必须将交接通知主进程')
    assert.ok(meetingFrames > framesBeforeHandover, '交接检出前会议持续收到帧')
    const granted = await beginAsr({ bargeIn: true })
    assert.equal(granted.ok, true, granted.error)
    assert.ok(granted.requestId, 'asr-begin 必须返回本次听写 requestId')
    assert.equal(wiring.capture.isGranted('meeting', meetingId), true, '听写不能撤销会议令牌')
    assert.deepEqual(receipts, [], '会议订阅不能因为交接收到 revoked 回执')
    assert.equal(wiring.capture.isGranted('dictation'), true)
    const dictation = await wiring.capture.subscribe({ kind: 'dictation', onFrame() {} })
    assert.ok((wiring.handovers[0]()?.frames.length ?? 0) > 0, '听写应取得插话预滚动帧')
    wiring.pump()
    const framesDuringDictation = meetingFrames
    assert.ok(framesDuringDictation > framesBeforeHandover, '听写交接期间会议仍收到帧')
    dictation.close()
    await transcribeAsr(granted.requestId!)
    wiring.pump()
    assert.ok(meetingFrames > framesDuringDictation, '听写结束后会议继续收到帧')
    assert.deepEqual(receipts, [])
  } finally {
    if (meetingId) await finishAudioMeeting(meetingId)
    wiring.dispose()
  }
})

test('会议停止时取消未交接插话，不能残留授权、订阅或预滚动', async () => {
  const wiring = meetingAudioWiring()
  let meetingId = ''
  try {
    await nextTurn()
    const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
    assert.equal(started.ok, true, started.error)
    meetingId = started.meetingId
    await wiring.capture.subscribe({ kind: 'meeting', token: meetingId, onFrame() {} })
    narrator.callbacks.onSpeaking!(true)
    await nextTurn()
    await wiring.play()
    for (let i = 0; i < 40; i++) wiring.pump(0.01)
    for (let i = 0; i < 12 && wiring.handovers.length === 0; i++) wiring.pump(0.1)
    assert.equal(wiring.handovers.length, 1, '应先真实检出一次插话')
    await invoke('meeting-stop', meetingId)
    await invoke('meeting-flush-done', meetingId)
    assert.equal(wiring.capture.isGranted('barge-in'), false)
    assert.deepEqual(wiring.capture.snapshot().consumers, [])
    assert.equal(wiring.handovers[0](), null, '撤权后不得交出已取消的预滚动')
  } finally {
    if (meetingId) await finishAudioMeeting(meetingId)
    wiring.dispose()
  }
})

test('听写取消发生在取走预滚动之前时，旧交接必须立即失效且会议继续', async () => {
  const wiring = meetingAudioWiring()
  let meetingId = ''
  try {
    await nextTurn()
    const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
    assert.equal(started.ok, true, started.error)
    meetingId = started.meetingId
    await wiring.capture.subscribe({ kind: 'meeting', token: meetingId, onFrame() {} })
    narrator.callbacks.onSpeaking!(true)
    await nextTurn()
    await wiring.play()
    for (let i = 0; i < 40; i++) wiring.pump(0.01)
    for (let i = 0; i < 12 && wiring.handovers.length === 0; i++) wiring.pump(0.1)
    assert.equal(wiring.handovers.length, 1)
    const granted = await beginAsr({ bargeIn: true })
    assert.equal(granted.ok, true)
    assert.ok(granted.requestId)
    await transcribeAsr(granted.requestId)
    assert.equal(wiring.handovers[0]() === null, true, '已取消的听写不能再取出旧预滚动')
    assert.deepEqual(wiring.capture.snapshot().consumers, ['meeting'])
    assert.equal(wiring.capture.isGranted('meeting', meetingId), true)
  } finally {
    if (meetingId) await finishAudioMeeting(meetingId)
    wiring.dispose()
  }
})

test('旧 ASR requestId 的流式喂数、收尾和迟到转写均失效，不释放新请求', async () => {
  const oldRequest = await beginAsr({ bargeIn: true })
  assert.equal(oldRequest.ok, true, oldRequest.error)
  assert.ok(oldRequest.requestId)
  const pendingOld = deferred<FakeAsrResult>()
  fakeTranscribeWav = () => pendingOld.promise
  const wav = Buffer.from('隔离音频').toString('base64')
  const lateOld = transcribeAsr(oldRequest.requestId, wav)
  try {
    await nextTurn()
    // 先结束旧听写并归还设备，再开始新请求；旧转写仍可能迟到。
    await invoke('asr-stream-stop', oldRequest.requestId)
    const newRequest = await beginAsr({ bargeIn: true })
    assert.equal(newRequest.ok, true, newRequest.error)
    assert.ok(newRequest.requestId)
    assert.notEqual(newRequest.requestId, oldRequest.requestId)

    const staleFeed = await invoke<{ text: string; stale?: boolean }>('asr-stream-feed', oldRequest.requestId, wav)
    assert.deepEqual(staleFeed, { text: '', stale: true })
    const staleStop = await invoke<{ ok: boolean; text: string; stale?: boolean }>('asr-stream-stop', oldRequest.requestId)
    assert.deepEqual(staleStop, { ok: false, text: '', stale: true })
    const staleTranscribe = await transcribeAsr(oldRequest.requestId, wav)
    assert.equal(staleTranscribe.ok, false)
    assert.equal(staleTranscribe.stale, true)
    assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).dictation, true, '旧请求收尾不能释放新请求')

    pendingOld.resolve({ ok: true, text: '旧请求的迟到结果' })
    assert.equal((await lateOld).text, '旧请求的迟到结果')
    assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).dictation, true, '迟到旧转写不能释放新请求')
    await transcribeAsr(newRequest.requestId)
    assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).dictation, false, '新请求自身收尾后才释放设备')
  } finally {
    pendingOld.resolve({ ok: false, error: '测试收尾' })
    await lateOld
    await releaseAsr()
    fakeTranscribeWav = defaultFakeTranscribeWav
  }
})

test('会议插话交接超时只关闭插话，会议仍获授权且不打开唤醒', async () => {
  const wiring = meetingAudioWiring()
  let meetingId = ''
  try {
    await nextTurn()
    const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
    assert.equal(started.ok, true, started.error)
    meetingId = started.meetingId
    await wiring.capture.subscribe({ kind: 'meeting', token: meetingId, onFrame() {} })
    narrator.callbacks.onSpeaking!(true)
    await nextTurn()
    assert.equal(wiring.capture.isGranted('barge-in'), true)
    send('barge-in-detected')
    await new Promise(resolve => setTimeout(resolve, 4100))
    const grants = await invoke<AudioGrantsPayload>('audio-sync')
    assert.equal(grants.bargeIn, false, '超时后主进程必须撤回插话授权')
    assert.equal(grants.meetingId, meetingId)
    assert.equal(grants.kws, false)
    assert.deepEqual(wiring.capture.snapshot().consumers, ['meeting'])
  } finally {
    if (meetingId) await finishAudioMeeting(meetingId)
    wiring.dispose()
  }
})

test('文字复合委托保留原文与绑定，不能只执行本地文档动作', async () => {
  const wpsBefore = wpsOpens.length
  const requests = [
    '  先打开讲解样本，再发送到测试邮箱。  ',
    '讲完讲解样本以后，帮我设置一个提醒',
    '请先打开讲解样本并安装所需插件',
    '先查资料，再讲讲讲解样本',
    '先录音，然后讲讲讲解样本',
    '先开会，然后讲讲讲解样本',
    '帮我开个会，再讲讲讲解样本',
    '帮我把会议录下来，接着讲讲讲解样本',
    '念一遍讲解样本，再保存成新的 Word 文件',
    '先讲讲讲解样本，再关闭当前窗口',
  ]
  for (const text of requests) {
    const before = sessionCommands.length
    const result = await prompt(text)
    assert.equal(result.ok, true, result.error)
    assert.equal(sessionCommands.length, before + 1, `整句应进入会话：${text}`)
    assert.deepEqual(sessionCommands.at(-1), { kind: 'prompt', bindingId: session.bindingId, text, spoken: false })
  }
  assert.equal(chats.length, 0)
  assert.equal(sent<DocState>('doc-state').some(state => state.kind === 'outline'), false, '不能提前启动本地讲解')
  assert.equal(wpsOpens.length, wpsBefore)
})

test('录制中停录、纪要、外发和提醒的复合文字只原样交给会话，不提前执行单项', async () => {
  const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true, started.error)
  try {
    const text = '停止会议录音并整理会议记录生成纪要，发送至测试邮箱，然后两分钟后提醒我查看邮件'
    const result = await prompt(text)
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(sessionCommands.at(-1), { kind: 'prompt', bindingId: session.bindingId, text, spoken: false })
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true, '入口转交不等于已停录')
    assert.equal(sent('meeting-stopping').length, 0)
  } finally {
    await finishAudioMeeting(started.meetingId)
  }
})

test('语音复合委托保留原文和来源；会话失败不能冒充已完成', async () => {
  const text = '帮我创建一个会议并开启麦克风和系统回环录音，然后按讲解样本讲解一遍'
  const sending = prompt(text, true)
  try {
    await nextTurn()
    assert.equal(chats.length, 1, '语音整句应进入原有语音会话，而不是先执行本地讲解')
    assert.equal(chats[0].text, text)
    assert.equal(chats[0].bindingId, session.bindingId)
    assert.equal(sent<DocState>('doc-state').some(state => state.kind === 'outline'), false)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false, '转交不应擅自开录')
    chats[0].resolve({ ok: false, error: '隔离会话拒绝请求' })
    const result = await sending
    assert.equal(result.ok, false)
    assert.equal(result.error, '隔离会话拒绝请求')
  } finally {
    for (const chat of chats) chat.resolve({ ok: false, error: '测试收尾' })
    await sending
  }
})

test('有讲解上下文时，复合委托不能被文档追问分支截断', async () => {
  assert.equal((await prompt('讲讲讲解样本')).ok, true)
  const text = '先停止会议录音，然后讲解讲解样本并提醒我查看邮件'
  assert.equal((await prompt(text)).ok, true)
  assert.equal(sessionCommands.at(-1)?.kind, 'prompt')
  const command = sessionCommands.at(-1)
  assert.equal(command?.kind === 'prompt' ? command.text : '', text)
  assert.equal(chats.length, 0, '不能作为一条文档追问单独请求模型')
})

test('复合委托不被上一段中断播报的上下文改写原文', async () => {
  await answer(await startExplanation())
  assert.equal(finishSentence(), '先说明授权范围。')
  send('speech-stop')
  await nextTurn()
  const text = '先录音，然后讲讲讲解样本'
  assert.equal((await prompt(text)).ok, true)
  const command = sessionCommands.at(-1)
  assert.equal(command?.kind === 'prompt' ? command.text : '', text, '必须交付完整原文，而非拼接旧播报')
})

test('语音复合委托在播报中断后也保持原话与原会话', async () => {
  await answer(await startExplanation())
  finishSentence()
  send('speech-stop')
  await nextTurn()
  const text = '先录音，然后讲讲讲解样本'
  const sending = prompt(text, true)
  const chat = await chatAt(1)
  assert.equal(chat.text, text)
  assert.equal(chat.bindingId, session.bindingId)
  chat.resolve({ ok: false, error: '隔离会话结束' })
  assert.equal((await sending).ok, false)
})

test('单一讲解、讲解追问及斜杠命令继续沿用原有本地路径', async () => {
  assert.equal((await prompt('打开并讲讲讲解样本')).ok, true)
  assert.equal(outline().total, 3)
  assert.equal(sessionCommands.length, 0)
  const asking = prompt('为什么先介绍边界，再解释这里的授权？')
  const chat = await chatAt(0)
  assert.ok(chat.text.includes(paragraphs[0]), '追问仍带当前文档原文')
  await answer(chat, '为了保护资料。')
  assert.equal((await asking).ok, true)
  const askingMail = prompt('这里为什么讲到发送邮件和设置提醒？')
  const mailQuestion = await chatAt(1)
  assert.ok(mailQuestion.text.includes(paragraphs[0]), '解释性追问不能被误当成执行委托')
  await answer(mailQuestion, '这是文档中的例子。')
  assert.equal((await askingMail).ok, true)
  const slash = '/help 停止会议并整理纪要'
  assert.equal((await prompt(slash, true)).ok, true)
  assert.deepEqual(sessionCommands.at(-1), { kind: 'prompt', bindingId: session.bindingId, text: slash, spoken: false, voiceTurn: undefined })
})

test('单一会议纪要请求仍走原有录制中阻拦，不提前请求模型或停止会议', async () => {
  const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true, started.error)
  try {
    const result = await prompt('整理会议纪要')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /还在录制/u)
    assert.equal(chats.length, 0)
    assert.equal(sessionCommands.length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(started.meetingId) }
})

test('桌面停录工具必须依据真实冲刷回执，不能因停止状态变化冒充成功', async () => {
  const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true, started.error)
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
      id: '隔离停止', command: 'meeting.stop', payload: { meetingId: started.meetingId }, expiresAt: Date.now() + 10_000,
    } })
    await nextTurn()
    await invoke('meeting-flush-done', started.meetingId, {
      tracks: { mic: { sent: 0, acknowledged: null } }, errors: ['音频块被拒收'],
    })
    for (let i = 0; i < 20 && desktopReplies.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50))
    const reply = desktopReplies.find(item => item.id === '隔离停止')
    assert.ok(reply, '桌面命令必须返回停止回执')
    assert.equal(reply.ok, false, '冲刷不完整不能返回成功')
    assert.match(reply.error ?? '', /不完整|失败|拒收|未知/u)
  } finally {
    await finishAudioMeeting(started.meetingId)
  }
})

async function independentCommand(id: string, command: string, payload: Record<string, unknown> = {}) {
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command, payload: { bindingId: session.bindingId, ...payload }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
  const reply = desktopReplies.find(item => item.id === id)
  assert.ok(reply, `桌面命令 ${id} 未返回回执`)
  return reply
}

test('文档选择只向当前绑定的 DSH 发送授权路径，不解析、发消息或开讲', async () => {
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: 'member-bailongma', displayName: '小会', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  pickedOpenPath = outsidePath
  assert.match((await invoke('doc-open-native')).error ?? '', /授权/u)
  assert.equal(nativeOpenRequests.length, 0)
  assert.deepEqual(externalUrls, [])

  const file = path.join(authorized, '不先解析的测试.PPTX')
  writeFileSync(file, '不是 PPTX 字节，但选择时不读取结构')
  pickedOpenPath = file
  nativeOpenReceipt = async () => {
    await nextTurn()
    assert.deepEqual(externalUrls, process.platform === 'win32' ? ['dsh://open'] : [], '原生窗口须能先于路由确认被唤起')
    return { status: 200, body: { ok: true, sessionId: 'native-doc-session', opened: true, url: 'https://example.invalid/do-not-open' } }
  }
  const opened = await invoke('doc-open-native', outsidePath)
  assert.equal(opened.ok, true, opened.error)
  assert.match(opened.reply ?? '', /已在 DSH 打开/u)
  assert.deepEqual(nativeOpenRequests, [{ method: 'POST', subject: 'owner', body: {
    docKey: file, bindingId: session.bindingId, assistantId: 'member-bailongma',
  } }], '只使用原生文件选择的真实路径；不接受渲染层参数，不附正文、图片、提示词或指纹')
  assert.equal(chats.length + sessionCommands.length + docPreloads.length + docScriptRequests.length, 0)
  assert.equal(playing, null)
  assert.equal(sent<DocState>('doc-state').some(state => state.kind === 'outline'), false)
})

test('取消选文件不发请求，连点和工作区切换不能沿用旧选择', async () => {
  pickOpen = async () => ({ canceled: true, filePaths: [] })
  assert.deepEqual(await invoke('doc-open-native'), { ok: true })
  const pending = deferred<Awaited<ReturnType<typeof defaultPickOpen>>>()
  pickOpen = () => pending.promise
  const opening = invoke('doc-open-native')
  assert.match((await invoke('doc-open-native')).error ?? '', /正在打开/u)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '新工作区绑定' } })
  pending.resolve({ canceled: false, filePaths: [documentPath] })
  assert.match((await opening).error ?? '', /工作区已变化/u)
  assert.equal(nativeOpenRequests.length, 0)
  assert.deepEqual(externalUrls, [])
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session } })
})

test('文档对话区分宿主错误、未切换窗口和原生打开成功', async () => {
  pickedOpenPath = documentPath
  nativeOpenReceipt = async () => ({ status: 409, body: { ok: false, code: 'STALE_BINDING', message: '绑定已失效' } })
  assert.deepEqual(await invoke('doc-open-native'), { ok: false, error: '绑定已失效' })
  assert.deepEqual(nativeOpenRequests[0]?.body, { docKey: documentPath, bindingId: session.bindingId })
  nativeOpenReceipt = async () => ({ status: 200, body: { ok: true, sessionId: '目标会话', opened: false, url: 'file:///do-not-open' } })
  assert.match((await invoke('doc-open-native')).reply ?? '', /未自动切换.*目标会话/u)
  nativeOpenReceipt = defaultNativeOpen
  dshFocusFails = true
  const opened = await invoke('doc-open-native')
  assert.equal(opened.ok, true)
  if (process.platform === 'win32') assert.match(opened.reply ?? '', /手动切换/u)
  assert.ok(externalUrls.every(url => url === 'dsh://open'))
})

test('宿主只能在当前绑定核验真实路径和版本；按用户要求读取 PPTX 时才返回指定段落', async () => {
  const verified = await independentCommand('核验文档', 'document.verify', { path: documentPath })
  assert.equal(verified.ok, true, verified.error)
  assert.deepEqual(verified.result, { path: documentPath }, '默认核验只回路径')
  assert.equal((await independentCommand('拒绝其他绑定', 'document.verify', { path: documentPath, bindingId: '旧绑定' })).ok, false)
  assert.equal((await independentCommand('拒绝越权文档', 'document.verify', { path: outsidePath, includeFingerprint: true })).ok, false)
  assert.equal((await independentCommand('拒绝名字搜索', 'document.verify', { path: '讲解样本.txt' })).ok, false)
  assert.equal((await independentCommand('拒绝无效版本标志', 'document.verify', { path: documentPath, includeFingerprint: 'true' })).ok, false)
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  const slide = (title: string, body: string) => `<p:sld><a:p><a:r><a:t>${title}</a:t></a:r></a:p><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:sld>`
  zip.file('ppt/slides/slide1.xml', slide('标题'.repeat(110) + '标题最后的文字也要保留', '开头正文'))
  zip.file('ppt/slides/slide2.xml', slide('最后一页', '不能漏掉的结尾正文'))
  zip.file('ppt/slides/_rels/slide2.xml.rels', '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide2.xml"/></Relationships>')
  zip.file('ppt/notesSlides/notesSlide2.xml', '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>最后一页讲者备注</a:t></a:r></a:p></p:txBody></p:sp></p:notes>')
  const file = path.join(authorized, 'AI-Prep.PPTX')
  writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))
  const version = await independentCommand('只核验路径和版本', 'document.verify', { path: file, includeFingerprint: true })
  assert.equal(version.ok, true, version.error)
  const { fingerprint } = version.result as { fingerprint: string }
  assert.match(fingerprint, /^\d+:[a-f0-9]{64}$/u)
  assert.deepEqual(version.result, { path: file, fingerprint }, '不要返回正文、画面或提纲')
  assert.equal((await independentCommand('拒绝替换预期版本', 'document.verify', { path: file, includeFingerprint: true, fingerprint: '旧版本' })).ok, false)
  const material = await independentCommand('不再提供PPTX全文出口', 'document.material', { path: file })
  assert.equal(material.ok, false)
  assert.equal(material.result, undefined)
  const passage = await independentCommand('只读取点名的页', 'document.read', { path: file, section: 1, fingerprint })
  assert.equal(passage.ok, true, passage.error)
  const { sections } = passage.result as { sections: Array<{ text: string }> }
  assert.equal(sections.length, 1)
  assert.match(sections[0].text, /不能漏掉的结尾正文/u)
  assert.doesNotMatch(sections[0].text, /开头正文/u)
  writeFileSync(file, '已修改')
  assert.equal((await independentCommand('文档改变拒绝旧版本', 'document.verify', { path: file, fingerprint })).ok, false)
  const stale = await independentCommand('文档改变不发新版正文', 'document.read', { path: file, section: 0, fingerprint })
  assert.equal(stale.ok, false)
  assert.equal(stale.result, undefined)
  truncateSync(file, 8 * 1024 * 1024 + 1)
  const large = await independentCommand('大文档仍可以交接路径', 'document.verify', { path: file, includeFingerprint: true })
  assert.equal(large.ok, true, large.error)
  assert.deepEqual(large.result, { path: file })
  assert.equal((await independentCommand('大文档不冒充版本核验', 'document.verify', { path: file, fingerprint })).ok, false)
  assert.equal(chats.length, 0)
})

test('独立录音须本人确认，只启动录音，不读取或讲解文档', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  let meetingId = ''
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '独立录音', command: 'meeting.recording.start',
      payload: { bindingId: session.bindingId, name: '单独录音', sources: 'mic', retentionDays: 30 }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 100 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(meetingPresentationDialogs.length, 1, '实际开麦前必须有本人确认')
    const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
    const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
    assert.equal(started.ok, true)
    meetingId = started.meetingId
    await invoke('meeting-chunk', meetingId, Buffer.alloc(1600, 3).toString('base64'),
      { track: 'mic', seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '独立录音'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(desktopReplies.find(item => item.id === '独立录音')?.ok, true)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    assert.equal(narrator.requests.length, 0)
    assert.equal(chats.length, 0)
    assert.equal(sent<DocState>('doc-state').some(state => state.kind === 'outline'), false)
  } finally { if (meetingId) await finishAudioMeeting(meetingId) }
})

test('会议和文档自动审批默认开启，可关闭；开启时桌面请求不再弹确认框', async () => {
  assert.equal(initialAutoApproval, true)
  assert.equal((await invoke<{ meetingDocumentAutoApprove?: boolean }>('get-state')).meetingDocumentAutoApprove, false)
  const save = ipcHandlers.get('save-settings')!
  assert.equal((await save({ sender: {}, senderFrame: {} }, { meetingDocumentAutoApprove: true }) as { ok: boolean }).ok, false)
  assert.equal((await invoke<{ meetingDocumentAutoApprove?: boolean }>('get-state')).meetingDocumentAutoApprove, false)
  assert.equal((await invoke<{ ok: boolean }>('save-settings', { meetingDocumentAutoApprove: true })).ok, true)
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '自动开录', command: 'meeting.recording.start',
    payload: { bindingId: session.bindingId, name: '自动审批会议', sources: 'mic', retentionDays: 30 }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 100 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(meetingPresentationDialogs.length, 0)
  assert.equal(sent('meeting-command').length, 1)
  bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '自动开录' } })
  const result = await independentCommand('自动讲解', 'document.presentation.start', { documentPath })
  assert.equal(result.ok, true, result.error)
  assert.equal(meetingPresentationDialogs.length, 0)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('单动作语音文档讲解也遵循审批开关，拒绝时不播放或请求模型', async () => {
  confirmMeetingPresentation = async () => ({ response: 1 })
  const denied = await prompt('讲讲讲解样本', true)
  assert.equal(denied.ok, false)
  assert.match(denied.error ?? '', /未同意/u)
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
  await invoke('save-settings', { meetingDocumentAutoApprove: true })
  const approved = await prompt('讲讲讲解样本', true)
  assert.equal(approved.ok, true, approved.error)
  assert.equal(meetingPresentationDialogs.length, 1, '自动审批时不再弹第二次窗口')
  assert.ok(playing)
})

test('关闭自动审批后，尚未开始的自动录音和讲解不能继续', async () => {
  await invoke('save-settings', { meetingDocumentAutoApprove: true })
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '待开录自动会议', command: 'meeting.recording.start',
    payload: { bindingId: session.bindingId, name: '测试', sources: 'mic', retentionDays: 30 }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 100 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const command = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
  await invoke('save-settings', { meetingDocumentAutoApprove: false })
  assert.equal((await invoke<{ ok: boolean }>('meeting-start', command.consent, command.requestId)).ok, false)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  await invoke('save-settings', { meetingDocumentAutoApprove: true })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  assert.equal((await independentCommand('待开讲自动文档', 'document.presentation.start', { documentPath })).ok, true)
  await invoke('save-settings', { meetingDocumentAutoApprove: false })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(narrator.requests.length, 0)
  assert.equal(chats.length, 0)
})

test('独立文档讲解不打开录音，并等当前会话空闲才开始', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  const reply = await independentCommand('独立讲解', 'document.presentation.start', { documentPath })
  assert.equal(reply.ok, true, reply.error)
  assert.equal((reply.result as { state: string }).state, 'waiting-to-present')
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  assert.equal(narrator.requests.length, 0)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing, '仅在用户确认且会话空闲后才开始讲解')
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).bargeIn, true, '本人允许讲解期间监听插话')
  assert.equal(playbackMode?.(), 'renderer', '讲解插话必须走能提供播放时钟的渲染层播放器')
  assert.equal((await independentCommand('结束独立讲解', 'document.presentation.control', { action: 'stop' })).ok, true)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

async function writeQueuedPptx(name: string): Promise<string> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>演讲测试</a:t></a:r></a:p><a:p><a:r><a:t>这是第一页正文。</a:t></a:r></a:p></p:sld>')
  const file = path.join(authorized, name)
  writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))
  return file
}

test('网页发起独立讲解：PPT 先开窗，当前轮结束才交接并讲正文', async () => {
  const file = await writeQueuedPptx('排队讲解.pptx')
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: 'member-queued-pptx', displayName: '读者', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  await invoke('save-settings', { memberHandover: true, docSpeechMode: 'source' })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  try {
    const accepted = await independentCommand('网页请求打开并讲解', 'document.presentation.start', { documentPath: file })
    assert.equal(accepted.ok, true, accepted.error)
    assert.equal((accepted.result as { state: string }).state, 'waiting-to-present')
    await until(() => readingViews.length > 0 || narrator.requests.length > 0, '先打开阅读窗')
    assert.equal(readingViews.at(-1)?.path, file, '不能只播交接语，PPT 必须已经打开')
    assert.equal(narrator.requests.length, 0, '主会话还在处理，不得提前播报交接')
    assert.equal(chats.length + docPreloads.length + docScriptRequests.length, 0, '等开讲时只在本机打开，不向模型发送内容')
    const waiting = await independentCommand('等待中查询阅读窗', 'document.presentation.control', { action: 'status' })
    assert.equal((waiting.result as { viewOpened?: boolean }).viewOpened, true)

    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await until(() => playing !== null, '当前轮结束后开始交接')
    for (let i = 0; i < 12 && !playing?.id.startsWith('doc:'); i++) {
      finishSentence(true)
      await until(() => playing !== null, '交接结束后继续到正文')
    }
    assert.ok(playing?.id.startsWith('doc:'), '真正把第一页正文交给播放器')
    assert.equal(readingViews.length, 1, '开讲沿用已经打开的阅读窗')
    assert.equal(outline().assistantId, 'member-queued-pptx')
  } finally {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await prompt('结束讲解')
    officeView.close()
    rmSync(file, { force: true })
  }
})

test('PPT 开窗过程中断线：说明取消原因，恢复连接也不执行旧请求', async () => {
  const file = await writeQueuedPptx('断线预览.pptx')
  const opening = deferred<void>()
  const release = deferred<void>()
  awaitOfficeOpen = () => { opening.resolve(); return release.promise }
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  try {
    assert.equal((await independentCommand('断线前受理', 'document.presentation.start', { documentPath: file })).ok, true)
    await opening.promise
    bridgeCallbacks.onStatus('disconnected')
    assert.match(sent<string>('doc-notice').at(-1) ?? '', /连接中断/u)
    release.resolve()
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    const status = await independentCommand('重连查询旧请求', 'document.presentation.control', { action: 'status' })
    assert.equal(status.ok, true, status.error)
    const result = status.result as { state: string; viewOpened: boolean }
    assert.equal(result.state, 'cancelled')
    assert.equal(result.viewOpened, false)
    assert.equal(readingViews.length + narrator.requests.length + chats.length, 0)
  } finally {
    release.resolve()
    officeView.close()
    rmSync(file, { force: true })
  }
})

test('等待开讲时本人关了 PPT：不重开，不播报', async () => {
  const file = await writeQueuedPptx('关掉预览.pptx')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  try {
    assert.equal((await independentCommand('受理待关窗口', 'document.presentation.start', { documentPath: file })).ok, true)
    await until(() => readingViews.length === 1, '阅读窗口打开')
    officeView.close()
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    const status = await independentCommand('关闭后查询', 'document.presentation.control', { action: 'status' })
    const result = status.result as { state: string; viewOpened: boolean; error: string }
    assert.equal(result.state, 'cancelled')
    assert.equal(result.viewOpened, false)
    assert.match(result.error, /阅读窗口已关闭/u)
    assert.equal(readingViews.length, 1)
    assert.equal(narrator.requests.length + chats.length, 0)
  } finally { rmSync(file, { force: true }) }
})

test('讲解追问始终留在同一个文档会话：未预读，第二问没有疑问词也不跳走', async () => {
  const prelude = await startExplanation()
  assert.equal(prelude.docKey, documentPath)
  await answer(prelude, '授权范围说明。')
  const first = prompt('这段是什么意思？', true)
  const q1 = await chatAt(1)
  assert.equal(q1.docKey, documentPath)
  await answer(q1, '第一个回答。')
  assert.equal((await first).ok, true)
  assert.equal(finishSentence(), '第一个回答。')
  const second = prompt('再举个例子', true)
  const q2 = await chatAt(2)
  assert.equal(q2.docKey, q1.docKey)
  assert.equal(q2.assistantId, q1.assistantId)
  assert.match(q2.text, /再举个例子/u)
  await answer(q2, '第二个回答。')
  assert.equal((await second).ok, true)
  assert.equal(finishSentence(), '第二个回答。')
  assert.equal(qaState().turns.length, 2)
})

test('没有内置阅读窗时，讲解问答默认收起；主动打开仍可打字并看过程', async () => {
  await answer(await startExplanation())
  const id = outline().sessionId
  assert.equal(qaState().visible, false)
  assert.deepEqual(qaState().turns, [])
  send('doc-qa-show', id)
  assert.equal(qaState().visible, true)
  assert.equal(qaState().documentSessionId, id)

  assert.equal((await invoke('doc-qa-send', '旧文档会话', '问题')).ok, false)
  const first = invoke('doc-qa-send', id, '解释一下这里的发送邮件功能。')
  const request = await chatAt(1)
  assert.equal(request.bindingId, session.bindingId)
  assert.equal(request.assistantId, '讲解助理')
  assert.equal(request.docKey, documentPath)
  assert.equal(sessionCommands.length, 0)
  const process = [
    { id: 'r', kind: 'think', text: '梳理文档相关段落', role: 'assistant', seq: 1 },
    { id: 't', kind: 'tool', name: 'read', text: '读取样本', status: 'running', role: 'assistant', seq: 2 },
  ] satisfies SessionEntry[]
  assert.ok(request.onProgress)
  request.onProgress(process)
  assert.deepEqual(qaState().turns.at(-1)?.process, process)
  assert.equal(qaState().status, 'running')
  request.onProgress([process[0], { ...process[1], result: '找到了相关段落', status: 'completed' }])
  await answer(request, '这里说明的是邮件审批流程。')
  assert.equal((await first).ok, true)
  assert.equal(qaState().turns.at(-1)?.process.at(-1)?.status, 'completed')
  assert.equal(qaState().turns.at(-1)?.answer, '这里说明的是邮件审批流程。')

  const second = invoke('doc-qa-send', id, '再举个例子')
  const next = await chatAt(2)
  assert.equal(next.docKey, request.docKey)
  request.onProgress([]) // 上一问迟到的数据不能改第二问，也不能替换上一问的最终过程。
  assert.equal(qaState().turns[0].process.length, 2)
  assert.deepEqual(qaState().turns[1].process, [])
  await answer(next, '第二个回答。')
  assert.equal((await second).ok, true)
})

test('讲解主窗先显示原页，打开问答后按真正开始播的句序滚动，继续正文收起', async () => {
  const file = await writeQueuedPptx('阅读主窗问答.pptx')
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    const id = outline().sessionId
    assert.deepEqual(officeView.qa, { sessionId: id, visible: false }, '开讲只加工具栏“提问”')
    assert.equal(qaState().visible, false)
    finishSentence()
    await answer(await chatAt(0), '这一句是幻灯片的讲解正文。')

    const shown = await officeView.qaAction('show', id)
    assert.equal(shown.ok, true)
    assert.equal(officeView.qa?.visible, true)
    assert.equal(qaState().visible, false, '阅读窗出现后不再重叠头顶框')
    assert.equal(narrator.isSpeaking(), false, '主动打开提问时先暂停正文')

    const spoken = invoke('doc-qa-send', id, '能举个例子吗？', true)
    const chat = await chatAt(1)
    assert.equal(chat.docKey, file)
    assert.equal(chat.assistantId, '讲解助理')
    assert.equal(sessionCommands.length, 0)
    const first = '回答的第一句解释如何选择文档。'
    const second = '第二句说明如何限定授权范围。'
    const fullAnswer = `> 这一行是原文引用，不进入朗读。\n\n${first}${second}`
    assert.ok(chat.onProgress)
    chat.onProgress([{ id: 't', seq: 1, role: 'assistant', kind: 'tool', name: 'read', text: '样本', status: 'running' }])
    assert.equal(officeView.qa?.process?.[0]?.status, 'running')
    assert.equal(officeView.qa?.spoken, undefined)
    assert.ok(chat.onDelta)
    chat.onDelta(fullAnswer)
    assert.equal(officeView.qa?.answer, fullAnswer, '文字先显示；未定稿不抢先播放引用')
    await answer(chat, fullAnswer)
    assert.equal((await spoken).ok, true)
    while (DOC_ACK_TEXTS.has(playingText())) finishSentence(true)
    assert.equal(officeView.qa?.answer, fullAnswer)
    assert.equal(officeView.qa?.spoken, undefined, '生成并入队都不冒充已朗读')
    deliver({ started: { id: '别的会话#0' } })
    assert.equal(officeView.qa?.spoken, undefined)
    assert.ok(playing)
    deliver({ started: { id: playing.id } })
    assert.deepEqual(officeView.qa?.spoken, { turnId: officeView.qa?.turnId, index: 0, text: first })
    assert.equal(officeView.qa?.playing, true)
    assert.equal(finishSentence(), first)
    assert.equal(officeView.qa?.playing, false)
    assert.ok(playing)
    const oldAnswerId = playing.id
    deliver({ started: { id: oldAnswerId } })
    assert.deepEqual(officeView.qa?.spoken, { turnId: officeView.qa?.turnId, index: 1, text: second })
    assert.equal(finishSentence(), second)
    assert.equal(officeView.qa?.visible, true, '回答播完不自动挤走还在阅读的人')
    assert.equal((await officeView.qaAction('resume', id)).ok, true)
    assert.deepEqual(officeView.qa, { sessionId: id, visible: false })
    deliver({ started: { id: oldAnswerId } })
    assert.deepEqual(officeView.qa, { sessionId: id, visible: false }, '迟到的回执不能再次打开问答')
    assert.equal(playingText(), '这一句是幻灯片的讲解正文。')
    const lecture = playing?.id
    assert.equal((await officeView.qaAction('expand', id)).ok, true)
    assert.equal(playing?.id, lecture, '点最右侧箭头只展开问答，不打断正文')
    assert.equal(officeView.qa?.answer, fullAnswer, '继续讲解不丢本场答复，展开仍能回看')
    assert.equal((await officeView.qaAction('dismiss', id)).ok, true)
    assert.equal(playing?.id, lecture)
    officeView.close()
    assert.equal(officeView.qa, null)
    assert.equal((await officeView.qaAction('show', id)).ok, false)
  } finally { rmSync(file, { force: true }) }
})

test('无效插话转写完后，同一正文句立刻重新监听固定词，不用等下一段', async () => {
  await answer(await startExplanation(), '这句讲解持续播放，用来检查没有新的播放状态变更时是否能恢复打断。')
  const id = outline().sessionId
  const grants = () => invoke<AudioGrantsPayload>('audio-sync')
  const utterance = playing?.id
  assert.ok(utterance)
  assert.equal((await grants()).bargeIn, true)
  for (const text of ['', '旁边的闲聊', '停一下。']) {
    send('barge-in-detected')
    const capture = await beginAsr({ bargeIn: true, documentSessionId: id })
    assert.equal(capture.ok, true)
    assert.equal((await grants()).dictation, true)
    fakeTranscribeWav = async () => ({ ok: true, text })
    const result = await transcribeAsr(capture.requestId!, text ? 'AA==' : '')
    assert.equal(result.text ?? '', text)
    assert.equal(playing?.id, utterance)
    assert.equal((await grants()).dictation, false)
    assert.equal((await grants()).bargeIn, true, '无论识别是什么都把识别权还给当前正文的检测器')
  }
  send('speech-stop', true)
  assert.equal(playing, null)
})

test('检测到插话却没交接成功，同一个正文句的监听在超时后恢复', async () => {
  await answer(await startExplanation(), '这句一直播放，不等下一段就要能再喊口令。')
  const utterance = playing?.id
  assert.ok(utterance)
  const grants = () => invoke<AudioGrantsPayload>('audio-sync')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    send('barge-in-detected')
    assert.equal((await grants()).bargeIn, true)
    mock.timers.tick(4_001)
    assert.equal(playing?.id, utterance)
    assert.equal((await grants()).bargeIn, true, '交接超时不能让正在讲的这一句一直失去监听')
    send('barge-in-detected')
    const capture = await beginAsr({ bargeIn: true, documentSessionId: outline().sessionId })
    assert.equal(capture.ok, true)
    assert.equal((await grants()).dictation, true)
    await transcribeAsr(capture.requestId!, '')
  } finally { mock.timers.reset() }
  send('speech-stop', true)
})

test('识别到讲解口令后保留原听写授权，完整问题从同一 requestId 转写', async () => {
  await answer(await startExplanation())
  const id = outline().sessionId
  const grants = () => invoke<AudioGrantsPayload>('audio-sync')
  const capture = await beginAsr({ bargeIn: true, documentSessionId: id })
  assert.equal(capture.ok, true)
  const requestId = capture.requestId!
  const stopStream = await invoke<{ stale?: boolean }>('asr-stream-stop', requestId, true)
  assert.equal(stopStream.stale, undefined)
  fakeTranscribeWav = async () => ({ ok: true, text: '停一下。' })
  const command = await invoke<AsrTranscribeResult>('asr-transcribe', requestId, 'AA==', true)
  assert.equal(command.text, '停一下。')
  assert.equal((await grants()).dictation, true)
  send('speech-stop', true)
  send('doc-qa-show', id)
  assert.equal(playing, null)
  assert.equal(qaState().visible, true, '识别到口令就展开，不必等问题转写完')
  assert.equal((await grants()).dictation, true, '暂停正文不撤回正在接话的听写授权')
  fakeTranscribeWav = async () => ({ ok: true, text: '提醒功能是怎么实现的？' })
  const question = await transcribeAsr(requestId, 'AA==')
  assert.equal(question.text, '提醒功能是怎么实现的？')
  assert.equal((await grants()).dictation, false)
  assert.equal((await invoke<AsrTranscribeResult>('asr-transcribe', requestId, 'AA==', true)).stale, true)
})

test('讲解问答的等待语播报失败时，不取消实际回答，也不把下一问锁住', async () => {
  const file = await writeQueuedPptx('问答音频失败.pptx')
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    const id = outline().sessionId
    finishSentence()
    await answer(await chatAt(0), '文档正文。')
    const pending = invoke('doc-qa-send', id, '请说明这一张幻灯片。', true)
    const chat = await chatAt(1)
    assert.ok(DOC_ACK_TEXTS.has(playingText()))
    deliver({ ok: false, error: '隔离语音失败' })
    assert.equal(chat.signal?.aborted, false)
    assert.equal(officeView.qa?.speechFailed, true)
    await answer(chat, '语音没播，但这段文字照常送达。')
    assert.equal((await pending).ok, true)
    assert.equal(officeView.qa?.answer, '语音没播，但这段文字照常送达。')
    assert.equal(officeView.qa?.pending, false)
    drainDocAcks()
    assert.equal(narrator.isSpeaking(), false)
    const next = officeView.qaAction('send', id, '第二个问题')
    await answer(await chatAt(2), '可以继续提问。')
    assert.equal((await next).ok, true)
  } finally { rmSync(file, { force: true }) }
})

test('关 PPT 立即结束讲解，迟到回复不能把读者和问答麦克风拉回来', async () => {
  const file = await writeQueuedPptx('关窗收尾.pptx')
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    finishSentence()
    await answer(await chatAt(0), '第一段讲解。')
    const question = prompt('能举个例子吗？', true)
    const q = await chatAt(1)
    const documentSessionId = outline().sessionId
    const capture = await invoke<{ requestId: string; ok: boolean }>('asr-begin', { bargeIn: true, documentSessionId })
    assert.equal(capture.ok, true)
    officeView.close()
    assert.equal(q.signal?.aborted, true)
    q.onDelta?.('不该显示的迟到增量')
    q.resolve({ ok: true, reply: '不该播放的迟到回答。' })
    await question
    const grants = await invoke<AudioGrantsPayload>('audio-sync')
    assert.equal(grants.bargeIn, false)
    assert.equal(grants.dictation, false)
    assert.equal((await invoke<AsrTranscribeResult>('asr-transcribe', capture.requestId, '')).stale, true)
    assert.equal((await invoke('asr-begin', { bargeIn: true, documentSessionId })).ok, false, '关窗前排队的收音不能重新取得授权')
    assert.equal(qaState().visible, false)
    assert.deepEqual(qaState().turns, [])
    assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
    assert.equal(playing, null)
  } finally { rmSync(file, { force: true }) }
})

test('口语结束并关闭文档由本机处理，不送读者模型', async () => {
  // 和讲解样本一起由 after 清理隔离目录，不在中止播放的同一拍删除文档。
  const file = await writeQueuedPptx('exit-command.pptx')
  assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
  const result = await invoke('doc-end', '嗯，停止演讲关闭文档。')
  assert.equal(result.ok, true, result.error)
  assert.equal(officeView.isOpen(), false)
  assert.equal(narrator.isSpeaking(), false)
  assert.equal(chats.length + sessionCommands.length, 0)
  assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).bargeIn, false)
})

test('已有录音时单独讲解可组合，停止讲解不停止录音', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true)
  try {
    const reply = await independentCommand('录音期间讲解', 'document.presentation.start', { documentPath })
    assert.equal(reply.ok, true, reply.error)
    for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).bargeIn, true, '已有会议录音时不禁用该会议的插话能力')
    assert.equal((await independentCommand('只停讲解', 'document.presentation.control', { action: 'stop' })).ok, true)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    assert.equal(sent('meeting-stopping').length, 0)
  } finally { await finishAudioMeeting(started.meetingId) }
})

test('停止独立录音不停止正在进行的独立文档讲解', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true)
  try {
    await invoke('meeting-chunk', started.meetingId, Buffer.alloc(1600, 3).toString('base64'),
      { track: 'mic', seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    assert.equal((await independentCommand('开始同时讲解', 'document.presentation.start', { documentPath })).ok, true)
    for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '只停录音', command: 'meeting.recording.stop',
      payload: { bindingId: session.bindingId, meetingId: started.meetingId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 100 && sent('meeting-stopping').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sent('meeting-stopping').length, 1)
    await invoke('meeting-flush-done', started.meetingId, { tracks: { mic: { sent: 0, acknowledged: 0 } }, errors: [] })
    for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '只停录音'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(desktopReplies.find(item => item.id === '只停录音')?.ok, true)
    assert.ok(playing, '停录不能停止文档播报')
    assert.equal(outline().kind, 'outline')
  } finally { await finishAudioMeeting(started.meetingId) }
})

test('独立工具拒绝换绑、取消和被拒绝的确认，不启动录音或讲解', async () => {
  confirmMeetingPresentation = async () => ({ response: 1 })
  const denied = await independentCommand('拒绝独立录音', 'meeting.recording.start', { name: '不能开录', sources: 'mic', retentionDays: 30 })
  assert.equal(denied.ok, false)
  assert.match(denied.error ?? '', /未同意/u)
  assert.equal(meetingPresentationDialogs.length, 1)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  assert.equal(sent('meeting-command').length, 0)
  const wrong = await independentCommand('错误绑定', 'document.presentation.start', { bindingId: '旧绑定', documentPath })
  assert.equal(wrong.ok, false)
  const pending = deferred<{ response: number }>()
  confirmMeetingPresentation = () => pending.promise
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '取消独立讲解', command: 'document.presentation.start',
    payload: { bindingId: session.bindingId, documentPath }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 100 && meetingPresentationDialogs.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
  bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '取消独立讲解' } })
  pending.resolve({ response: 0 })
  await nextTurn(); await nextTurn()
  assert.equal(narrator.requests.length, 0)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('独立讲解拒绝确认或确认期间文档变化时不向模型发送内容', async () => {
  confirmMeetingPresentation = async () => ({ response: 1 })
  const rejected = await independentCommand('拒绝文档', 'document.presentation.start', { documentPath })
  assert.equal(rejected.ok, false)
  assert.match(rejected.error ?? '', /未同意/u)
  const pending = deferred<{ response: number }>()
  confirmMeetingPresentation = () => pending.promise
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '确认中变更文档', command: 'document.presentation.start',
    payload: { bindingId: session.bindingId, documentPath }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 100 && meetingPresentationDialogs.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
  writeFileSync(documentPath, '确认期间内容已变更。', 'utf8')
  pending.resolve({ response: 0 })
  for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '确认中变更文档'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(desktopReplies.find(item => item.id === '确认中变更文档')?.ok, false)
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('等待时文档变化或会话换绑不会启动独立讲解', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  assert.equal((await independentCommand('等待文档变化', 'document.presentation.start', { documentPath })).ok, true)
  writeFileSync(documentPath, '等待期间内容已变更。', 'utf8')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  const deadline = AbortSignal.timeout(3000)
  while (!sent<string>('doc-notice').some(text => /文档、会议或授权已变化/u.test(text))) {
    await once(uiEvents, 'message', { signal: deadline })
  }
  const status = await independentCommand('变更后状态', 'document.presentation.control', { action: 'status' })
  assert.equal((status.result as { state: string }).state, 'failed')
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
  writeFileSync(documentPath, paragraphs.join('\n\n'), 'utf8')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  assert.equal((await independentCommand('等待时换绑', 'document.presentation.start', { documentPath })).ok, true)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '新的会话绑定', status: 'idle' } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session } })
})

test('等待开讲不受命令受理时限限制：受理期过后会话空闲仍开讲', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '短受理期', command: 'document.presentation.start',
    payload: { bindingId: session.bindingId, documentPath }, expiresAt: Date.now() + 400 } })
  for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '短受理期'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(desktopReplies.find(item => item.id === '短受理期')?.ok, true)
  // 命令受理期（回执时限）已过，但等待开讲的宽限期仍在：会话空闲后必须照常开讲。
  await new Promise(resolve => setTimeout(resolve, 600))
  assert.equal(narrator.requests.length, 0)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing, '受理期过后等待开讲仍应在会话空闲时开始，而不是报讲解超时')
})

test('受理期过后文档变化仍不会启动独立讲解', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '短受理期变更', command: 'document.presentation.start',
    payload: { bindingId: session.bindingId, documentPath }, expiresAt: Date.now() + 400 } })
  for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '短受理期变更'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setTimeout(resolve, 600))
  writeFileSync(documentPath, '受理期过后内容已变更。', 'utf8')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  const deadline = AbortSignal.timeout(3000)
  while (!sent<string>('doc-notice').some(text => /文档、会议或授权已变化/u.test(text))) {
    await once(uiEvents, 'message', { signal: deadline })
  }
  const status = await independentCommand('变更后状态', 'document.presentation.control', { action: 'status' })
  assert.equal((status.result as { state: string }).state, 'failed')
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('桌面开录不自动打开设置页；出声讲解开始时收起管理面板', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  let meetingId = ''
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '无页面开录', command: 'meeting.recording.start',
      payload: { bindingId: session.bindingId, name: '无页面会议', sources: 'mic', retentionDays: 30 }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 100 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
    const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
    assert.equal(started.ok, true)
    meetingId = started.meetingId
    assert.equal(sent('settings-open').length, 0, '开录不再自动弹设置页')
    await invoke('meeting-chunk', meetingId, Buffer.alloc(1600, 3).toString('base64'),
      { track: 'mic', seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === '无页面开录'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(desktopReplies.find(item => item.id === '无页面开录')?.ok, true)
    assert.equal((await independentCommand('无页面讲解', 'document.presentation.start', { documentPath })).ok, true)
    for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    assert.ok(sent('settings-close').length >= 1, '出声讲解开始时应收起管理面板，避免挡屏')
    assert.equal((await independentCommand('无页面停讲', 'document.presentation.control', { action: 'stop' })).ok, true)
  } finally { if (meetingId) await finishAudioMeeting(meetingId) }
})

test('讲解启动回执未获接受时不自动播放或外发', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  desktopResultStatus = 409
  assert.equal((await independentCommand('回执失败', 'document.presentation.start', { documentPath })).ok, true)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
  desktopResultStatus = 200
  const status = await independentCommand('回执失败状态', 'document.presentation.control', { action: 'status' })
  assert.equal((status.result as { state: string }).state, 'failed')
})

test('忙碌时暂停独立讲解，空闲后不会偷跑，明确继续才播放', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  assert.equal((await independentCommand('等待后暂停', 'document.presentation.start', { documentPath })).ok, true)
  const paused = await independentCommand('暂停等待', 'document.presentation.control', { action: 'pause' })
  assert.equal((paused.result as { state: string }).state, 'paused')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(narrator.requests.length, 0)
  assert.equal((await independentCommand('恢复等待', 'document.presentation.control', { action: 'resume' })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('独立讲解只从中间段开始时，播放回执不能冒充整份文档讲完', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('从第二段讲', 'document.presentation.start', { documentPath, from: 1 })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  finishSentence()
  for (let index = 0; index < 2; index++) {
    await answer(await chatAt(index), `这是讲解片段 ${index + 1}。`)
    finishSentence()
  }
  await nextTurn()
  const status = await independentCommand('查询中段讲解', 'document.presentation.control', { action: 'status' })
  assert.equal((status.result as { state: string }).state, 'partial')
  assert.deepEqual((status.result as { completed: number[] }).completed, [1, 2])
  assert.match(sent<string>('doc-notice').at(-1) ?? '', /部分/u)
})

test('独立讲解完整播出每段之后才报告完成', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('完整独立讲解', 'document.presentation.start', { documentPath })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  finishSentence()
  for (let index = 0; index < paragraphs.length; index++) {
    await answer(await chatAt(index), `这是第 ${index + 1} 段。`)
    const before = await independentCommand(`播放前状态${index}`, 'document.presentation.control', { action: 'status' })
    assert.equal((before.result as { state: string }).state, 'presenting')
    finishSentence()
  }
  await nextTurn()
  const status = await independentCommand('完整讲解状态', 'document.presentation.control', { action: 'status' })
  assert.equal((status.result as { state: string }).state, 'completed')
  assert.deepEqual((status.result as { completed: number[] }).completed, [0, 1, 2])
})

test('短文档讲解随提示附全文，插话问其他段时模型手里有原文', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('短文档全文', 'document.presentation.start', { documentPath })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  finishSentence()
  const first = await chatAt(0)
  assert.match(first.text, /整份文档全文（短文档，共 3 段，一次给全）/)
  assert.match(first.text, /第二段原文：缓存根据内容摘要失效。/)
  assert.match(first.text, /第三段原文：播出完成才推进位置。/)
  assert.match(first.text, /不要因为看得到后续内容就提前讲/)
})

test('讲解中明确说“直接开始下一段”由桌面端跳段，不把命令当成普通聊天发给模型', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('换段独立讲解', 'document.presentation.start', { documentPath })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  finishSentence()
  await answer(await chatAt(0), '第一段讲解。')
  assert.ok(playing)
  assert.equal(chats.length, 1)
  const moved = await prompt('直接开始下一段吧', true)
  assert.equal(moved.ok, true, moved.error)
  assert.match(String(moved.reply ?? ''), /从第 2 段/)
  const second = await chatAt(1)
  assert.match(second.text, /第 2 段/)
  assert.ok(!chats.some(chat => chat.text.includes('直接开始下一段吧')), '换段命令不能被当成普通聊天交给模型')
})

test('Markdown 讲解打开包含完整原文的阅读窗口，逐段讲解时同步定位', async () => {
  const file = path.join(authorized, '讲解跟随.md')
  const content = '# 第一节\n第一节内容。\n\n# 第二节\n第二节内容。\n```\n代码原文\n```\n'
  writeFileSync(file, content, 'utf8')
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('讲解 Markdown', 'document.presentation.start', { documentPath: file })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(readingViews.at(-1)?.format, 'markdown')
  assert.equal(readingViews.at(-1)?.content, content)
  finishSentence()
  await answer(await chatAt(0), '第一节讲解。')
  assert.deepEqual(readingViews.at(-1)?.sections, [0, 0])
  finishSentence()
  await answer(await chatAt(1), '第二节讲解。')
  assert.deepEqual(readingViews.at(-1)?.sections, [0, 0, 1])
  finishSentence()
})

test('独立讲解的插话可交接听写、识别并发送，回答结束后等待明确指令才续讲', async () => {
  const wiring = meetingAudioWiring()
  try {
    confirmMeetingPresentation = async () => ({ response: 0 })
    fakeMeetingTranscription = true
    await nextTurn()
    assert.equal((await independentCommand('插话独立讲解', 'document.presentation.start', { documentPath })).ok, true)
    for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    assert.equal(playbackMode?.(), 'renderer')
    await wiring.play()
    for (let i = 0; i < 40; i++) wiring.pump(0.01)
    for (let i = 0; i < 12 && wiring.handovers.length === 0; i++) wiring.pump(0.1)
    assert.equal(wiring.handovers.length, 1)
    const granted = await beginAsr({ bargeIn: true })
    assert.equal(granted.ok, true, granted.error)
    assert.ok(granted.requestId, 'asr-begin 必须返回本次听写 requestId')
    // 口令门禁：讲解中也要先听到"停一下/等一下"这类明确口令才停下并进入提问窗口；
    // 旁人低声讨论不会被当成提问（产品要求：一边播报一边提问不符合人的交互）。
    assert.equal(granted.direct, false)
    assert.ok((wiring.handovers[0]()?.frames.length ?? 0) > 0)
    // 检出人声本身不停讲解；识别出“停一下”后才停这一句。
    assert.equal(narrator.isSpeaking(), true, '还没听到口令时讲解应继续')
    send('speech-stop', true)
    await nextTurn()
    await new Promise(resolve => setTimeout(resolve, 1500))
    assert.equal(narrator.isSpeaking(), false, '识别过程中不能抢先续讲')
    fakeAsrText = '停一下，这段的转写是怎么做的？'
    const recognized = await transcribeAsr(granted.requestId!, Buffer.from('隔离音频').toString('base64'))
    assert.equal(recognized.ok, true, recognized.error)
    // 渲染层把口令剥掉后再发问；这里模拟它交给会话的那一句。
    const asking = prompt('这段的转写是怎么做的？', true)
    const question = await chatAt(0)
    assert.ok(question.text.includes('这段的转写是怎么做的？'), '口令后的问题随文档上下文交给讲解会话')
    assert.ok(!question.text.includes('停一下'), '口令本身不能当成提问发出去')
    await answer(question, '隔离回答。')
    assert.equal((await asking).ok, true)
    const beforeAnswer = narrator.requests.length
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
    try {
      assert.equal(finishSentence(), '隔离回答。')
      assertQaWaiting('隔离回答。')
      assert.equal(narrator.requests.length, beforeAnswer + 1, '反问已播，短时间静默后续讲')
      const captured = await beginAsr({ bargeIn: true, documentSessionId: outline().sessionId })
      assert.ok(captured.ok && captured.requestId)
      send('doc-followup-speech', outline().sessionId, captured.requestId)
      mock.timers.tick(5_000)
      assert.equal(chats.length, 1, '已开口时不能打断正在转写的问题')
      await transcribeAsr(captured.requestId)
      mock.timers.tick(5_250)
      assert.equal(sent<{ maxWaitMs: number }>('doc-followup-listen').at(-1)?.maxWaitMs, 0)
    } finally { mock.timers.reset() }
    await answer(await chatAt(1), '继续原来的文档。')
    assert.ok(playing, '没人再问时自动恢复')
  } finally { wiring.dispose(); fakeAsrText = '测试会议转写' }
})

test('播放中暂停再继续只控制讲解，迟到的旧讲解结果不能复活', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('开始可暂停讲解', 'document.presentation.start', { documentPath })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  finishSentence()
  const old = await chatAt(0)
  const paused = await independentCommand('暂停进行中讲解', 'document.presentation.control', { action: 'pause' })
  assert.equal((paused.result as { state: string }).state, 'paused')
  assert.equal(old.signal?.aborted, true)
  await answer(old, '迟到的旧讲解。')
  assert.equal(playing, null)
  assert.equal((await independentCommand('继续暂停的讲解', 'document.presentation.control', { action: 'resume' })).ok, true)
  const fresh = await chatAt(1)
  await answer(fresh, '重新讲解。')
  assert.ok(playing)
  const state = await independentCommand('查询继续的讲解', 'document.presentation.control', { action: 'status' })
  assert.equal((state.result as { state: string }).state, 'presenting')
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('语音会话调用停止讲解时，不得取消正在发出该指令的语音会话', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  assert.equal((await independentCommand('开始语音控制讲解', 'document.presentation.start', { documentPath })).ok, true)
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  const asking = prompt('请停止文档讲解并告诉我录音状态', true)
  const active = await chatAt(0)
  try {
    assert.equal(active.signal?.aborted, false)
    const stopped = await independentCommand('语音工具停止讲解', 'document.presentation.control', { action: 'stop' })
    assert.equal(stopped.ok, true)
    assert.equal(active.signal?.aborted, false, '不能取消发起工具调用的语音回复')
    active.resolve({ ok: true, reply: '讲解已停止。' })
    assert.equal((await asking).ok, true)
    assert.ok(playing, '语音回复应继续播出')
    finishSentence()
  } finally {
    active.resolve({ ok: false, error: '测试收尾' })
    await asking
  }
})

test('桌面开会命令必须匹配本次请求和原始参数，取消后迟到的开始不能开录', async () => {
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id: '开会请求甲', command: 'meeting.start', payload: { name: '指定会议', sources: 'mic+loopback', retentionDays: 30 }, expiresAt: Date.now() + 10_000,
  } })
  await nextTurn()
  const command = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
  try {
    assert.equal(command.requestId, '开会请求甲')
    assert.equal((await invoke<{ ok: boolean }>('meeting-start', command.consent, '伪造请求')).ok, false)
    assert.equal((await invoke<{ ok: boolean }>('meeting-start', { ...command.consent, name: '替换会议' }, command.requestId)).ok, false)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
    bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: command.requestId } })
    await nextTurn()
    assert.equal((await invoke<{ ok: boolean }>('meeting-start', command.consent, command.requestId)).ok, false)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  } finally {
    bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: command.requestId } })
    const state = await invoke<{ meetingId: string | null }>('meeting-state')
    if (state.meetingId) await finishAudioMeeting(state.meetingId)
  }
})

test('桌面命令领取失败或领取期间取消，不能开确认窗口或触发录音', async () => {
  claimDesktopCommand = async () => ({ status: 409, body: { claimed: false } })
  const command = (id: string) => bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id, command: 'meeting.presentation.start', payload: { name: '不能开录', documentPath }, expiresAt: Date.now() + 10_000,
  } })
  command('领取失败')
  await nextTurn(); await nextTurn()
  assert.equal(meetingPresentationDialogs.length, 0)
  assert.equal(sent('meeting-command').length, 0)
  const waiting = deferred<{ status: number; body: unknown }>()
  claimDesktopCommand = () => waiting.promise
  command('领取中取消')
  await nextTurn()
  bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '领取中取消' } })
  waiting.resolve({ status: 200, body: { claimed: true } })
  await nextTurn(); await nextTurn()
  assert.equal(meetingPresentationDialogs.length, 0)
  assert.equal(sent('meeting-command').length, 0)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('桌面开会只有两轨真实落块才回成功；等就绪时取消会请求停录且不续做', async () => {
  let cleanupId = ''
  try {
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id: '双轨开会', command: 'meeting.start', payload: { name: '双轨会议' }, expiresAt: Date.now() + 10_000,
  } })
  await nextTurn()
  const command = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
  const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', command.consent, command.requestId)
  assert.equal(started.ok, true)
  cleanupId = started.meetingId
  const pcm = Buffer.alloc(1600, 3).toString('base64')
  for (const track of ['mic', 'loopback']) {
    assert.equal((await invoke<{ ok: boolean }>('meeting-chunk', started.meetingId, pcm,
      { track, seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })).ok, true)
  }
  for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === command.requestId); i++) await new Promise(resolve => setTimeout(resolve, 25))
  const reply = desktopReplies.find(item => item.id === command.requestId)
  assert.equal(reply?.ok, true)
  assert.deepEqual((reply?.result as { recorded: string[] }).recorded, ['mic', 'loopback'])
  await finishAudioMeeting(started.meetingId)
  cleanupId = ''

  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id: '取消中开会', command: 'meeting.start', payload: { name: '待取消会议' }, expiresAt: Date.now() + 10_000,
  } })
  await nextTurn()
  const second = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
  const running = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', second.consent, second.requestId)
  assert.equal(running.ok, true)
  cleanupId = running.meetingId
  bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: second.requestId } })
  await nextTurn()
  assert.equal((await invoke<{ stopping: boolean }>('meeting-state')).stopping, true)
  assert.equal(desktopReplies.some(item => item.id === second.requestId && item.ok), false)
  await finishAudioMeeting(running.meetingId)
  cleanupId = ''
  } finally { if (cleanupId) await finishAudioMeeting(cleanupId) }
})

test('会议讲解须本人原生确认；拒绝或确认时文档已变化均不开录', async () => {
  confirmMeetingPresentation = async () => ({ response: 1 })
  const command = (id: string) => bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id, command: 'meeting.presentation.start', payload: { name: '讲解会议', documentPath }, expiresAt: Date.now() + 10_000,
  } })
  command('拒绝讲解')
  for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '拒绝讲解'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(desktopReplies.find(item => item.id === '拒绝讲解')?.ok, false)
  assert.equal(meetingPresentationDialogs.length, 1)
  assert.match(JSON.stringify(meetingPresentationDialogs[0]), /麦克风|录音/u)
  assert.equal(sent('meeting-command').length, 0)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  const pending = deferred<{ response: number }>()
  confirmMeetingPresentation = () => pending.promise
  command('文档变化')
  for (let i = 0; i < 50 && meetingPresentationDialogs.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
  writeFileSync(documentPath, '确认期间文档已变化', 'utf8')
  pending.resolve({ response: 0 })
  for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '文档变化'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(desktopReplies.find(item => item.id === '文档变化')?.ok, false)
  assert.equal(sent('meeting-command').length, 0)
})

test('会议讲解文档段数超过安全上限时先要求拆分，不打开录音或大量模型请求', async () => {
  writeFileSync(documentPath, Array.from({ length: 101 }, (_, index) => `测试段落 ${index + 1}。`).join('\n\n'), 'utf8')
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '段落过多', command: 'meeting.presentation.start',
    payload: { name: '大文档会议', documentPath }, expiresAt: Date.now() + 10_000 } })
  try {
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '段落过多'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const reply = desktopReplies.find(item => item.id === '段落过多')
    assert.equal(reply?.ok, false)
    assert.match(reply?.error ?? '', /100|拆分/u)
    assert.equal(meetingPresentationDialogs.length, 0)
    assert.equal(sent('meeting-command').length, 0)
    assert.equal(chats.length, 0)
  } finally { bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '段落过多' } }) }
})

test('会议讲解取消发生在确认窗口时，迟到同意不能开启录音', async () => {
  const pending = deferred<{ response: number }>()
  confirmMeetingPresentation = () => pending.promise
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '确认中取消', command: 'meeting.presentation.start',
    payload: { name: '取消会议', documentPath }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 50 && meetingPresentationDialogs.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(meetingPresentationDialogs.length, 1)
  bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '确认中取消' } })
  pending.resolve({ response: 0 })
  await nextTurn()
  await nextTurn()
  assert.equal(sent('meeting-command').length, 0)
  assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
})

test('双轨就绪才开始实际讲解，播完等待选择且不自动停录或外发', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  let meetingId = ''
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '会议讲解链', command: 'meeting.presentation.start',
      payload: { name: '授权讲解会', documentPath }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
    const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
    assert.equal(started.ok, true)
    meetingId = started.meetingId
    const pcm = Buffer.alloc(1600, 3).toString('base64')
    const push = (track: string) => invoke<{ ok: boolean }>('meeting-chunk', meetingId, pcm,
      { track, seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    assert.equal((await push('mic')).ok, true)
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(desktopReplies.some(item => item.id === request.requestId), false)
    assert.equal(narrator.requests.length, 0)
    assert.equal((await push('loopback')).ok, true)
    for (let i = 0; i < 60 && (desktopReplies.every(item => item.id !== request.requestId) || !playing); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const reply = desktopReplies.find(item => item.id === request.requestId)
    assert.equal(reply?.ok, true)
    assert.equal((reply?.result as { state: string }).state, 'waiting-to-present')
    assert.ok(playing, '开场白必须进入真实播放器替身')
    finishSentence()
    for (let index = 0; index < paragraphs.length; index++) {
      await answer(await chatAt(index), `这是第 ${index + 1} 段的讲解。`)
      finishSentence()
    }
    await nextTurn()
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查讲解状态', command: 'meeting.presentation.status', payload: {}, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查讲解状态'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const status = desktopReplies.find(item => item.id === '查讲解状态')?.result as { state: string; completed: number[] }
    assert.equal(status.state, 'completed')
    assert.deepEqual(status.completed, [0, 1, 2])
    const { MeetingStore } = await import('../src/main/meeting-store.ts')
    const persisted = new MeetingStore(path.join(sandbox, 'electron-userData'), { keyProvider: () => ({ status: 'ok', key: Buffer.alloc(32, 9) }) })
    try {
      const saved = persisted.getMeetingPresentation((reply!.result as { presentationId: string }).presentationId)
      assert.equal(saved?.state, 'completed')
      assert.deepEqual(saved?.completed, [0, 1, 2])
      assert.ok((saved?.revision ?? 0) >= 6, '逐段播放回执必须先持久化')
    } finally { persisted.close() }
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    assert.match(sent<string>('doc-notice').at(-1)!, /选择|讨论|停录/u)
    assert.equal(sent('meeting-stopping').length, 0)
  } finally { if (meetingId) await finishAudioMeeting(meetingId) }
})

test('会议讲解状态无法登记时不开麦，不把未持久化的步骤当作成功', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  const db = new DatabaseSync(path.join(sandbox, 'electron-userData', 'meetings.sqlite'))
  db.exec(`CREATE TRIGGER fail_presentation_insert BEFORE INSERT ON meeting_presentations
    BEGIN SELECT RAISE(ABORT, '模拟步骤存储失败'); END;`)
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '步骤落盘失败', command: 'meeting.presentation.start',
      payload: { name: '状态失败会', documentPath }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '步骤落盘失败'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const reply = desktopReplies.find(item => item.id === '步骤落盘失败')
    assert.equal(reply?.ok, false)
    assert.match(reply?.error ?? '', /保存|存储/u)
    assert.equal(sent('meeting-command').length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, false)
  } finally { db.exec('DROP TRIGGER fail_presentation_insert'); db.close() }
})

test('双轨就绪后会话仍忙时不抢播；用户取消后即使恢复空闲也不再开讲', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  let meetingId = ''
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '忙时讲解', command: 'meeting.presentation.start',
      payload: { name: '忙时会议', documentPath }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
    const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
    assert.ok(started.ok)
    meetingId = started.meetingId
    const pcm = Buffer.alloc(1600, 3).toString('base64')
    for (const track of ['mic', 'loopback']) await invoke('meeting-chunk', meetingId, pcm,
      { track, seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    for (let i = 0; i < 40 && !desktopReplies.some(item => item.id === request.requestId); i++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(desktopReplies.find(item => item.id === request.requestId)?.ok, true)
    assert.equal(narrator.requests.length, 0)
    assert.equal((await invoke<{ ok: boolean }>('session-command', { kind: 'cancel', bindingId: session.bindingId, scope: 'mute' })).ok, true)
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await nextTurn()
    assert.equal(narrator.requests.length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true, '取消讲解不暗中声称停录')
  } finally { if (meetingId) await finishAudioMeeting(meetingId) }
})

test('等待开讲时静音只暂停，明确继续后重新核验双轨和文档', async () => {
  const prepared = await prepareMeetingPresentation('准备等待暂停')
  try {
    assert.equal((await invoke<{ ok: boolean }>('session-command', { kind: 'cancel', bindingId: session.bindingId, scope: 'mute' })).ok, true)
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await nextTurn()
    assert.equal(narrator.requests.length, 0)
    assert.equal((await prompt('继续讲解', true)).ok, true)
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing, '本人明确继续后才允许开讲')
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('发起会议的语音会话失败时，即使双轨已就绪也不自动开讲', async () => {
  const request = prompt('先开一场会议，然后讲讲讲解样本', true)
  const chat = await chatAt(0)
  const prepared = await prepareMeetingPresentation('发起会话失败')
  try {
    assert.equal(narrator.requests.length, 0)
    chat.resolve({ ok: false, error: '模拟会话失败' })
    assert.equal((await request).ok, false)
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await nextTurn()
    assert.equal(narrator.requests.length, 0)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查发起失败', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查发起失败'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查发起失败')?.result as { state: string }).state, 'failed')
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('明确结束会议后等待双轨冲刷与转写，打开待本人审阅的纪要而不自动外发', async () => {
  confirmMeetingPresentation = async () => ({ response: 0 })
  fakeMeetingTranscription = true
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  let meetingId = ''
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '待结束会议', command: 'meeting.presentation.start',
      payload: { name: '可结束会议', documentPath }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
    const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
    assert.ok(started.ok)
    meetingId = started.meetingId
    const pcm = Buffer.alloc(1600, 3).toString('base64')
    for (const track of ['mic', 'loopback']) await invoke('meeting-chunk', meetingId, pcm,
      { track, seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
    for (let i = 0; i < 40 && !desktopReplies.some(item => item.id === request.requestId); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const presentationId = (desktopReplies.find(item => item.id === request.requestId)?.result as { presentationId: string }).presentationId
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '结束并转写', command: 'meeting.presentation.finish',
      payload: { presentationId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-stopping').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(sent('meeting-stopping').length, 1)
    const flush = await invoke<{ ok: boolean }>('meeting-flush-done', meetingId, { tracks: {
      mic: { sent: 0, acknowledged: 0 }, loopback: { sent: 0, acknowledged: 0 },
    }, errors: [] })
    assert.equal(flush.ok, true)
    for (let i = 0; i < 80 && !desktopReplies.some(item => item.id === '结束并转写'); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const result = desktopReplies.find(item => item.id === '结束并转写')
    assert.equal(result?.ok, true, result?.error)
    assert.equal((result?.result as { state: string }).state, 'awaiting-review')
    assert.equal((result?.result as { lectureOutcome: string }).lectureOutcome, 'interrupted', '未曾开讲不能冒充已完成讲解')
    assert.match(String(meetingPresentationDialogs.at(-1)?.detail), /讲解.*未完整/u)
    const minutes = await invoke<{ minutes?: { state: string; content: string } }>('meeting-minutes', meetingId)
    assert.equal(minutes.minutes?.state, 'draft')
    assert.match(minutes.minutes?.content ?? '', /测试会议转写/u)
    assert.equal(sent('meeting-command').length, 1, '未启动新会议或外发步骤')
  } finally { if (meetingId) await finishAudioMeeting(meetingId) }
})

async function prepareMeetingPresentation(id: string, selectedPath = documentPath): Promise<{ meetingId: string; presentationId: string }> {
  confirmMeetingPresentation = async () => ({ response: 0 })
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'running' } })
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'meeting.presentation.start',
    payload: { name: '隔离会议', documentPath: selectedPath }, expiresAt: Date.now() + 10_000 } })
  for (let i = 0; i < 50 && sent('meeting-command').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const request = sent<{ requestId: string; consent: typeof meetingConsent }>('meeting-command').at(-1)!
  const started = await invoke<{ ok: boolean; meetingId: string }>('meeting-start', request.consent, request.requestId)
  assert.ok(started.ok)
  const pcm = Buffer.alloc(1600, 3).toString('base64')
  for (const track of ['mic', 'loopback']) await invoke('meeting-chunk', started.meetingId, pcm,
    { track, seq: 0, startMs: 0, sampleRate: 16_000, frames: 800 })
  for (let i = 0; i < 40 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 25))
  const reply = desktopReplies.find(item => item.id === id)
  assert.equal(reply?.ok, true)
  return { meetingId: started.meetingId, presentationId: (reply!.result as { presentationId: string }).presentationId }
}

test('停录冲刷不完整时不把转写或纪要当作完成', async () => {
  const prepared = await prepareMeetingPresentation('准备部分录音')
  try {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '部分停录', command: 'meeting.presentation.finish',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-stopping').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const flushed = await invoke<{ ok: boolean }>('meeting-flush-done', prepared.meetingId, { tracks: {
      mic: { sent: 0, acknowledged: 0 }, loopback: { sent: 0, acknowledged: null },
    }, errors: ['回环块未确认'] })
    assert.equal(flushed.ok, false)
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '部分停录'); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const reply = desktopReplies.find(item => item.id === '部分停录')
    assert.equal(reply?.ok, false)
    assert.match(reply?.error ?? '', /不完整|未知/u)
    assert.equal(narrator.requests.length, 0)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('已不完整停录的会议再次请求结束时仍标失败，不残留伪造的停止中状态', async () => {
  const prepared = await prepareMeetingPresentation('准备旧不完整会议')
  try {
    assert.equal((await invoke<{ ok: boolean }>('meeting-stop', prepared.meetingId)).ok, true)
    assert.equal((await invoke<{ ok: boolean }>('meeting-flush-done', prepared.meetingId, { tracks: {
      mic: { sent: 0, acknowledged: 0 }, loopback: { sent: 0, acknowledged: null },
    }, errors: ['回环不完整'] })).ok, false)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '再次结束不完整', command: 'meeting.presentation.finish',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === '再次结束不完整'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(desktopReplies.find(item => item.id === '再次结束不完整')?.ok, false)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查不完整会议', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查不完整会议'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查不完整会议')?.result as { state: string }).state, 'failed')
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('停止确认窗口中取消后，即使迟到同意也不停止录音或开始讲解', async () => {
  const prepared = await prepareMeetingPresentation('准备取消停录')
  try {
    const pending = deferred<{ response: number }>()
    confirmMeetingPresentation = () => pending.promise
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '取消停录确认', command: 'meeting.presentation.finish',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && meetingPresentationDialogs.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(meetingPresentationDialogs.length, 2)
    bridgeCallbacks.onEvent?.({ type: 'desktop/cancel', payload: { id: '取消停录确认' } })
    pending.resolve({ response: 0 })
    await nextTurn(); await nextTurn()
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    await nextTurn()
    assert.equal(sent('meeting-stopping').length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    assert.equal(narrator.requests.length, 0)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('双轨就绪后文档变化使讲解失效，不使用旧批准悄悄开始', async () => {
  const prepared = await prepareMeetingPresentation('准备文档变更')
  try {
    writeFileSync(documentPath, '在双轨就绪后被修改', 'utf8')
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 30 && sent('doc-notice').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(narrator.requests.length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查文档变更', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查文档变更'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查文档变更')?.result as { state: string }).state, 'failed')
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('会议讲解中被评委要求“直接开始下一段”时，桌面端跳段且录音不中断', async () => {
  const prepared = await prepareMeetingPresentation('准备换段会议')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), explanation)
    assert.equal(finishSentence(), '先说明授权范围。')
    send('barge-in-detected')
    await nextTurn()
    const before = chats.length
    const moved = await prompt('直接开始下一段吧', true)
    assert.equal(moved.ok, true, moved.error)
    assert.match(String(moved.reply ?? ''), /从第 2 段/)
    const second = await chatAt(before)
    assert.match(second.text, /第 2 段/)
    assert.ok(!chats.some(chat => chat.text.includes('直接开始下一段吧')), '换段命令不能被交给模型')
    assert.match(second.text, /整份文档全文（短文档，共 3 段，一次给全）/)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    await answer(second, '这是第二段的讲解。')
    finishSentence()
    await answer(await chatAt(before + 1), '这是第三段的讲解。')
    finishSentence()
    await nextTurn()
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查换段讲解', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查换段讲解'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const status = desktopReplies.find(item => item.id === '查换段讲解')?.result as { state: string; completed: number[] }
    assert.equal(status.state, 'completed')
    assert.deepEqual(status.completed, [1, 2], '被跳过的第一段不能冒充已讲完')
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('会议讲解中插话先停播，回答结束后保留问答框，明确继续才从未播完的原句续讲', async () => {
  const prepared = await prepareMeetingPresentation('准备插话会议')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), explanation)
    assert.equal(finishSentence(), '先说明授权范围。')
    send('barge-in-detected')
    await nextTurn()
    assert.equal(narrator.isSpeaking(), true, '只检出人声不能停讲解')
    // 识别出“停一下”后停这一句；回答结束后保留问答框并等追问/明确指令。
    send('speech-stop', true)
    await nextTurn()
    assert.equal(narrator.isSpeaking(), false)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
    const asking = prompt('这个目录为什么只读？', true)
    await answer(await chatAt(1), '只读可以避免误改原件。')
    assert.equal((await asking).ok, true)
    const beforeAnswer = narrator.requests.length
    assert.equal(finishSentence(), '只读可以避免误改原件。')
    assertQaWaiting('只读可以避免误改原件。')
    assert.equal(narrator.requests.length, beforeAnswer + 1, '只反问，尚未续讲')
    const grants = await invoke<AudioGrantsPayload>('audio-sync')
    assert.equal(grants.bargeIn, false, '回答结束后归还讲解收音授权')
    assert.equal(grants.meetingId, prepared.meetingId, '讲解收音和独立会议录音分开')
    assert.equal((await prompt('继续讲解', true)).ok, true)
    await until(() => narrator.requests.at(-1)?.fromIndex === 1, '明确继续后从原句恢复')
    assert.equal(narrator.requests.at(-1)?.fromIndex, 1, '只能从尚未完整播完的句子继续')
    assert.equal(finishSentence(), '再解释目录边界。')
    assert.equal(finishSentence(), '最后补充撤销方式。')
    await answer(await chatAt(2), '这是第二段的讲解。')
    finishSentence()
    await answer(await chatAt(3), '这是第三段的讲解。')
    finishSentence()
    await nextTurn()
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查插话讲解', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查插话讲解'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const status = desktopReplies.find(item => item.id === '查插话讲解')?.result as { state: string; completed: number[] }
    assert.equal(status.state, 'completed')
    assert.deepEqual(status.completed, [0, 1, 2])
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('会议插话回答失败后不自动续讲，录音状态仍需本人核查', async () => {
  const prepared = await prepareMeetingPresentation('准备失败插话')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), explanation)
    finishSentence()
    send('barge-in-detected')
    await nextTurn()
    const request = prompt('这个问题怎么理解？', true)
    const question = await chatAt(1)
    question.resolve({ ok: false, error: '模拟回答失败' })
    assert.equal((await request).ok, false)
    await new Promise(resolve => setTimeout(resolve, 1500))
    assert.equal(playing, null)
    assert.equal(chats.length, 2)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查失败插话', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查失败插话'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查失败插话')?.result as { state: string }).state, 'failed')
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('会议讲解明确暂停只保留位置，继续时从未播完的句子恢复', async () => {
  const prepared = await prepareMeetingPresentation('准备暂停讲解')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), explanation)
    assert.equal(finishSentence(), '先说明授权范围。')
    assert.equal((await prompt('暂停讲解')).ok, true)
    assert.equal(playing, null)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查暂停讲解', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查暂停讲解'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查暂停讲解')?.result as { state: string }).state, 'paused')
    assert.equal((await prompt('继续讲解', true)).ok, true)
    assert.equal(narrator.requests.at(-1)?.fromIndex, 1)
    assert.equal(finishSentence(), '再解释目录边界。')
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('会议讲解中途文档被改或授权撤销，下一段不得使用旧批准继续', async () => {
  const prepared = await prepareMeetingPresentation('准备中途改稿')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), '这是第一段的讲解。')
    writeFileSync(documentPath, '讲解中修改后的内容', 'utf8')
    finishSentence()
    for (let i = 0; i < 30 && !sent<string>('doc-notice').some(message => /变化|授权/u.test(message)); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(chats.length, 1, '变更后不得请求下一段')
    assert.equal(playing, null)
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查中途改稿', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查中途改稿'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((desktopReplies.find(item => item.id === '查中途改稿')?.result as { state: string }).state, 'failed')
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('等待模型讲解时文档发生变化，迟到回答不得播放', async () => {
  const prepared = await prepareMeetingPresentation('准备迟到讲解')
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    const pending = await chatAt(0)
    writeFileSync(documentPath, '模型回复期间修改后的文档', 'utf8')
    await answer(pending, '不该播放的旧回答。')
    for (let i = 0; i < 30 && !sent<string>('doc-notice').some(message => /变化|授权/u.test(message)); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(playing, null)
    assert.equal(narrator.requests.filter(item => item.utteranceId.startsWith('doc:')).length, 0)
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('播放进度落盘失败时停止推进，不能再请求下一段或声称讲完', async () => {
  const prepared = await prepareMeetingPresentation('准备进度失败')
  const db = new DatabaseSync(path.join(sandbox, 'electron-userData', 'meetings.sqlite'))
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), '这是第一段的讲解。')
    db.exec(`CREATE TRIGGER fail_presentation_update BEFORE UPDATE ON meeting_presentations
      BEGIN SELECT RAISE(ABORT, '模拟进度落盘失败'); END;`)
    finishSentence()
    await nextTurn()
    assert.equal(chats.length, 1)
    assert.equal(playing, null)
    assert.ok(sent<string>('doc-notice').some(message => /状态.*保存|状态.*失败/u.test(message)))
    assert.equal((await invoke<{ recording: boolean }>('meeting-state')).recording, true)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_presentation_update')
    db.close()
    await finishAudioMeeting(prepared.meetingId)
  }
})

test('代码或无法提取的文档段落不会冒充整份讲完，状态和提示标明部分完成', async () => {
  const file = path.join(authorized, '部分可讲.md')
  writeFileSync(file, '# 正文\n可讲解的文字。\n\n## 代码\n```js\nconsole.log(1)\n```\n', 'utf8')
  const prepared = await prepareMeetingPresentation('准备部分讲解', file)
  try {
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    await answer(await chatAt(0), '这是可提取文字的讲解。')
    finishSentence()
    for (let i = 0; i < 30 && !sent<string>('doc-notice').some(message => /部分|未讲/u.test(message)); i++) await new Promise(resolve => setTimeout(resolve, 10))
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '查部分讲解', command: 'meeting.presentation.status',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '查部分讲解'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const status = desktopReplies.find(item => item.id === '查部分讲解')?.result as { state: string; completed: number[] }
    assert.equal(status.state, 'partial')
    assert.deepEqual(status.completed, [0])
    assert.ok(sent<string>('doc-notice').some(message => /部分|未讲/u.test(message)))
  } finally { await finishAudioMeeting(prepared.meetingId); rmSync(file, { force: true }) }
})

test('TTS 合成失败后本轮立即收掉，后续讲解委派不被挡', async () => {
  const sending = prompt('你好，介绍一下你自己', true)
  const chat = await chatAt(0)
  chat.resolve({ ok: true, reply: '先说明授权范围。' })
  await nextTurn()
  // 合成 worker 报错：真实链路里 Narrator.fail 会调 onError，这里直接喂错误事件。
  deliver({ ok: false, error: '模拟合成失败' })
  await nextTurn()
  await sending
  // 失败前这一轮若没被收掉，spokenRound 永远非空，下面的委派会被闸门挡死。
  const result = await invoke('doc-explain', documentPath, 0, false)
  assert.equal(result.ok, true, result.error)
  await prompt('结束讲解')
})

test('隔离黄金链：双轨讲解、停录转写、本人确认文件、审批发信和企微提醒逐步衔接', async () => {
  fakeMeetingTranscription = true
  const prepared = await prepareMeetingPresentation('完整模拟会议')
  const home = mkdtempSync(path.join(sandbox, 'golden-chain-'))
  let disposeTools: (() => void) | undefined
  let runtime: import('../../dsh-personal-assistant/src/task-runtime.ts').CompanionTaskRuntime | undefined
  let team: import('../../dsh-personal-assistant/src/team-domain.ts').TeamStore | undefined
  try {
    // 假人声是 [0, 50]ms。助理区间会外扩 200ms，须先隔开，否则时序不同会把整条假人声裁掉。
    await new Promise(resolve => setTimeout(resolve, 275))
    const recording = await invoke<{ live: { captions: Array<{ track: string; status: string }> } | null }>('meeting-state')
    assert.deepEqual(recording.live?.captions.filter(item => item.status === 'ok').map(item => item.track).sort(), ['loopback', 'mic'])
    bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, status: 'idle' } })
    for (let i = 0; i < 50 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    finishSentence()
    for (let index = 0; index < paragraphs.length; index++) {
      await answer(await chatAt(index), `这是第 ${index + 1} 段的讲解。`)
      finishSentence()
    }
    await nextTurn()
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '黄金链停录', command: 'meeting.presentation.finish',
      payload: { presentationId: prepared.presentationId }, expiresAt: Date.now() + 10_000 } })
    for (let i = 0; i < 50 && sent('meeting-stopping').length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal((await invoke<{ ok: boolean }>('meeting-flush-done', prepared.meetingId, { tracks: {
      mic: { sent: 0, acknowledged: 0 }, loopback: { sent: 0, acknowledged: 0 },
    }, errors: [] })).ok, true)
    for (let i = 0; i < 80 && !desktopReplies.some(item => item.id === '黄金链停录'); i++) await new Promise(resolve => setTimeout(resolve, 25))
    const stopped = desktopReplies.find(item => item.id === '黄金链停录')
    assert.equal(stopped?.ok, true, stopped?.error)
    assert.equal((stopped?.result as { lectureOutcome: string }).lectureOutcome, 'completed')
    const preview = await invoke<{ ok: boolean; revision: number; minutes: { digest: string; content: string; state: string } }>('meeting-minutes', prepared.meetingId)
    assert.equal(preview.minutes.state, 'draft')
    assert.equal((await invoke<{ ok: boolean }>('meeting-minutes-confirm', prepared.meetingId, preview.minutes.digest)).ok, true)
    const exported = await invoke<{ ok: boolean; artifact?: { id: string; path: string; digest: string } }>('meeting-minutes', prepared.meetingId,
      { action: 'save-file', digest: preview.minutes.digest, revision: preview.revision })
    assert.ok(exported.ok && exported.artifact)
    const fileContent = readFileSync(exported.artifact!.path, 'utf8')
    assert.equal(fileContent, preview.minutes.content)

    mkdirSync(path.join(home, 'personal-assistant'))
    writeFileSync(path.join(home, 'personal-assistant', 'mail.json'), JSON.stringify({ host: 'smtp.example.com', port: 465,
      secure: true, user: 'sender@example.com', from: 'sender@example.com' }))
    const [{ TeamStore }, { ApprovalService }, { AssistantApprovalService }, { CompanionTaskRuntime }, { registerMeetingMailTools }] = await Promise.all([
      import('../../dsh-personal-assistant/src/team-domain.ts'), import('../../dsh-personal-assistant/src/approval.ts'),
      import('../../dsh-personal-assistant/src/assistant-approval.ts'), import('../../dsh-personal-assistant/src/task-runtime.ts'),
      import('../../dsh-personal-assistant/src/meeting-mail.ts'),
    ])
    team = new TeamStore(path.join(home, 'team.sqlite'))
    let clock = 1_800_000_000_000
    const now = () => clock
    const approval = new AssistantApprovalService({ epoch: 'golden-epoch', ttlMs: 60_000, now })
    runtime = new CompanionTaskRuntime(team, new ApprovalService(team, { ttlMs: 60_000, runtimeEpoch: 'golden-epoch' }),
      { epoch: 'golden-epoch', now, acceptsRecipient: (channel, recipient) => channel === 'wecom' && recipient === 'wecom:single:主人' })
    const bot = 'a'.repeat(64)
    runtime.setChannelAccountKey(() => bot)
    const tools = new Map<string, { execute(args: unknown, exec: { signal: AbortSignal }): Promise<string> }>()
    const sentMail: Array<{ text: string; to: string[] }> = []
    let nextCommand = 0
    const pluginBridge = {
      submitAssistant: (submission: import('../../dsh-personal-assistant/src/assistant-approval.ts').AssistantSubmission) => approval.submit(submission),
      requestDesktopCommand: async (command: string, payload: unknown) => {
        const id = `黄金链交接-${++nextCommand}`
        bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command, payload, expiresAt: Date.now() + 10_000 } })
        for (let i = 0; i < 100 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
        const reply = desktopReplies.find(item => item.id === id)
        if (!reply?.ok) throw new Error(reply?.error ?? '桌面交接没有回执')
        return reply.result
      },
    }
    disposeTools = registerMeetingMailTools({ tools: { register: (value: any) => { tools.set(value.name, value); return () => {} } } },
      { home, bridge: pluginBridge as never, store: team, epoch: 'golden-epoch', now, log: () => {},
        readSecret: async () => '隔离口令', send: async (_config, _secret, draft) => { sentMail.push(draft); return { messageId: '隔离邮件', accepted: draft.to, rejected: [] } },
        wecomBinding: recipient => recipient === 'wecom:single:主人' ? { accountKey: bot, botId: '隔离机器人' } : null,
        wecomRecipients: () => ['wecom:single:主人'], reminderInterval: () => 60,
        ensureReminder: intentId => runtime!.ensureMeetingMailReminder(intentId) })
    const exec = { signal: new AbortController().signal }
    const listed = JSON.parse(await tools.get('personal_assistant_meeting_artifacts')!.execute({ meetingId: prepared.meetingId }, exec))
    assert.equal(listed.artifacts[0].id, exported.artifact!.id)
    const proposed = JSON.parse(await tools.get('personal_assistant_send_meeting_minutes')!.execute({ artifactId: exported.artifact!.id,
      to: 'test@example.com', subject: '隔离会议纪要' }, exec))
    assert.equal(proposed.pending, true)
    assert.equal(sentMail.length, 0)
    const decided = await approval.decide(proposed.proposalId, 'approve', 'golden-epoch', approval.approvalCapabilityToken)
    assert.equal(decided.ok, true)
    assert.equal(sentMail.length, 1)
    assert.equal(sentMail[0]!.text, fileContent)
    assert.equal(team.getMailSendIntent(proposed.intentId)?.state, 'accepted')
    clock += 119_999
    ;(runtime as unknown as { tick(): void }).tick()
    assert.equal(runtime.listChannelDeliveries('wecom').length, 0)
    clock++
    ;(runtime as unknown as { tick(): void }).tick()
    const [delivery] = runtime.listChannelDeliveries('wecom')
    assert.ok(delivery)
    runtime.claimChannelDelivery(delivery.deliveryId)
    runtime.receiptChannelDelivery(delivery.deliveryId, 'succeeded', [`wecom:${delivery.operationId}`])
    assert.equal(runtime.respondChannelReminder('wecom:single:主人', { action: 'ack' }, bot).handled, true)
    clock += 600_000
    ;(runtime as unknown as { tick(): void }).tick()
    assert.equal(runtime.listChannelDeliveries('wecom').length, 0)
  } finally {
    disposeTools?.()
    await runtime?.dispose()
    team?.close()
    await finishAudioMeeting(prepared.meetingId)
    rmSync(home, { recursive: true, force: true })
  }
})

test('桌面停录成功及重复请求只返回已核验的真实完整回执', async () => {
  const started = await invoke<{ ok: boolean; meetingId: string; error?: string }>('meeting-start', meetingConsent)
  assert.equal(started.ok, true, started.error)
  try {
    const pcm = Buffer.alloc(3200, 5)
    const accepted = await invoke<{ ok: boolean; seq?: number }>('meeting-chunk', started.meetingId, pcm.toString('base64'), {
      track: 'mic', seq: 0, startMs: 0, sampleRate: 16000, frames: pcm.length / 2,
    })
    assert.equal(accepted.ok, true)
    const command = (id: string): void => bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
      id, command: 'meeting.stop', payload: { meetingId: started.meetingId }, expiresAt: Date.now() + 10_000,
    } })
    command('隔离完整停止')
    await nextTurn()
    const flush = await invoke<{ ok: boolean }>('meeting-flush-done', started.meetingId, {
      tracks: { mic: { sent: 0, acknowledged: 0 } }, errors: [],
    })
    assert.equal(flush.ok, true)
    for (let i = 0; i < 20 && desktopReplies.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 50))
    const first = desktopReplies.find(item => item.id === '隔离完整停止')
    assert.equal(first?.ok, true)
    assert.equal((first?.result as { integrity?: { status?: string } }).integrity?.status, 'complete')
    command('隔离重复停止')
    await nextTurn()
    const repeated = desktopReplies.find(item => item.id === '隔离重复停止')
    assert.equal(repeated?.ok, true)
    assert.equal((repeated?.result as { integrity?: { status?: string } }).integrity?.status, 'complete')
  } finally {
    await finishAudioMeeting(started.meetingId)
  }
})

test('没有停止证据的旧会议不能由桌面任务自动生成完整纪要', async () => {
  const meetingId = '隔离旧会议-完整性未知'
  const db = new DatabaseSync(path.join(sandbox, 'electron-userData', 'meetings.sqlite'))
  try {
    db.prepare(`INSERT INTO meetings
      (id, name, startedAt, endedAt, sources, consent, retentionDays, state, segmentsRevision, integrity)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(meetingId, '旧会议', Date.now() - 10_000, Date.now() - 1000, 'mic', JSON.stringify(meetingConsent), 30, 'stopped', 0)
  } finally { db.close() }

  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: {
    id: '隔离旧会议纪要', command: 'meeting.minutes', payload: { meetingId }, expiresAt: Date.now() + 10_000,
  } })
  for (let i = 0; i < 20 && desktopReplies.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 25))
  const reply = desktopReplies.find(item => item.id === '隔离旧会议纪要')
  assert.ok(reply, '桌面任务必须返回明确回执')
  assert.equal(reply.ok, false)
  assert.match(reply.error ?? '', /录音.*(?:完整|未知|回执)/u)
  assert.equal(chats.length, 0, '没有完整性证据时不能向模型发送会议内容')
})

test('当前入口的文字与斜杠命令只进入原生队列一次', async () => {
  assert.equal((await prompt('今天做些什么')).ok, true)
  assert.equal((await prompt('/help', true)).ok, true)
  assert.deepEqual(sessionCommands.map(command => command.kind === 'prompt' ? command.text : ''), ['今天做些什么', '/help'])
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('当前语音入口首句在最终回复之前播出且终稿不重复', async () => {
  const sending = prompt('介绍一下今天的安排', true)
  const chat = await chatAt(0)
  assert.equal(chat.bindingId, session.bindingId)
  assert.equal(typeof chat.onDelta, 'function', '当前入口必须订阅正文增量')
  chat.onDelta!('先查看工作。')
  await nextTurn()
  assert.equal(finishSentence(), '先查看工作。')
  chat.onDelta!('然后整理日报')
  assert.equal(playing, null, '半句等到流结束再播放')
  await answer(chat, '先查看工作。然后整理日报')
  assert.equal((await sending).ok, true)
  assert.equal(finishSentence(), '然后整理日报')
  assert.equal(playing, null)
  assert.equal(sessionCommands.length, 0)
})

test('当前入口的文档请求本地返回提纲，不误入普通模型队列', async () => {
  const result = await prompt('讲讲讲解样本')
  assert.equal(result.ok, true)
  assert.equal(outline().total, 3)
  assert.equal(sessionCommands.length, 0)
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('当前入口无增量时仍朗读一次完整答复', async () => {
  const sending = prompt('简短回答', true)
  await answer(await chatAt(0), '完整答复。')
  assert.equal((await sending).ok, true)
  assert.equal(finishSentence(), '完整答复。')
  assert.equal(playing, null)
})

test('当前入口停止后丢掉半句、队列和迟到终稿', async () => {
  const sending = prompt('讲一段安排', true)
  const chat = await chatAt(0)
  chat.onDelta!('第一句。第二句。没说完')
  await nextTurn()
  send('speech-stop')
  assert.equal(chat.signal?.aborted, true)
  const count = narrator.requests.length
  chat.onDelta!('迟到的句子。')
  await answer(chat, '第一句。第二句。没说完迟到的句子。')
  await sending
  assert.equal(playing, null)
  assert.equal(narrator.requests.length, count)
})

test('流式回复失败时停掉已排队内容，不补播终稿', async () => {
  const sending = prompt('请回答', true)
  const chat = await chatAt(0)
  chat.onDelta!('已经排队。还有一句。')
  await nextTurn()
  chat.resolve({ ok: false, error: '本轮失败' })
  assert.equal((await sending).ok, false)
  await nextTurn()
  assert.equal(playing, null)
})

test('换绑立即停止旧语音，旧增量和终稿不能进入新会话', async () => {
  const sending = prompt('旧会话问题', true)
  const chat = await chatAt(0)
  chat.onDelta!('旧会话第一句。')
  await nextTurn()
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '新绑定' } })
  assert.equal(chat.signal?.aborted, true)
  const count = narrator.requests.length
  chat.onDelta!('不能播放的迟到句。')
  await answer(chat)
  assert.equal((await sending).ok, false)
  assert.equal(narrator.requests.length, count)
  assert.equal(playing, null)
})

test('当前入口拒绝伪造来源和旧绑定，专家入口仍只委派一次', async () => {
  const handler = ipcHandlers.get('session-command')!
  const request = { kind: 'prompt', text: '不该发送', bindingId: session.bindingId }
  assert.equal((await handler({}, request) as SessionResult).ok, false)
  assert.equal((await invoke<SessionResult>('session-command', { ...request, bindingId: '旧绑定' })).ok, false)
  assert.equal(chats.length + sessionCommands.length, 0)
  const delegated = invoke('chat-send', '分析这份方案', '指定专家', false)
  const chat = await chatAt(0)
  assert.equal(chat.assistantId, '指定专家')
  assert.equal(chat.bindingId, session.bindingId)
  await answer(chat, '专家答复。')
  assert.equal((await delegated).reply, '专家答复。')
  assert.equal(sessionCommands.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('当前入口从文档讲解到追问再继续保持原句位置', async () => {
  assert.equal((await prompt('讲讲讲解样本', true)).ok, true)
  finishSentence()
  await answer(await chatAt(0))
  const original = narrator.requests.at(-1)!
  finishSentence()
  const asking = prompt('这里为什么要限制目录？', true)
  const question = await chatAt(1)
  assert.ok(question.text.includes(paragraphs[0]))
  question.onDelta!('为了保护未授权资料。')
  await answer(question, '为了保护未授权资料。')
  assert.equal((await asking).ok, true)
  assert.equal(finishSentence(), '为了保护未授权资料。')
  assertProgress(0)
  assert.equal((await prompt('继续')).ok, true)
  await nextTurn()
  assert.equal(chats.length, 2)
  assert.deepEqual(narrator.requests.at(-1), { ...original, fromIndex: 1 })
  assert.equal(finishSentence(), '再解释目录边界。')
})

test('无文档时普通继续仍走原生会话，文字提纲不被继续命令偷偷朗读', async () => {
  assert.equal((await prompt('继续')).ok, true)
  assert.equal(sessionCommands.length, 1)
  await prompt('讲讲讲解样本')
  assert.equal((await prompt('继续')).ok, false)
  assert.equal(narrator.requests.length, 0)
})

test('当前文档请求换绑后不能继续使用旧位置', async () => {
  assert.equal((await prompt('讲讲讲解样本', true)).ok, true)
  finishSentence()
  const old = await chatAt(0)
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, bindingId: '新文档绑定' } })
  assert.equal(old.signal?.aborted, true)
  await answer(old)
  assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
  assert.equal(playing, null)
})

test('提纲解析不是已讲：选中第二段也不能把第一段标为播过', async () => {
  const result = await invoke('doc-explain', documentPath, 1, false)
  assert.equal(result.ok, true, result.error)
  assert.match(result.reply!, /共 3 段/)
  assert.equal(outline().total, 3)
  assertProgress(1)
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
  narrator.speak({ utteranceId: '无关播报', text: '这不是文档讲解。' })
  await nextTurn()
  finishSentence()
  assertProgress(1)
  assert.equal(chats.length, 0, '别的播报结束也不能自动推进纯文字提纲')
})

test('真实文件授权：目录外文档不能解析、播报或请求模型', async () => {
  const result = await invoke('doc-explain', outsidePath, 0, true)
  assert.equal(result.ok, false)
  assert.match(result.error!, /授权目录/)
  assert.equal(chats.length, 0)
  assert.equal(narrator.requests.length, 0)
})

test('生成与播放分开：只有本段最后一句完整播出才标已讲并请求下一段', async () => {
  const first = await startExplanation()
  assert.equal(first.assistantId, '讲解助理')
  assert.ok(first.signal instanceof AbortSignal)
  assert.equal(first.signal.aborted, false)
  assert.match(first.text, /^请讲解《讲解样本\.txt》的第 1 段。/)
  assert.ok(first.text.includes(paragraphs[0]))
  assert.match(first.text, /整份文档全文（短文档，共 3 段，一次给全）/, '短文档一次给全文，插话问别段时模型有原文')
  assertProgress(0)
  await answer(first)
  assert.deepEqual(sent('doc-reply'), [{ index: 0, text: explanation }])
  assertProgress(0)
  assert.equal(finishSentence(), '先说明授权范围。')
  assertProgress(0)
  assert.equal(finishSentence(), '再解释目录边界。')
  assertProgress(0)
  assert.equal(chats.length, 1, '最后一句仍在播放时不得生成下一段')
  assert.equal(finishSentence(), '最后补充撤销方式。')
  assertProgress(1, [0])
  const second = await chatAt(1)
  assert.match(second.text, /^请讲解《讲解样本\.txt》的第 2 段。/)
  assert.ok(second.text.includes(paragraphs[1]))
  await answer(second, '这是第二段的解释。')
  finishSentence()
  assertProgress(2, [0, 1])
  await answer(await chatAt(2), '这是第三段的解释。')
  finishSentence()
  const states = sent<DocState>('doc-state')
  const completed = states.filter(state => state.kind === 'outline').at(-1)!
  assert.equal(completed.next, 3)
  assert.ok(completed.sections.every(section => section.spoken))
  assert.deepEqual(states.at(-1), { kind: 'idle' })
  assert.match(sent<string>('doc-notice').at(-1)!, /讲完了/)
  assert.equal(chats.length, 3)
})

test('模型未回复时停止：刷新后的 next 仍为零，迟到回复不能复活讲解', async () => {
  const pending = await startExplanation()
  send('speech-stop')
  assert.equal(pending.signal?.aborted, true, '停止必须传到桥接请求的 AbortSignal')
  assertProgress(0)
  const requestsBefore = narrator.requests.length
  await answer(pending, '这条回复来得太晚，不能播放。')
  narrator.callbacks.onSpeaking?.(false)
  assertProgress(0)
  assert.equal(narrator.requests.length, requestsBefore)
  assert.deepEqual(sent('doc-reply'), [])
  assert.equal(chats.length, 1)
})

test('结束后切换同一文档：旧回复不进入新会话，新讲解不会被忙标志卡住', async () => {
  const old = await startExplanation()
  assert.equal((await prompt('结束讲解')).ok, true)
  assert.equal(old.signal?.aborted, true)
  assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
  const resume = await prompt('继续讲解')
  assert.equal(resume.ok, false)
  assert.match(resume.error!, /没有可继续/)
  assert.equal((await invoke('doc-explain', documentPath, 0, true)).ok, true)
  finishSentence()
  assert.equal(chats.length, 1, '旧请求尚未收尾时不并发推进新链条')
  await answer(old, '旧会话的回复不能进入新文档。')
  assert.deepEqual(sent('doc-reply'), [])
  const current = await chatAt(1)
  assert.notEqual(current.signal, old.signal)
  await answer(current, '新会话的讲解。')
  assert.deepEqual(sent('doc-reply'), [{ index: 0, text: '新会话的讲解。' }])
  assertProgress(0)
})

test('追问先暂停并清队列；继续复用原回答，从未完整播出的原句编号恢复', async () => {
  await answer(await startExplanation())
  const original = narrator.requests.at(-1)!
  assert.equal(finishSentence(), '先说明授权范围。')
  const asking = invoke('doc-ask', documentPath, 0, '为什么限制目录？', '问答助理')
  assert.equal(narrator.isSpeaking(), false, '追问进入异步文档校验前就应停止播放')
  assert.equal(narrator.interrupts.at(-1), 'drop-queue')
  assert.ok(audioCommands.at(-1)?.stop)
  assertProgress(0)
  const question = await chatAt(1)
  assert.equal(question.assistantId, '问答助理')
  assert.match(question.text, /为什么限制目录/)
  assert.match(question.text, /关于《讲解样本\.txt》第 1 段/)
  assert.ok(question.text.includes(paragraphs[0]))
  assert.match(question.text, /整份文档全文/, '短文档追问附全文，能回答跨段问题')
  const requestCount = narrator.requests.length
  await answer(question, '仅限授权目录才能避免误读。')
  const result = await asking
  assert.equal(result.ok, true)
  assert.match(result.reply!, /继续讲解/)
  assert.equal(narrator.requests.length, requestCount, '追问答复不自动恢复原讲解')
  assertProgress(0)
  assert.equal((await prompt('继续讲解')).ok, true)
  await nextTurn()
  assert.equal(chats.length, 2, '继续只能复用缓存，不能重新让模型生成')
  assert.deepEqual(narrator.requests.at(-1), { ...original, fromIndex: 1 })
  assert.equal(playing?.id, `${original.utteranceId}#1`, '恢复编号不能重排为零或跳过被打断的半句')
  assert.equal(finishSentence(), '再解释目录边界。')
  assertProgress(0)
  assert.equal(playing?.id, `${original.utteranceId}#2`)
  send('speech-stop')
  await nextTurn()
  assertProgress(0, [])
  assert.equal(chats.length, 2, '最后一句被打断不能算本段完成')
  assert.equal((await prompt('继续讲解')).ok, true)
  await nextTurn()
  assert.deepEqual(narrator.requests.at(-1), { ...original, fromIndex: 2 })
  assert.equal(playing?.id, `${original.utteranceId}#2`)
  finishSentence()
  assertProgress(1, [0])
  assert.match((await chatAt(2)).text, /第 2 段/)
})

test('追问打断仍在生成的讲解：取消旧请求，迟到正文不能混入追问', async () => {
  const original = await startExplanation()
  const asking = invoke('doc-ask', documentPath, 1, '摘要为什么要变化？')
  assert.equal(original.signal?.aborted, true)
  const question = await chatAt(1)
  await answer(original, '已被取消的第一段讲解。')
  assert.deepEqual(sent('doc-reply'), [])
  assertProgress(0)
  await answer(question, '内容变化会改变摘要。')
  assert.equal((await asking).ok, true)
  assert.equal(narrator.requests.length, 1, '除了开场白，未完整返回的正文不得播出')
  assert.equal(narrator.isSpeaking(), false)
})

test('停止讲解命令保留半句位置，结束讲解命令清除会话', async () => {
  await answer(await startExplanation())
  const original = narrator.requests.at(-1)!
  finishSentence()
  const paused = await prompt('停止讲解')
  assert.match(paused.reply!, /保留位置/)
  assertProgress(0)
  assert.equal((await prompt('继续讲解')).ok, true)
  await nextTurn()
  assert.equal(chats.length, 1)
  assert.deepEqual(narrator.requests.at(-1), { ...original, fromIndex: 1 })
  await prompt('结束讲解')
  assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
  assert.equal((await prompt('继续讲解')).ok, false)
  assert.equal(chats.length, 1)
})

test('旧会话的完成回调不能把同路径的新讲解标成已讲', async () => {
  await answer(await startExplanation(), '旧会话的一句解释。')
  const old = narrator.requests.at(-1)!
  await prompt('结束讲解')
  await answer(await startExplanation(), '新会话的一句解释。')
  assert.notEqual(narrator.requests.at(-1)!.utteranceId, old.utteranceId)
  narrator.callbacks.onSpoken?.({
    segment: { utteranceId: old.utteranceId, index: 0, text: old.text, origin: old.origin },
    complete: true,
  })
  assertProgress(0)
  assert.equal(chats.length, 2)
})

test('语音错误保留回答与句子位置，不提前标已讲或生成下一段', async () => {
  await answer(await startExplanation())
  const original = narrator.requests.at(-1)!
  finishSentence()
  deliver({ ok: false, error: '测试音频设备不可用' })
  assertProgress(0)
  assert.equal(chats.length, 1)
  assert.equal(narrator.isSpeaking(), false)
  assert.deepEqual(sent('speech-state').find(value => (value as { error?: string }).error), {
    speaking: false, error: '测试音频设备不可用',
  })
  await prompt('继续讲解')
  await nextTurn()
  assert.deepEqual(narrator.requests.at(-1), { ...original, fromIndex: 1 })
  assert.equal(playing?.id, `${original.utteranceId}#1`)
  assert.equal(chats.length, 1)
})

test('文档更新后追问与继续都拒绝旧定位，不播放缓存中的旧内容', async () => {
  await answer(await startExplanation())
  finishSentence()
  writeFileSync(documentPath, '更新后的第一段，与旧版位置不同。\n\n更新后的第二段。', 'utf8')
  const requestCount = narrator.requests.length
  const question = await invoke('doc-ask', documentPath, 0, '这里是什么？')
  assert.equal(question.ok, false)
  assert.match(question.error!, /定位已经失效/)
  assert.equal(narrator.isSpeaking(), false)
  assert.equal(chats.length, 1)
  const resumed = await prompt('继续讲解')
  assert.equal(resumed.ok, false)
  assert.match(resumed.error!, /文档已变化/)
  assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
  assert.equal(narrator.requests.length, requestCount)
  assert.equal(chats.length, 1)
  assert.equal((await invoke('doc-explain', documentPath, 0, false)).ok, true)
  assert.equal(outline().total, 2, '重新解析后才能使用新的提纲')
  assertProgress(0)
})

test('撤销授权后继续拒绝读取，即使旧文档和回答都已缓存', async () => {
  await answer(await startExplanation())
  send('speech-stop')
  await invoke('doc-remove-root', authorized)
  const result = await prompt('继续讲解')
  assert.equal(result.ok, false)
  assert.match(result.error!, /授权范围/)
  assert.equal(chats.length, 1)
  assert.deepEqual(sent<DocState>('doc-state').at(-1), { kind: 'idle' })
})

for (const index of [-1, 3, 99, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`页面追问拒绝无效段号 ${index}，先暂停再校验且不调用模型`, async () => {
    await answer(await startExplanation())
    const result = await invoke('doc-ask', documentPath, index, '请解释所选段落。')
    assert.equal(result.ok, false)
    assert.match(result.error!, /段落不存在/)
    assert.equal(narrator.isSpeaking(), false)
    assert.equal(narrator.interrupts.at(-1), 'drop-queue')
    assertProgress(0)
    assert.equal(chats.length, 1)
  })
  test(`页面开始讲解拒绝无效段号 ${index}，不能悄悄改讲第一段或最后一段`, async () => {
    const result = await invoke('doc-explain', documentPath, index, true)
    assert.equal(result.ok, false, '页面选择的段号无效时必须拒绝，不能夹紧后播放其他段落')
    assert.match(result.error!, /段落|段号/)
    assert.equal(narrator.requests.length, 0)
    assert.equal(chats.length, 0)
  })
}

function voicePrompt(text: string, roundId: string, overrides: Partial<VoiceTurn> = {}): Promise<SessionResult & { reply?: string }> {
  return invoke('session-command', {
    kind: 'prompt', bindingId: session.bindingId, text, spoken: true,
    voiceTurn: { bindingId: session.bindingId, generation: 7, roundId, ...overrides },
  })
}
async function continuousVoice(on: boolean): Promise<void> {
  assert.equal((await invoke<{ ok: boolean }>('save-settings', { voiceConversation: on, continuousVoice: on })).ok, true)
}
const outcomes = () => sent<VoiceTurnCompletion>('voice-turn-complete').map(item => [item.roundId, item.outcome])

test('连续对话：句间空档不算播完，生成结束且最后一句播完才回执一次', async () => {
  await continuousVoice(true)
  try {
    const sending = voicePrompt('说说今天的安排', '7:1')
    const chat = await chatAt(0)
    chat.onDelta!('第一句。')
    await nextTurn()
    assert.equal(finishSentence(), '第一句。')
    await nextTurn()
    assert.deepEqual(outcomes(), [], '生成没结束，句间空档不能触发续听')
    chat.onDelta!('第二句。')
    await nextTurn()
    await answer(chat, '第一句。第二句。')
    assert.equal((await sending).ok, true)
    assert.deepEqual(outcomes(), [], '回复已返回但最后一句还没播完')
    assert.equal(finishSentence(), '第二句。')
    await nextTurn()
    assert.deepEqual(sent('voice-turn-complete'), [{ bindingId: session.bindingId, generation: 7, roundId: '7:1', outcome: 'played' }])
  } finally { await continuousVoice(false) }
})

test('连续对话：模型无回复回执 stopped，不续听', async () => {
  await continuousVoice(true)
  try {
    const sending = voicePrompt('随便问问', '7:2')
    ;(await chatAt(0)).resolve({ ok: false, error: '本轮失败' })
    assert.equal((await sending).ok, false)
    await nextTurn()
    assert.deepEqual(outcomes(), [['7:2', 'stopped']])
  } finally { await continuousVoice(false) }
})

test('连续对话：停止朗读立即回执 stopped，迟到终稿不复活也不重复回执', async () => {
  await continuousVoice(true)
  try {
    const sending = voicePrompt('讲一段', '7:3')
    const chat = await chatAt(0)
    chat.onDelta!('第一句。第二句。')
    await nextTurn()
    send('speech-stop')
    assert.deepEqual(outcomes(), [['7:3', 'stopped']])
    const count = narrator.requests.length
    await answer(chat, '第一句。第二句。迟到的一句。')
    await sending
    await nextTurn()
    assert.equal(playing, null)
    assert.equal(narrator.requests.length, count)
    assert.deepEqual(outcomes(), [['7:3', 'stopped']])
  } finally { await continuousVoice(false) }
})

test('连续对话：斜杠与文档路径退出连续模式，原有处理不变', async () => {
  await continuousVoice(true)
  try {
    assert.equal((await voicePrompt('/help', '7:4')).ok, true)
    const forwarded = sessionCommands.at(-1) as Extract<SessionCommand, { kind: 'prompt' }>
    assert.deepEqual([forwarded.text, forwarded.spoken, forwarded.voiceTurn], ['/help', false, undefined])
    assert.equal((await voicePrompt('讲讲讲解样本', '7:5')).ok, true)
    assert.equal(outline().total, 3)
    assert.deepEqual(outcomes(), [['7:4', 'excluded'], ['7:5', 'excluded']])
    assert.equal(chats.length, 0, '文档开场说明未播完，不能被连续对话提前推进')
  } finally { await continuousVoice(false) }
})

test('连续对话：选项关闭、轮次绑定不符或打字带轮次时拒绝，不请求模型', async () => {
  await continuousVoice(false)
  assert.equal((await voicePrompt('问一句', '7:6')).error, '连续对话选项已关闭')
  await continuousVoice(true)
  try {
    assert.equal((await voicePrompt('问一句', '7:7', { bindingId: '别的绑定' })).error, '连续对话轮次无效')
    const typed = await invoke<SessionResult>('session-command', {
      kind: 'prompt', bindingId: session.bindingId, text: '打字', spoken: false,
      voiceTurn: { bindingId: session.bindingId, generation: 7, roundId: '7:8' },
    })
    assert.equal(typed.error, '连续对话轮次无效')
    assert.equal(chats.length, 0)
    assert.equal(sessionCommands.length, 0)
  } finally { await continuousVoice(false) }
})

test('连续对话：关闭选项时停止本轮朗读并通知界面退出', async () => {
  await continuousVoice(true)
  const sending = voicePrompt('讲一段', '7:9')
  const chat = await chatAt(0)
  chat.onDelta!('第一句。')
  await nextTurn()
  await continuousVoice(false)
  assert.ok(sent('voice-conversation-stop').length >= 1)
  assert.deepEqual(outcomes(), [['7:9', 'stopped']])
  assert.equal(chat.signal?.aborted, true)
  await answer(chat, '第一句。')
  await sending
})

test('会话未开启时桌面开启一次并用新绑定；已在线时原样返回，不抢网页会话', async () => {
  const existing = await invoke<SessionResult & { outcome?: string }>('session-start')
  assert.equal(existing.ok, true)
  assert.equal(existing.outcome, 'existing')
  assert.equal(sessionStarts, 0, '已在线不得再请插件建会话')
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: {
    ...session, bindingId: '未绑定快照', status: 'disconnected', reset: true,
    capabilities: { ...session.capabilities, prompt: false, cancel: false },
  } })
  const opened = await invoke<SessionResult & { outcome?: string }>('session-start')
  assert.equal(opened.ok, true, opened.error)
  assert.equal(opened.outcome, 'created')
  assert.equal(opened.state?.bindingId, '桌面开启绑定')
  assert.equal(sessionStarts, 1)
  assert.equal((await invoke<SessionResult>('session-command', { kind: 'prompt', bindingId: '桌面开启绑定', text: '开启个人助理模式' })).ok, true)
  assert.deepEqual(sessionCommands.map(command => command.kind === 'prompt' ? [command.bindingId, command.text] : null), [['桌面开启绑定', '开启个人助理模式']])
  bridgeCallbacks.onEvent?.({ type: 'session/update', payload: { ...session, reset: true } })
})

test('打字点名 WPS 讲解：铺提纲并按指定应用打开，WPS 失败如实说明，不退回系统关联', async () => {
  wpsOpens.length = 0
  // 文件名"讲解样本"本身含讲解动词，这句按讲解意图处理：打字只铺提纲，同时把文件交给 WPS 打开。
  const result = await prompt('用wps打开讲解样本')
  assert.equal(result.ok, true)
  assert.equal(outline().total, 3)
  assert.match(result.reply ?? '', /WPS 没能打开《讲解样本.txt》：请先安装 WPS/)
  assert.equal(wpsOpens.length, 1)
  assert.equal(path.basename(wpsOpens[0]), '讲解样本.txt')
  assert.equal(chats.length, 0)
  assert.equal(sessionCommands.length, 0)
})

test('点名 WPS 语音讲解但不能同步：不开讲、不出声，也不悄悄换成阅读视图', async () => {
  const result = await prompt('用wps讲讲讲解样本', true)
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /WPS 同步讲解目前只支持 PDF/)
  assert.equal(narrator.requests.length, 0)
  assert.equal(chats.length, 0)
  assert.notEqual(sent<DocState>('doc-state').at(-1)?.kind, 'outline', '没有装上讲解链')
})

test('讲解暂停后又打断了一次回答：一句“继续”不替用户猜，说明两件事并分别给出口令', async () => {
  await answer(await startExplanation())
  assert.match(finishSentence(), /先说明授权范围/)
  assert.equal((await prompt('停止讲解')).ok, true)
  const asking = prompt('顺便问一句别的', true)
  const chat = await chatAt(1)
  chat.onDelta!('回答的第一句。回答的第二句。')
  await nextTurn()
  drainDocAcks()
  assert.ok(playing, '回答已经开始播放')
  send('speech-stop')
  await answer(chat, '回答的第一句。回答的第二句。')
  await asking
  const requests = narrator.requests.length
  const ambiguous = await prompt('继续', true)
  assert.equal(ambiguous.ok, true)
  assert.match(ambiguous.reply ?? '', /有两件被打断的事：《讲解样本\.txt》的讲解，和刚才的回答/)
  assert.equal(narrator.requests.length, requests, '没有替用户选，任何一件都没恢复播放')
  assert.equal(chats.length, 2)
  const resumed = await prompt('继续讲解', true)
  assert.equal(resumed.ok, true)
  assert.ok(playing, '明确说继续讲解后从原句接着讲')
})

test('评委插话：检出人声不停，明确口令才打断；答完询问是否继续', async () => {
  await answer(await startExplanation())
  assert.equal(finishSentence(), '先说明授权范围。')
  // 第 2 段正在播：讲解场景下主进程据此开插话监听
  assert.ok(narrator.isSpeaking())
  send('barge-in-detected')
  await nextTurn()
  assert.ok(narrator.isSpeaking(), '只检出人声、还没听到明确口令时不能停讲解')
  // 命中“停一下，问题…”：停这一句，但保留讲解成员与插话授权。
  send('speech-stop', true)
  await nextTurn()
  assert.equal(narrator.isSpeaking(), false, '明确口令后才停掉正在播的讲解')
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(narrator.isSpeaking(), false, '等待问题时不能提前续讲')

  const before = narrator.requests.length
  const asking = prompt('这个目录为什么只读？', true)
  const question = await chatAt(1)
  await answer(question, '只读是为了避免误改原始资料。')
  assert.equal((await asking).ok, true)
  assert.equal(narrator.requests.length, before + 2, '先"稍等我想一下"，再播回答')
  assert.equal(finishSentence(), '只读是为了避免误改原始资料。')
  assertQaWaiting('只读是为了避免误改原始资料。')
  const afterAnswer = narrator.requests.length
  await nextTurn()
  assert.equal(narrator.requests.length, afterAnswer, '反问后先等追问，不立刻抢话')
  assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).bargeIn, false, '保留问答框不等于答完继续监听')

  // 本人可以提前结束等待，立即续讲；这句指令不发给模型。
  const chatsBefore = chats.length
  assert.equal((await prompt('继续', true)).ok, true)
  assert.equal(chats.length, chatsBefore, '"继续"是给讲解链的指令，不该发给模型')
  await until(() => narrator.requests.at(-1)?.utteranceId.startsWith('doc:') === true, '明确继续后恢复原文档')
  assert.equal(narrator.requests.at(-1)?.fromIndex, 1, '从原句未播完的位置继续')
  finishSentence()
  send('speech-stop')
  await nextTurn()
})

test('问答框手动收起只改可见性，不提前恢复讲解或重新开麦', async () => {
  await answer(await startExplanation())
  assert.equal(finishSentence(), '先说明授权范围。')
  send('barge-in-detected')
  await nextTurn()
  send('speech-stop', true)
  await nextTurn()
  const asking = prompt('这个目录为什么只读？', true)
  await answer(await chatAt(1), '只读是为了避免误改原始资料。')
  assert.equal((await asking).ok, true)
  assert.equal(finishSentence(), '只读是为了避免误改原始资料。')
  assertQaWaiting('只读是为了避免误改原始资料。')
  const requests = narrator.requests.length
  const followups = sent('doc-followup-listen').length

  send('doc-qa-dismiss')
  await nextTurn()
  const dismissed = qaState()
  assert.equal(dismissed.visible, false)
  assert.equal(dismissed.status, 'idle')
  assert.equal(dismissed.answerWindowOpen, true, '手动收起不能关闭回答后的等待窗口')
  assert.equal(dismissed.turns.at(-1)?.answer, '只读是为了避免误改原始资料。')
  assert.equal(narrator.requests.length, requests, '收起问答框不能触发讲解')
  assert.equal(narrator.isSpeaking(), false)
  assert.equal(playing, null)
  assert.equal(outline().active, true, '讲解成员仍在场')
  assert.equal((await invoke<AudioGrantsPayload>('audio-sync')).bargeIn, false, '收起画面后也不能重新开启插话监听')
  assert.equal(sent('doc-followup-listen').length, followups, '不影响已经开启的一次追问窗口')

  assert.equal((await prompt('继续讲解', true)).ok, true)
  await until(() => narrator.requests.at(-1)?.fromIndex === 1, '明确继续后恢复原句')
  finishSentence()
  send('speech-stop')
  await nextTurn()
})

test('“停一下”无人提问由渲染层 6 秒窗口发起 doc-resume timeout，主进程据此恢复', async () => {
  assert.equal(DOC_QUESTION_WINDOW_MS, 6_000, '提问窗口时长由渲染层统一常量负责')
  await answer(await startExplanation())
  assert.equal(finishSentence(), '先说明授权范围。')
  send('speech-stop', true)
  await nextTurn()
  const requests = narrator.requests.length
  assert.equal(playing, null)
  assert.equal(narrator.isSpeaking(), false)

  // 模拟渲染层提问窗口到期；主进程自身不提前自动续讲，只认 timeout IPC。
  const resumed = await invoke<{ ok: boolean; error?: string }>('doc-resume', 'timeout')
  assert.equal(resumed.ok, true, resumed.error)
  await until(() => playing !== null, 'timeout 先播出恢复确认短句')
  // 每条确认音频的完成回调都要让出事件循环，避免下一句尚未写入传输就继续收尾。
  while (playing && DOC_ACK_TEXTS.has(playingText())) {
    finishSentence(true)
    await until(() => playing !== null, '确认短句完成后写入下一句音频')
  }
  await until(() => narrator.requests.at(-1)?.fromIndex === 1, 'timeout 后从未播完的原句恢复')
  assert.ok(narrator.requests.length > requests)
  assert.match(narrator.requests.at(-1)!.utteranceId, /^doc:/)
  assert.equal(finishSentence(), '再解释目录边界。')
  send('speech-stop')
  await nextTurn()
})

test('明确休息时手动问一句，回答后不自动重新开麦或续讲', async () => {
  await answer(await startExplanation())
  const id = outline().sessionId
  send('speech-stop', false, true)
  const asking = invoke('doc-qa-send', id, '为什么只读？', true)
  await answer(await chatAt(1), '为了不误改原件。')
  assert.equal((await asking).ok, true)
  assert.equal(finishSentence(), '为了不误改原件。')
  assert.equal(playing, null)
  assert.equal(sent('doc-followup-listen').length, 0)
  assert.equal(outline().narrating, false)
})

test('演讲视口按 sessionId 缓存，内置窗口移动缩放和隐藏后台只抬层级不追站位', async () => {
  const file = path.join(authorized, '视口缓存.md')
  writeFileSync(file, '# 第一节\n第一节内容。\n\n# 第二节\n第二节内容。\n', 'utf8')
  try {
    assert.equal((await invoke('doc-explain', file, 0, true)).ok, true)
    for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(playing)
    const firstSessionId = outline().sessionId
    const firstViewport = outline().presentationViewport
    assert.deepEqual(firstViewport, { x: -320, y: -180, width: 1920, height: 1080 })
    const requests = narrator.requests.length
    const moveTopCalls = stage.moveTopCalls
    const sections = [...readingViews.at(-1)!.sections]
    const prelude = playingText()

    officeView.move({ x: 1400, y: 200 })
    assert.equal(stage.moveTopCalls, moveTopCalls + 1, '移动后通过 onShown 抬桌宠层级')
    assert.deepEqual(outline().presentationViewport, firstViewport, '同一演讲会话移动窗口不重算站位')
    officeView.resize({ width: 1400, height: 900 })
    assert.equal(stage.moveTopCalls, moveTopCalls + 2, '缩放后同样只抬层级')
    assert.deepEqual(outline().presentationViewport, firstViewport)
    assert.deepEqual(readingViews.at(-1)!.sections, sections, 'onShown 不触发段落跳转')
    assert.equal(narrator.requests.length, requests, 'onShown 不触发讲解')
    assert.equal(playingText(), prelude, '窗口移动缩放不应改动正在播出的内容')

    const showInactiveCalls = stage.showInactiveCalls
    stage.hide()
    officeView.simulateShown()
    assert.equal(stage.showInactiveCalls, showInactiveCalls + 1, '后台桌宠被演讲窗口重新压住时仅被动显示')
    assert.equal(stage.isVisible(), true)
    assert.deepEqual(outline().presentationViewport, firstViewport)

    await prompt('结束讲解')
    Object.assign(officeBounds, { x: 1900, y: 150, width: 1500, height: 950 })
    Object.assign(presentationWorkArea, { x: 100, y: 50, width: 1600, height: 900 })
    stage.setBounds({ x: 400, y: 200 })
    assert.equal((await invoke('doc-explain', file, 0, true)).ok, true)
    const secondSessionId = outline().sessionId
    assert.notEqual(secondSessionId, firstSessionId, '重新开讲必须是新演讲会话')
    assert.deepEqual(outline().presentationViewport, { x: -300, y: -150, width: 1600, height: 900 }, '新 sessionId 才重新锁定视口')
    await prompt('结束讲解')
  } finally { rmSync(file, { force: true }) }
})

test('没点名成员时，讲解与追问自动交给会议+文档子助理', async () => {
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: 'member-bailongma', displayName: '小会', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  const result = await invoke('doc-explain', documentPath, 0, true)
  assert.equal(result.ok, true, result.error)
  assert.match(result.reply ?? '', /小会/u, '回复要点名交给哪个子助理')
  assert.equal(outline().assistantId, 'member-bailongma')
  assert.equal(outline().assistantName, '小会')
  finishSentence()
  const chat = await chatAt(0)
  assert.equal(chat.assistantId, 'member-bailongma', '讲解默认交给会议+文档子助理')
  await answer(chat)
  const asking = invoke('doc-ask', documentPath, 0, '为什么限制目录？')
  const question = await chatAt(1)
  assert.equal(question.assistantId, 'member-bailongma', '追问沿用同一个成员')
  await answer(question, '避免误读。')
  assert.equal((await asking).ok, true)
})

test('委派讲解先演交接：叫人→应声→成员开口，不重复总助交代、不写死称谓', async () => {
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: 'member-bailongma', displayName: '小会', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  await invoke('save-settings', { memberHandover: true })
  try {
    const result = await invoke('doc-explain', documentPath, 0, true)
    assert.equal(result.ok, true, result.error)
    const texts = narrator.requests.map(request => request.text)
    assert.ok(texts.some(text => text.includes('来一下，这边需要你')), '总助叫人')
    assert.ok(texts.some(text => text.includes('我这就来')), '成员应声')
    assert.ok(texts.some(text => text.includes('接下来由我来给你讲')), '成员开口')
    assert.ok(!texts.some(text => text.includes('老板')), '用户没设置过"老板"，不能写死称谓')
    assert.ok(!texts.some(text => text.includes('这件事我交给')), '总助真实回复已交代过，不重复念固定台词')
  } finally {
    await invoke('save-settings', { memberHandover: false })
  }
})

test('独立讲解回执与面板状态点名委派成员', async () => {
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: 'member-bailongma', displayName: '小会', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  const reply = await independentCommand('点名回执', 'document.presentation.start', { documentPath })
  assert.equal(reply.ok, true, reply.error)
  assert.match((reply.result as { notice: string }).notice, /小会/u, '等待回执也要说交给谁')
  for (let i = 0; i < 100 && !playing; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(playing)
  assert.equal(outline().assistantId, 'member-bailongma')
  assert.equal(outline().assistantName, '小会')
})

test('没点名视图且没装 WPS 时，讲解照常进行且不尝试打开 WPS', async () => {
  const result = await invoke('doc-explain', documentPath, 0, true)
  assert.equal(result.ok, true, result.error)
  assert.equal(wpsOpens.length, 0, '没装 WPS 时不应尝试打开 WPS')
  finishSentence()
  await prompt('结束讲解')
})

test('在 DSH 备过课的文档，问答和正式讲解仍沿用原会话与模型', async () => {
  const owner = 'member-bailongma'
  presentationMembers = { enabled: true, members: [{ profile: {
    assistantId: owner, displayName: '小会', enabled: true, capabilities: ['meeting', 'document'],
  } }] }
  pickedOpenPath = documentPath
  const prepId = 'member-document-stable-for-workspace'
  nativeOpenReceipt = async () => ({ status: 200, body: { ok: true, sessionId: prepId, opened: true } })
  await invoke('save-settings', { docSpeechMode: 'source' })
  assert.equal((await invoke('doc-open-native')).ok, true)
  assert.equal(chats.length, 0, '选择不调用模型')
  const verified = await independentCommand('核验备课版本', 'document.verify', { path: documentPath, includeFingerprint: true })
  assert.equal(verified.ok, true, verified.error)
  const { fingerprint: preparedFingerprint } = verified.result as { fingerprint: string }
  const model = { provider: 'models-two', model: 'second-model' }
  docDialogReceipt = body => {
    assert.equal(body.includeHistory, false, '正式讲解只查会话编号和状态，不接收宿主对话记录')
    return { ok: true, scopeKey: defaultDocScope, sessionId: prepId, assistantId: owner,
      prepared: true, preparedFingerprint, modelOverride: model, effectiveModel: model }
  }
  presentationMembers.members.unshift({ profile: { assistantId: 'another-default', displayName: '另一成员', enabled: true, capabilities: ['meeting', 'document'] } })
  const viewIds = new Set<string>()
  for (let i = 0; i <= 2; i += 2) {
    const result = await prompt('打开讲解样本.txt给我进行讲解', true)
    assert.equal(result.ok, true, result.error)
    assert.match(String(meetingPresentationDialogs.at(-1)?.detail), /models-two.*second-model/u)
    viewIds.add(outline().sessionId)
    assert.equal(outline().modelSessionId, prepId)
    assert.equal(outline().prepDocumentCurrent, true)
    assert.equal(outline().assistantId, owner)
    assert.equal(Object.hasOwn(outline(), 'prepDialog'), false)
    finishSentence()
    const lecture = await chatAt(i)
    assert.equal(lecture.docSessionId, prepId)
    assert.match(lecture.text, /沿用当前备课对话/u, '已备课时，即使默认原文朗读，也沿用已商定的讲法')
    assert.equal(lecture.docQuestion, null, '播报不冒充用户聊天')
    await answer(lecture)
    const asking = invoke('doc-ask', documentPath, 0, '培训过的名词是什么意思？')
    const question = await chatAt(i + 1)
    assert.equal(question.docKey, documentPath)
    assert.equal(question.assistantId, owner)
    assert.equal(question.bindingId, session.bindingId)
    assert.equal(question.docSessionId, prepId)
    assert.equal(question.docScope, defaultDocScope)
    assert.equal(question.docQuestion, '培训过的名词是什么意思？')
    assert.ok(question.text.includes(paragraphs[0]), '仍以当前段作答，不假设模型已经预读')
    await answer(question, '按培训口径解释。')
    assert.equal((await asking).ok, true)
    await prompt('结束讲解')
  }
  assert.equal(viewIds.size, 2, '新开的阅读窗口不能替代模型会话编号')
  assert.ok(sessionCommands.every(command => command.kind !== 'model'), '未改总助理会话的模型')
  assert.equal(docPreloads.length, 0, '开讲和重开不会自动花一次模型调用去扫描项目')
  assert.equal(docCloses.length, 0, '结束讲解不再扔会话绑定')
})

/**
 * 推进链是异步的（每次换段还要重新校验文档与授权），断言"下一段开口了"不能靠一次 nextTurn：
 * 这里用 setImmediate 轮询。刻意不用 setTimeout —— 表格用例要开假定时器快进 10 秒停留，
 * 那时测试自己也不能依赖真定时器。
 */
async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (check()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail(`等不到：${label}`)
}

/**
 * 原文朗读（docSpeechMode='source'，产品默认）：这条分支不向模型要讲解，直接把原文交给
 * 合成器；跳过类段落只念一句提示，然后停一会儿让投屏停住。
 * beforeEach 把模式钉在 ai 了，所以这里显式切回 source，结束时再切回去。
 */
test('原文朗读模式：不向模型要讲解，念的就是这一段原文，屏幕同步同一句', async () => {
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    const result = await invoke('doc-explain', documentPath, 0, true, '讲解助理')
    assert.equal(result.ok, true, result.error)
    assert.match(narrator.requests.at(-1)!.utteranceId, /^doc-outline:/, '开场仍是本地的范围说明')
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '第一段原文开口')
    assert.equal(chats.length, 0, '照原文念稿不该产生任何模型请求')
    const spoken = narrator.requests.at(-1)!
    assert.match(spoken.utteranceId, /^doc:/)
    assert.equal(spoken.text, paragraphs[0])
    assert.equal(sent<{ index: number; text: string }>('doc-reply').at(-1)?.text, paragraphs[0], '屏幕显示的必须和念的是同一句')
    // 普通段之间不留停留：念完接着念下一段。
    finishSentence()
    await until(() => narrator.requests.at(-1)!.text === paragraphs[1], '第二段原文开口')
    assertProgress(1, [0])
  } finally {
    await invoke('save-settings', { docSpeechMode: 'ai' })
  }
})

test('原文朗读模式：表格段照念格子内容（不念竖线），念完接着下一段', async () => {
  const tablePath = path.join(authorized, '表格样本.md')
  writeFileSync(tablePath, '## 花名册\n\n| 姓名 | 部门 |\n| --- | --- |\n| 张三 | 音频 |\n\n## 结尾\n\n最后一段正文。\n', 'utf8')
  await invoke('save-settings', { docSpeechMode: 'source' })
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const result = await invoke('doc-explain', tablePath, 0, true, '讲解助理')
    assert.equal(result.ok, true, result.error)
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '表格段开口')
    assert.equal(chats.length, 0, '原文朗读不请求模型')
    const spoken = narrator.requests.at(-1)!
    assert.match(spoken.text, /姓名/)
    assert.match(spoken.text, /张三/)
    assert.doesNotMatch(spoken.text, /\|/, '竖线等格式符号不念')
    assert.doesNotMatch(spoken.text, /这段是表格/, '表格不再跳过')
    assert.equal(sent<{ index: number; text: string }>('doc-reply').at(-1)?.text, spoken.text, '屏幕显示与念的一致')
    const requests = narrator.requests.length
    finishSentence()
    await until(() => outline().next === 1, '位置推进到下一段')
    await until(() => narrator.requests.length > requests, '表格念完接着念下一段（无停留）')
    assert.equal(narrator.requests.at(-1)!.text, '最后一段正文。')
  } finally {
    mock.timers.reset()
    await invoke('save-settings', { docSpeechMode: 'ai' })
  }
})

test('原文朗读模式：纯代码段（正文为空）也要念一句跳过提示并停住', async () => {
  const codePath = path.join(authorized, '代码样本.md')
  writeFileSync(codePath, '## 实现\n\n```ts\nconst x = 1\n```\n\n## 结尾\n\n最后一段正文。\n', 'utf8')
  await invoke('save-settings', { docSpeechMode: 'source' })
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const result = await invoke('doc-explain', codePath, 0, true, '讲解助理')
    assert.equal(result.ok, true, result.error)
    const before = narrator.requests.length
    finishSentence()
    // 这一段 body 是空串：以前会被静默跳过（听众以为文档里没这段），现在必须开口说一句。
    await until(() => narrator.requests.length > before, '纯代码段开口')
    assert.equal(chats.length, 0)
    const spoken = narrator.requests.at(-1)!
    assert.match(spoken.text, /这段是代码/)
    assert.doesNotMatch(spoken.text, /const x/, '代码本身一个字都不念')
    assert.equal(sent<{ index: number; text: string }>('doc-reply').at(-1)?.text, spoken.text)
    const requests = narrator.requests.length
    finishSentence()
    await until(() => outline().next === 1, '位置推进到下一段')
    assert.equal(narrator.requests.length, requests, '停留期间不许开始念下一段')
    mock.timers.tick(10_000)
    await until(() => narrator.requests.length > requests, '到点后接着念下一段')
    assert.equal(narrator.requests.at(-1)!.text, '最后一段正文。')
  } finally {
    mock.timers.reset()
    await invoke('save-settings', { docSpeechMode: 'ai' })
  }
})

/** 带图的文档：第一段正文配一张本地图，第二段收尾。 */
function writePictureDoc(name: string): string {
  const file = path.join(authorized, name)
  writeFileSync(path.join(authorized, '架构.png'), 'PNG')
  writeFileSync(file, `## 架构\n\n系统分三层。\n\n![总体架构](架构.png)\n\n## 结尾\n\n${name}讲完了。\n`, 'utf8')
  return file
}
const scriptOf = (index: number) => (outline().sections[index] as { script?: { state: string; text: string; edited: boolean } }).script

/** 最近一次派发时捎给合成进程提前备料的句子。 */
function preparedNext(): string[] {
  const command = [...audioCommands].reverse().find(item => item.speak) as { speak: { next?: Array<{ b64: string }> } } | undefined
  return (command?.speak.next ?? []).map(item => Buffer.from(item.b64, 'base64').toString('utf8'))
}

test('原文朗读模式：开场白和每一段播放时，下一段开头已经在合成；跳过空段，最后一段不再备', async () => {
  const file = path.join(authorized, '连着讲.md')
  writeFileSync(file, '第一段正文。\n\n## 图\n\n![架构](缺.png)\n\n## 结尾\n\n最后一段正文。\n', 'utf8')
  await invoke('save-settings', { docSpeechMode: 'source' })
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    assert.ok(preparedNext().includes('第一段正文。'), '开场白还在念，第一段就该开始合成')
    await until(() => scriptOf(1)?.state === 'unsupported', '备课结束')
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '第一段开口')
    assert.deepEqual(preparedNext(), ['这段是图片，我跳过，请大家看屏幕自行看一下。'])
    assert.equal(chats.length, 0)
    const second = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > second, '第二段开口')
    assert.deepEqual(preparedNext(), ['最后一段正文。'])
    finishSentence()
    await nextTurn()
    mock.timers.tick(10_000)
    await until(() => narrator.requests.at(-1)!.text === '最后一段正文。', '最后一段开口')
    assert.deepEqual(preparedNext(), [])
  } finally { mock.timers.reset(); await invoke('save-settings', { docSpeechMode: 'ai' }) }
})
test('幻灯片讲解：真正出声那一刻才亮出对应的块，对不上就不亮，停讲后撤掉', async () => {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  const block = (text: string, x: number, y: number, size = 1800): string =>
    `<p:sp><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="3048000" cy="685800"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="${size}"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
  zip.file('ppt/slides/slide1.xml', `<p:sld><p:cSld><p:spTree>${block('提醒怎么工作', 0, 0, 3600)}${block('到点先发桌面通知', 0, 2743200)}${block('没有回应就继续催办', 6096000, 2743200)}</p:spTree></p:cSld></p:sld>`)
  const file = path.join(authorized, '提醒.pptx')
  writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }))
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    officeView.focused.length = 0
    deliver({ started: { id: playing!.id } })
    assert.deepEqual(officeView.focused, [], '开场白不属于任何一页')
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before && playing !== null, '第一页开口')
    assert.deepEqual(officeView.focused.filter(Boolean), [], '还没出声不亮')
    const boxes: unknown[] = []
    for (let i = 0; i < 6 && playing; i++) {
      deliver({ started: { id: playing.id } })
      boxes.push(officeView.focused.at(-1))
      if (/催办/u.test(playingText())) break
      finishSentence()
      await nextTurn()
    }
    const last = boxes.at(-1) as { page: number; box: number[] }
    assert.equal(last.page, 1)
    assert.deepEqual(last.box.map(value => Math.round(value * 100) / 100), [0.5, 0.4, 0.25, 0.1])
    assert.ok(boxes.length > 1 && boxes.every(Boolean), '每一句都对得上')
    await prompt('结束讲解')
    assert.equal(officeView.focused.at(-1), null)
  } finally { await invoke('save-settings', { docSpeechMode: 'ai' }); rmSync(file, { force: true }) }
})
test('备课：开讲前把图写成讲稿，讲到时正文接讲稿，不说"我跳过"；画面确实发给了模型', async () => {
  const file = writePictureDoc('备课样本.md')
  docScriptReply = () => ({ ok: true, text: '从左往右看，入口在最左边。', covers: ['image'] })
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    await until(() => scriptOf(0)?.state === 'ready', '开场白没念完，讲稿已备好')
    assert.equal(docScriptRequests.length, 1, '只有带图的段需要备课')
    assert.equal(docScriptRequests[0]!.images.length, 1)
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '第一段开口')
    assert.equal(narrator.requests.at(-1)!.text, '系统分三层。\n从左往右看，入口在最左边。')
    assert.equal(chats.length, 0, '备课不走聊天会话')
  } finally { await invoke('save-settings', { docSpeechMode: 'ai' }) }
})

test('备课：模型看不了图时按原来的来，请大家自己看屏幕', async () => {
  const file = writePictureDoc('看不了图.md')
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    await until(() => scriptOf(0)?.state === 'unsupported', '备课得知模型看不了图')
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '第一段开口')
    assert.equal(narrator.requests.at(-1)!.text, '系统分三层。\n这段是图片，我跳过，请大家看屏幕自行看一下。')
  } finally { await invoke('save-settings', { docSpeechMode: 'ai' }) }
})

test('备课：面板上改过的讲稿就是讲出来的那份', async () => {
  const file = writePictureDoc('改稿样本.md')
  docScriptReply = () => ({ ok: true, text: '模型写的。', covers: ['image'] })
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    assert.equal((await invoke('doc-explain', file, 0, true, '讲解助理')).ok, true)
    await until(() => scriptOf(0)?.state === 'ready', '讲稿已备好')
    assert.equal((await invoke('doc-script-save', 0, '我自己改的。')).ok, true)
    assert.equal(scriptOf(0)?.edited, true)
    assert.equal((await invoke('doc-script-save', 99, '越界')).ok, false)
    const before = narrator.requests.length
    finishSentence()
    await until(() => narrator.requests.length > before, '第一段开口')
    assert.equal(narrator.requests.at(-1)!.text, '系统分三层。\n我自己改的。')
  } finally { await invoke('save-settings', { docSpeechMode: 'ai' }) }
})

test('备课：不出声只打开文档时不自动花模型调用，点"先备课"才写', async () => {
  const file = writePictureDoc('先备课.md')
  docScriptReply = () => ({ ok: true, text: '讲图。', covers: ['image'] })
  await invoke('save-settings', { docSpeechMode: 'source' })
  try {
    assert.equal((await invoke('doc-explain', file, 0, false)).ok, true)
    await nextTurn()
    assert.equal(docScriptRequests.length, 0)
    assert.equal((await invoke('doc-script-prepare')).ok, true)
    await until(() => scriptOf(0)?.state === 'ready', '讲稿已备好')
  } finally { await invoke('save-settings', { docSpeechMode: 'ai' }) }
})

test('回答结束后明确说「继续」：立刻续讲，且这句话不发给模型', async () => {
  await answer(await startExplanation())
  assert.equal(finishSentence(), '先说明授权范围。')
  // 第 2 段正在播时插话打断。
  send('barge-in-detected')
  await nextTurn()
  send('speech-stop', true)
  await nextTurn()
  const asking = prompt('这个目录为什么只读？', true)
  const question = await chatAt(1)
  await answer(question, '只读是为了避免误改原始资料。')
  assert.equal((await asking).ok, true)
  assert.equal(finishSentence(), '只读是为了避免误改原始资料。')
  assertQaWaiting('只读是为了避免误改原始资料。')

  // 等待窗口里明确说"继续"可立刻续讲。
  const chatsBefore = chats.length
  const reply = await prompt('继续', true)
  assert.equal(reply.ok, true)
  assert.equal(chats.length, chatsBefore, '"继续"是给讲解链的指令，不该发给模型')
  await until(() => narrator.requests.at(-1)?.utteranceId.startsWith('doc:') === true, '立刻续讲')
  assert.equal(narrator.requests.at(-1)?.fromIndex, 1)
  finishSentence()
  send('speech-stop')
  await nextTurn()
})

/**
 * 真机 bug 回归：一句话触发"建会议 + 开始讲解"时，模型调工具的那一刻总助理正在念
 * "下面请小会来为大家讲这份文档"。讲解不能插进来把这句回复掐掉（那样用户只听到快嘴、
 * 正文一个字都没有），要排队等它念完。
 */
test('总助理回复还在念时触发讲解：先挂起，回复念完才讲第一段', async () => {
  const asking = prompt('这个目录为什么只读？', true)
  const chat = await chatAt(0)
  chat.resolve({ ok: true, reply: '下面请小会来为大家讲这份文档。' })
  assert.equal((await asking).ok, true)
  await nextTurn()
  assert.equal(narrator.isSpeaking(), true, '总助理正在念介绍')
  const before = narrator.requests.length

  // 模型调工具 → 讲解被启动（这就是 installDocTalk 真实发生的那一刻）。
  const started = await invoke<{ ok: boolean }>('doc-explain', documentPath, 0, true)
  assert.equal(started.ok, true)
  assert.equal(narrator.requests.length, before, '回复还在念：讲解必须先挂起，不能插进来')
  assert.equal(narrator.isSpeaking(), true, '回复不能被讲解掐断（掐断后正文一个增量都不会播）')

  // 回复念完，这才轮到开场白与第一段。
  assert.equal(finishSentence(), '下面请小会来为大家讲这份文档。')
  await until(() => narrator.requests.at(-1)!.utteranceId.startsWith('doc-outline:'), '回复念完才念开场白')
  assert.equal(finishSentence(), '《讲解样本》共 3 段，讲完大约 1 分钟。')
  await until(() => chats.length >= 2, '开场白念完才去要第一段讲解')
  assert.equal(chats.length, 2)
  await prompt('结束讲解')
})

test('挂起的讲解被停止后不会再自己开始', async () => {
  const asking = prompt('这个目录为什么只读？', true)
  const chat = await chatAt(0)
  chat.resolve({ ok: true, reply: '下面请小会来为大家讲这份文档。' })
  assert.equal((await asking).ok, true)
  await nextTurn()
  const before = narrator.requests.length
  assert.equal((await invoke<{ ok: boolean }>('doc-explain', documentPath, 0, true)).ok, true)
  assert.equal(narrator.requests.length, before, '先挂起')

  // 用户按停（口令/按钮同一入口）：挂起项必须作废。
  send('speech-stop')
  await nextTurn()
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(narrator.requests.length, before, '停了就不许再自己开口念开场白')
  assert.equal(chats.length, 1, '也不许去要第一段的讲解')
})

test('唤醒应答走 narrator（ephemeral），和回复共用同一条传输', async () => {
  const before = narrator.requests.length
  send('speech-local', '我在呢，说吧。')
  await until(() => narrator.requests.length > before, '唤醒应答进 narrator 队列')
  const request = narrator.requests.at(-1)!
  assert.match(request.utteranceId, /^wake-/, '唤醒应答有自己的 utteranceId')
  assert.equal(request.text, '我在呢，说吧。')
  // 关键：它和回复走同一个播放队列（音色/音量因此一致），且不进会话 / 记忆 / 纪要。
  assert.equal(request.ephemeral, true, '唤醒应答是过场话，不进会话')
  finishSentence()
  await until(() => sent('wake-greeting-finished').length > 0, '播完要解锁界面开麦')
})

test('桌面命令 workbench.open：合法页打开工作台并回执，非法页如实拒绝', async () => {
  desktopReplies.length = 0
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '开待办页', command: 'workbench.open',
    payload: { page: 'todo' }, expiresAt: Date.now() + 5000 } })
  for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '开待办页'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  const ok = desktopReplies.find(item => item.id === '开待办页')
  assert.equal(ok?.ok, true)
  assert.deepEqual(ok?.result, { page: 'todo' })
  // 走的是既有的 openSettings：渲染层收到 settings-open 'todo'。
  assert.equal(sent<string>('settings-open').at(-1), 'todo')

  // 非法页：拒绝并说明，窗口不该被切走。
  const before = sent<string>('settings-open').length
  bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id: '开错页', command: 'workbench.open',
    payload: { page: '首页' }, expiresAt: Date.now() + 5000 } })
  for (let i = 0; i < 30 && !desktopReplies.some(item => item.id === '开错页'); i++) await new Promise(resolve => setTimeout(resolve, 10))
  const bad = desktopReplies.find(item => item.id === '开错页')
  assert.equal(bad?.ok, false)
  assert.match(bad?.error ?? '', /要打开工作台的哪一页/)
  assert.equal(sent<string>('settings-open').length, before, '参数不对不能把窗口切走')
})

test('桌面命令 meeting.count：按 from-to 数今天的会议，没开会就是 0', async () => {
  const send = async (id: string, payload: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown } | undefined> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'meeting.count', payload, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)
  }
  const now = Date.now()
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0)

  // 今天还没开过会：回 0（不是失败）。
  const before = await send('数会议-空', { from: dayStart.getTime(), to: now + 1 })
  assert.equal(before?.ok, true)
  const emptyCount = (before?.result as { count: number }).count
  assert.equal(typeof emptyCount, 'number')

  // 开一场会，再数一次：正好 +1。
  const prepared = await prepareMeetingPresentation('数会议用')
  try {
    const after = await send('数会议-有', { from: dayStart.getTime(), to: Date.now() + 1 })
    assert.equal((after?.result as { count: number }).count, emptyCount + 1)
    // 时间窗不含它：回 0，证明 from/to 真的在过滤，不是把整库数出来。
    const windowed = await send('数会议-窗外', { from: 0, to: 1 })
    assert.equal((windowed?.result as { count: number }).count, 0)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('桌面命令 meeting.list：按时间窗列出今天的会议，含名称与状态', async () => {
  const ask = async (id: string, payload: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown } | undefined> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'meeting.list', payload, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)
  }
  const now = Date.now()
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0)
  // limit 给到 50：本文件前面的用例可能已经开了若干场会，用默认 10 会撞上列表上限，
  // 于是"多了一场"这件事在计数上看不出来（10 → 10）。
  const first = await ask('列会议-空', { from: dayStart.getTime(), to: now + 1, limit: 50 })
  assert.equal(first?.ok, true, '没开会也要成功回包，而不是报错')
  const before = first.result as { meetings: unknown[] }
  // 这个 e2e 文件里前面的用例可能已经开过会（共用同一个 store），所以只校验形状与增量，
  // 不断言"一定是空数组"——那会随用例顺序变化。
  assert.ok(Array.isArray(before.meetings))

  // 会议名由 startMeeting 的 consent 决定（这个夹具里是固定的"隔离会议"），所以不按名字认，
  // 只按"比开录前多一场"来认 —— 库里可能还有别的用例留下的会议。
  const prepared = await prepareMeetingPresentation('列会议用')
  try {
    const after = (await ask('列会议-有', { from: dayStart.getTime(), to: Date.now() + 1, limit: 50 }))?.result as {
      meetings: Array<{ startedAt: number; name: string; state: string }>
    }
    assert.equal(after.meetings.length, before.meetings.length + 1, '开完会列表应多一场')
    for (const item of after.meetings) {
      assert.equal(typeof item.startedAt, 'number')
      assert.equal(typeof item.name, 'string')
      assert.equal(typeof item.state, 'string')
    }
    // limit 生效：列表最多 1 条。
    const limited = (await ask('列会议-限', { from: dayStart.getTime(), to: Date.now() + 1, limit: 1 }))?.result as { meetings: unknown[] }
    assert.equal(limited.meetings.length, 1)
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('桌面命令 settings.summary：纯读三行真值，跑完设置一个字节都没变', async () => {
  const settingsFile = path.join(sandbox, 'electron-userData', 'settings.json')
  const prefsFile = path.join(sandbox, 'electron-userData', 'audio-prefs.json')
  const snapshot = (): { settings: string | null; prefs: string | null } => ({
    settings: existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : null,
    prefs: existsSync(prefsFile) ? readFileSync(prefsFile, 'utf8') : null,
  })
  const before = snapshot()

  const ask = async (id: string): Promise<{ ok: boolean; result?: unknown } | undefined> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'settings.summary', payload: {}, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)
  }
  const first = await ask('读设置-1')
  assert.equal(first?.ok, true)
  const result = first.result as { wakeEnabled: boolean; readReplies: boolean; docSpeechMode: string }
  assert.equal(typeof result.wakeEnabled, 'boolean')
  assert.equal(typeof result.readReplies, 'boolean')
  assert.equal(result.docSpeechMode === 'ai' || result.docSpeechMode === 'source', true)
  assert.equal('hoverToolbar' in result, false, '主进程没有这个设置，不许编一个字段出来')

  // 纯读：两次调用结果一致；跑完之后磁盘上的两份设置文件与跑之前逐字节相同。
  const second = await ask('读设置-2')
  assert.deepEqual(second?.result, first.result, '只读命令应当幂等')
  assert.deepEqual(snapshot(), before, '命令不得写 settings.json / audio-prefs.json')
})

test('桌面命令 meeting.history：历史列表形状、limit 生效、空库不报错', async () => {
  const ask = async (id: string, payload: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown } | undefined> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'meeting.history', payload, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)
  }
  const empty = await ask('历史-空库前', { limit: 20 })
  assert.equal(empty?.ok, true, '查询本身必须成功，空库只是空数组')

  const prepared = await prepareMeetingPresentation('历史列表用')
  try {
    const after = (await ask('历史-有', { limit: 20 }))?.result as {
      meetings: Array<Record<string, unknown>>
    }
    const mine = after.meetings.find(item => item.id === prepared.meetingId)
    assert.ok(mine !== undefined, '刚开的会议必须出现在历史里')
    assert.deepEqual(Object.keys(mine).sort(), [
      'endedAt', 'id', 'integrityStatus', 'name', 'retentionDays', 'sources', 'startedAt', 'transcriptStatus',
    ].sort())
    assert.equal(typeof mine.name, 'string')
    assert.equal(typeof mine.startedAt, 'number')
    assert.equal(mine.sources === 'mic' || mine.sources === 'mic+loopback', true)
    assert.equal(typeof mine.retentionDays, 'number')
    assert.equal(['转写失败', '未转写', '已转写', '部分转写', '状态未知'].includes(String(mine.transcriptStatus)), true)

    const limited = (await ask('历史-限', { limit: 1 }))?.result as { meetings: unknown[] }
    assert.equal(limited.meetings.length, 1, 'limit 生效')
  } finally { await finishAudioMeeting(prepared.meetingId) }
})

test('桌面命令 settings.set：三项各写一次并回读一致，非法值一个字节都不写', async () => {
  const settingsFile = path.join(sandbox, 'electron-userData', 'settings.json')
  const prefsFile = path.join(sandbox, 'electron-userData', 'audio-prefs.json')
  const snap = (): string => `${existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : ''}|${existsSync(prefsFile) ? readFileSync(prefsFile, 'utf8') : ''}`

  const set = async (id: string, key: unknown, value: unknown): Promise<{ ok: boolean; result?: unknown; error?: unknown } | undefined> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'settings.set', payload: { key, value }, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)
  }
  const read = async (id: string): Promise<Record<string, unknown>> => {
    bridgeCallbacks.onEvent?.({ type: 'desktop/command', payload: { id, command: 'settings.summary', payload: {}, expiresAt: Date.now() + 5000 } })
    for (let i = 0; i < 50 && !desktopReplies.some(item => item.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10))
    return desktopReplies.find(item => item.id === id)?.result as Record<string, unknown>
  }

  // broadcast=all → readReplies=true；回读一致
  assert.equal((await set('设-播报', 'broadcast', 'all'))?.ok, true)
  assert.equal((await read('读-播报')).readReplies, true)
  assert.equal((await set('设-播报2', 'broadcast', 'voice'))?.ok, true)
  assert.equal((await read('读-播报2')).readReplies, false)

  // docSpeech=ai → docSpeechMode='ai'；回读一致
  assert.equal((await set('设-讲解', 'docSpeech', 'ai'))?.ok, true)
  assert.equal((await read('读-讲解')).docSpeechMode, 'ai')
  assert.equal((await set('设-讲解2', 'docSpeech', 'source'))?.ok, true)
  assert.equal((await read('读-讲解2')).docSpeechMode, 'source')

  // wake=off 可写；wake=on 在隔离环境没有唤醒模型，必须如实报错而不是假装成功。
  assert.equal((await set('设-唤醒关', 'wake', 'off'))?.ok, true)
  assert.equal((await read('读-唤醒关')).wakeEnabled, false)
  const wakeOn = await set('设-唤醒开', 'wake', 'on')
  assert.equal(wakeOn?.ok, false, '唤醒起不来时不能报成功')
  assert.match(String(wakeOn?.error ?? ''), /唤醒没能启动/)

  // 非法 key / 值：拒绝，且两份设置文件逐字节未变。
  const before = snap()
  for (const [key, value] of [['nope', 'on'], ['wake', 'maybe'], ['broadcast', 'on'], ['docSpeech', '全部']] as const) {
    const bad = await set(`非法-${key}-${value}`, key, value)
    assert.equal(bad?.ok, false, `${key}=${value} 应被拒`)
    assert.match(String(bad?.error ?? ''), /不支持的设置项/)
  }
  assert.equal(snap(), before, '非法值不得写盘')
})
