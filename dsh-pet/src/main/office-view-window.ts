/**
 * docx / pptx 的逐页阅读与演示窗口。
 *
 * 与 PDF 阅读视图分开：这里只做本地 Office 渲染，不解释、不朗读、不写文件。
 * 页面字节仍由主进程经令牌交付；渲染层拿不到路径，每次换页都可让主进程重查授权与指纹。
 */
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dispatchPresentationQa, type PresentationQa, type PresentationQaActionHandler, type PresentationQaCommand } from '../shared/presentation-qa.ts'
import type { FocusBox } from './doc-focus.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
export const OFFICE_VIEW_CHANNELS = { session: 'office-view-session', bytes: 'office-view-bytes',
  image: 'office-view-image', asset: 'office-view-asset', check: 'office-view-check', close: 'office-view-close',
  fullscreen: 'office-view-fullscreen', fullscreenChanged: 'office-view-fullscreen-changed',
  command: 'office-view-command', qaAction: 'office-view-qa-action' } as const
export const OFFICE_VIEW_PARTITION = 'dsh-office-view'
export type OfficeFormat = 'docx' | 'pptx' | 'markdown'

export interface OfficeSection {
  readonly index: number
  readonly heading: string | null
  readonly text: string
  readonly pageNumber: number | null
}
export interface OfficeStart { readonly index: number; readonly pageNumber: number | null }
export interface OfficeDoc {
  readonly path: string
  readonly name: string
  readonly fingerprint: string
  readonly format: OfficeFormat
  readonly pageCount: number | null
  readonly sections?: readonly OfficeSection[]
  /** images = PowerPoint 导出的逐页图片；library = 本地库渲染。 */
  readonly mode?: 'library' | 'images'
  readonly images?: readonly Uint8Array[]
}
export interface OfficeSession {
  readonly token: string
  readonly name: string
  readonly fingerprint: string
  readonly format: OfficeFormat
  readonly pageCount: number | null
  readonly mode: 'library' | 'images'
  readonly sections: readonly OfficeSection[]
  readonly initialSection: OfficeStart | null
  readonly qa?: PresentationQa | null
}
interface Options {
  readonly pagePath?: string
  readonly preloadPath?: string
  open(target: string): Promise<{ ok: true; doc: OfficeDoc } | { ok: false; error: string }>
  read(doc: OfficeDoc): Promise<Uint8Array>
  check(doc: OfficeDoc): Promise<{ ok: true } | { ok: false; error: string }>
  /** Markdown 引用的本地图片；是否在授权范围内由主进程判断，取不到返回 null。 */
  asset?(doc: OfficeDoc, source: string): Promise<Uint8Array | null>
  /** 演讲窗口显示或聚焦后回调：主进程据此把桌宠舞台抬到演讲窗口之上。 */
  onShown?(): void
  onClosed?(doc: Pick<OfficeDoc, 'path' | 'fingerprint'>): void
  readonly onQaAction?: PresentationQaActionHandler
}

export class OfficeViewWindow {
  private readonly options: Options
  private readonly pagePath: string
  private readonly pageUrl: string
  private readonly preloadPath: string
  private win: BrowserWindow | null = null
  private doc: OfficeDoc | null = null
  private session: OfficeSession | null = null
  private qa: PresentationQa | null = null
  private initialSection: OfficeStart | null = null
  private locked = false
  private openRevision = 0

  constructor(options: Options) {
    this.options = options
    this.pagePath = options.pagePath ?? path.join(here, '../renderer/office-view.html')
    this.pageUrl = pathToFileURL(this.pagePath).href
    this.preloadPath = options.preloadPath ?? path.join(here, '../preload/office-view.cjs')
  }

  async show(target: string, start: OfficeStart | null = null, expected?: {
    readonly fingerprint: string
    allowed(): boolean
  }): Promise<{ ok: boolean; error?: string; cancelled?: true }> {
    const revision = ++this.openRevision
    const requested = () => revision === this.openRevision && (!expected || expected.allowed())
    const cancelled = { ok: false, error: '阅读请求已取消或被切换，未打开文档', cancelled: true as const }
    if (!requested()) return cancelled
    const opened = await this.options.open(target)
    if (!requested()) return cancelled
    if (!opened.ok) return opened
    if (expected) {
      if (opened.doc.path !== target || opened.doc.fingerprint !== expected.fingerprint) {
        return { ok: false, error: '文档位置或内容已变化，请重新发起讲解' }
      }
      // PowerPoint 导出可能耗时；装进窗口前再核对文件及授权，不能展示等候时已被撤销的内容。
      const checked = await this.options.check(opened.doc)
      if (!requested()) return cancelled
      if (!checked.ok) return checked
    }
    this.setQa(null)
    this.doc = opened.doc
    this.initialSection = start
    this.session = { token: randomBytes(24).toString('hex'), name: opened.doc.name, fingerprint: opened.doc.fingerprint,
      format: opened.doc.format, mode: opened.doc.mode ?? 'library', sections: opened.doc.sections ?? [],
      initialSection: start, pageCount: opened.doc.images?.length ?? opened.doc.pageCount }
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('office-view-session-changed')
      this.win.show(); this.win.focus()
      this.options.onShown?.()
      return { ok: true }
    }
    const token = this.session.token
    const created = await this.create(() => this.session?.token !== token || requested())
    return requested() ? created : cancelled
  }

  /** 讲解链同步翻页；只发段落/页码，不重新授权，视图会在换页时自行 check。 */
  gotoSection(index: number, pageNumber: number | null): void {
    if (!Number.isInteger(index) || index < 0) return
    this.initialSection = { index, pageNumber }
    if (this.session) this.session = { ...this.session, initialSection: this.initialSection }
    const win = this.win
    if (win && !win.isDestroyed()) win.webContents.send(OFFICE_VIEW_CHANNELS.command, { type: 'goto-section', sectionIndex: index, pageNumber })
  }

  isOpen(): boolean { return !!this.win && !this.win.isDestroyed() }

  /** 在某一页上亮出正在讲的那一块；null 取消。翻页和它谁先到都行，页面只在页码对上时才画。 */
  focus(target: { readonly page: number; readonly box: FocusBox } | null): void {
    if (this.isOpen()) this.win!.webContents.send(OFFICE_VIEW_CHANNELS.command, { type: 'focus', target })
  }
  bounds(): { x: number; y: number; width: number; height: number } | null {
    return this.win && !this.win.isDestroyed() ? this.win.getBounds() : null
  }
  isShowing(path: string, fingerprint: string): boolean {
    return this.isOpen() && !!this.doc && this.doc.path === path && this.doc.fingerprint === fingerprint
  }

  /** 主进程先以 isShowing 核对档案，再投影与它关联的演讲问答。 */
  setQa(state: PresentationQa | null): boolean {
    const win = this.win
    const session = this.session
    if (!win || win.isDestroyed() || !session || (state !== null && !this.options.onQaAction)) return false
    if (this.qa !== state) {
      const opening = state?.visible && (!this.qa?.visible || this.qa.sessionId !== state.sessionId)
      this.qa = state
      win.webContents.send(OFFICE_VIEW_CHANNELS.command, { type: 'qa', token: session.token, state } satisfies PresentationQaCommand)
      // 只在明确打开问答时恢复一个隐藏的阅读窗；后续增量不能抢用户的窗口或焦点。
      if (opening && (!win.isVisible() || win.isMinimized())) win.showInactive()
    }
    return true
  }

  /** 已导出的幻灯片画面，给备课用；没导出或不是这一份返回 null。 */
  pageImage(path: string, fingerprint: string, page: number): Uint8Array | null {
    return this.doc?.path === path && this.doc.fingerprint === fingerprint ? this.doc.images?.[page - 1] ?? null : null
  }

  close(notify = true): void {
    const doc = this.doc
    this.openRevision += 1
    this.closeWindow()
    if (notify && doc) this.options.onClosed?.(doc)
  }

  private closeWindow(): void {
    const win = this.win
    this.win = null
    this.doc = null
    this.session = null
    this.qa = null
    this.initialSection = null
    if (win && !win.isDestroyed()) win.close()
  }

  allowed(event: IpcMainInvokeEvent): boolean {
    try {
      const win = this.win
      return !!win && !win.isDestroyed() && event.sender === win.webContents
        && event.senderFrame !== null && event.senderFrame === event.sender.mainFrame && event.senderFrame === win.webContents.mainFrame
        && event.senderFrame.url === this.pageUrl && win.webContents.getURL() === this.pageUrl
    } catch { return false }
  }

  registerIpc(): () => void {
    ipcMain.handle(OFFICE_VIEW_CHANNELS.session, (event): OfficeSession | null =>
      this.allowed(event) && this.session ? { ...this.session, qa: this.qa } : null)
    ipcMain.handle(OFFICE_VIEW_CHANNELS.qaAction, (event, token: unknown, action: unknown, sessionId: unknown, text: unknown) => {
      if (!this.allowed(event) || !this.session || token !== this.session.token) return { ok: false, error: '阅读会话已失效，请重新打开' }
      return dispatchPresentationQa(this.options.onQaAction, this.qa, action, sessionId, text)
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.bytes, async (event, token: unknown, fingerprint: unknown): Promise<Uint8Array> => {
      if (!this.allowed(event) || !this.doc || !this.session || token !== this.session.token || fingerprint !== this.session.fingerprint) {
        throw new Error('阅读会话已失效，请重新打开')
      }
      return await this.options.read(this.doc)
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.image, async (event, token: unknown, fingerprint: unknown, index: unknown): Promise<Uint8Array> => {
      if (!this.allowed(event) || !this.doc || !this.session || token !== this.session.token || fingerprint !== this.session.fingerprint) {
        throw new Error('阅读会话已失效，请重新打开')
      }
      const images = this.doc.images ?? []
      if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= images.length) throw new Error('页码不存在')
      return images[index as number]!
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.asset, async (event, token: unknown, fingerprint: unknown, source: unknown): Promise<Uint8Array | null> => {
      if (!this.allowed(event) || !this.doc || !this.session || token !== this.session.token || fingerprint !== this.session.fingerprint
        || this.doc.format !== 'markdown' || typeof source !== 'string' || source.length > 1024) return null
      return await this.options.asset?.(this.doc, source) ?? null
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.check, async (event, token: unknown, fingerprint: unknown) => {
      if (!this.allowed(event) || !this.doc || !this.session || token !== this.session.token || fingerprint !== this.session.fingerprint) {
        return { ok: false, error: '阅读会话已失效，请重新打开' }
      }
      return await this.options.check(this.doc)
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.close, (event) => {
      if (!this.allowed(event)) return { ok: false }
      this.close()
      return { ok: true }
    })
    ipcMain.handle(OFFICE_VIEW_CHANNELS.fullscreen, (event, on: unknown) => {
      if (!this.allowed(event) || typeof on !== 'boolean') return { ok: false }
      const win = this.win
      if (!win || win.isDestroyed()) return { ok: false }
      win.setFullScreen(on)
      return { ok: true }
    })
    return () => {
      Object.values(OFFICE_VIEW_CHANNELS)
        .filter(channel => channel !== OFFICE_VIEW_CHANNELS.command && channel !== OFFICE_VIEW_CHANNELS.fullscreenChanged)
        .forEach(channel => ipcMain.removeHandler(channel))
    }
  }

  private async create(canShow: () => boolean): Promise<{ ok: boolean; error?: string; cancelled?: true }> {
    const win = new BrowserWindow({
      width: 1200, height: 800, minWidth: 720, minHeight: 520, fullscreenable: true,
      title: this.session?.name ?? '逐页阅读', show: false, autoHideMenuBar: true, backgroundColor: '#14161a',
      webPreferences: { preload: this.preloadPath, contextIsolation: true, sandbox: true, nodeIntegration: false,
        webSecurity: true, allowRunningInsecureContent: false, experimentalFeatures: false, spellcheck: false,
        partition: OFFICE_VIEW_PARTITION },
    })
    this.win = win
    win.setMenuBarVisibility(false)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.on('will-frame-navigate', event => event.preventDefault())
    win.webContents.on('will-redirect', event => event.preventDefault())
    if (!this.locked) {
      this.locked = true
      const ses = win.webContents.session
      ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
      ses.setPermissionCheckHandler(() => false)
      ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(file|data|blob|devtools):/i.test(details.url) }))
    }
    win.on('show', () => this.options.onShown?.())
    win.on('focus', () => this.options.onShown?.())
    win.on('move', () => this.options.onShown?.())
    win.on('resize', () => this.options.onShown?.())
    win.on('enter-full-screen', () => { if (!win.isDestroyed()) { win.webContents.send(OFFICE_VIEW_CHANNELS.fullscreenChanged, true); this.options.onShown?.() } })
    win.on('leave-full-screen', () => { if (!win.isDestroyed()) { win.webContents.send(OFFICE_VIEW_CHANNELS.fullscreenChanged, false); this.options.onShown?.() } })
    win.on('closed', () => {
      if (this.win !== win) return
      const doc = this.doc
      this.openRevision += 1
      this.win = null; this.doc = null; this.session = null; this.qa = null; this.initialSection = null
      if (doc) this.options.onClosed?.(doc)
    })
    try {
      await win.loadFile(this.pagePath)
      if (this.win !== win || win.isDestroyed()) return { ok: false, error: '阅读窗口已关闭', cancelled: true }
      if (!canShow()) {
        this.closeWindow()
        return { ok: false, error: '阅读请求已取消，未显示窗口', cancelled: true }
      }
      win.maximize(); win.show(); win.focus()
      return { ok: true }
    } catch (error) {
      console.log('[dsh-pet] Office 阅读窗口加载失败:', error instanceof Error ? error.message : String(error))
      if (this.win === win) this.closeWindow()
      return { ok: false, error: '阅读窗口加载失败，请检查桌宠文件' }
    }
  }
}
