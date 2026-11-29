/**
 * 跨平台桌面无障碍通道：包一层 [agent-desktop](https://github.com/vercel-labs/agent-desktop)。
 *
 * 为什么不自己写 macOS 适配：macOS 要走 AX API（Objective-C/Swift），Linux 要走 AT-SPI，
 * 自己维护三套原生代码既不可测也不现实。agent-desktop 已经把三平台统一成同一套 CLI 契约
 * （snapshot 出无障碍树 + `@snapshot:eN` ref，默认 headless 语义投递，不移动指针、不抢焦点），
 * 我们只做"定位二进制 → 调命令 → 把 JSON 转成模型好读的形状"。
 *
 * 本机没有安装时不报错崩掉：由工具层给出安装指引（macOS: brew / npm，Windows/Linux: npm）。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface NativeError {
  code?: string
  message?: string
  suggestion?: string
  disposition?: { delivery?: string; retry?: string }
  recovery?: Record<string, unknown>
}
export interface NativeEnvelope {
  version?: string
  ok: boolean
  command?: string
  data?: unknown
  error?: NativeError
  format?: string
  width?: number
  height?: number
  scale_factor?: number
}
export interface NativeBounds { x: number; y: number; width: number; height: number }
export interface NativeNode {
  role?: string
  role_description?: string
  subrole?: string
  name?: string
  value?: string
  ref_id?: string
  available_actions?: string[]
  states?: string[]
  bounds?: NativeBounds
  children?: NativeNode[]
  children_count?: number
}
export interface NativeRef {
  index: number
  ref: string
  role: string
  name: string
  value: string
  actions: string[]
  bounds?: NativeBounds
}
export interface NativeSnapshot {
  app: string
  snapshotId: string
  windowId: string | null
  windowTitle: string
  complete: boolean
  refCount: number
  /** 实际展示给模型的行数（已过滤 0×0 节点并截断）。 */
  shown: number
  controls: string[]
  refs: NativeRef[]
}
export interface NativeScreenshot {
  pngBase64: string
  width: number
  height: number
  format: string
}

export type NativeAction = 'click' | 'double_click' | 'right_click' | 'set_value' | 'type' | 'select'
  | 'toggle' | 'check' | 'uncheck' | 'expand' | 'collapse' | 'focus' | 'clear' | 'scroll_to'

const ACTION_COMMAND: Record<NativeAction, string> = {
  click: 'click',
  double_click: 'double-click',
  right_click: 'right-click',
  set_value: 'set-value',
  type: 'type',
  select: 'select',
  toggle: 'toggle',
  check: 'check',
  uncheck: 'uncheck',
  expand: 'expand',
  collapse: 'collapse',
  focus: 'focus',
  clear: 'clear',
  scroll_to: 'scroll-to',
}
/** 通过标准输入传文本，避免命令行引号、空格、中文被 shell 改写；也避开参数长度上限。 */
const STDIN_ACTIONS = new Set<NativeAction>(['set_value', 'type'])
const REF_PATTERN = /^@[a-z0-9]+:e\d+$/u

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const string = (value: unknown): string => typeof value === 'string' ? value : ''

/** 各平台的包内二进制名；npm 安装时二进制跟着包走，比走 PATH 的 .cmd 启动器更稳。 */
export function nativeBinaryNames(platform: string, arch: string): string[] {
  const suffix = platform === 'win32' ? '.exe' : ''
  const normalized = arch === 'arm64' ? 'arm64' : 'x64'
  return [`agent-desktop-${platform}-${normalized}${suffix}`]
}

/**
 * 找到 agent-desktop 可执行文件。
 *
 * 顺序：显式环境变量 → npm 包内二进制（全局 / npx 缓存 / 项目内）→ PATH 命令名。
 * 返回 `null` 表示没装；返回裸命令名表示交给 PATH 解析（spawn 失败时工具层会提示安装）。
 */
export function locateAgentDesktop(options: {
  platform?: string
  arch?: string
  env?: NodeJS.ProcessEnv
  exists?(file: string): boolean
  readdir?(dir: string): string[]
} = {}): string | null {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const env = options.env ?? process.env
  const exists = options.exists ?? existsSync
  const readdir = options.readdir ?? (dir => readdirSync(dir))
  const explicit = string(env.AGENT_DESKTOP_BIN)
  if (explicit && exists(explicit)) return explicit
  const names = nativeBinaryNames(platform, arch)
  // 按目标平台拼路径：在 Windows 上测试 macOS 分支时也要用 '/' 而不是 '\\'。
  const join = (platform === 'win32' ? path.win32 : path.posix).join
  const tryDir = (dir: string): string | null => {
    for (const name of names) {
      const file = join(dir, name)
      if (exists(file)) return file
    }
    return null
  }
  const roots: string[] = []
  const home = env.HOME || env.USERPROFILE || os.homedir()
  const appData = env.APPDATA || ''
  const localAppData = env.LOCALAPPDATA || ''
  if (platform === 'win32') {
    if (appData) roots.push(join(appData, 'npm', 'node_modules', 'agent-desktop', 'bin'))
    if (localAppData) {
      // npx 的缓存目录：_npx/<hash>/node_modules/agent-desktop/bin
      const npx = join(localAppData, 'npm-cache', '_npx')
      try {
        for (const entry of readdir(npx)) roots.push(join(npx, entry, 'node_modules', 'agent-desktop', 'bin'))
      } catch { /* 没跑过 npx 就没有这个目录 */ }
    }
  } else {
    roots.push('/opt/homebrew/lib/node_modules/agent-desktop/bin')
    roots.push('/usr/local/lib/node_modules/agent-desktop/bin')
    roots.push(join(home, '.npm-global', 'lib', 'node_modules', 'agent-desktop', 'bin'))
    const npx = join(home, '.npm', '_npx')
    try {
      for (const entry of readdir(npx)) roots.push(join(npx, entry, 'node_modules', 'agent-desktop', 'bin'))
    } catch { /* 同上 */ }
  }
  roots.push(join(process.cwd(), 'node_modules', 'agent-desktop', 'bin'))
  for (const root of roots) {
    const found = tryDir(root)
    if (found) return found
  }
  return 'agent-desktop'
}

export interface NativeDesktopOptions {
  bin?: string | null
  platform?: string
  env?: NodeJS.ProcessEnv
  /** 注入用：测试里替换 spawn。 */
  spawn?: typeof spawn
  /** 注入用：定位不到二进制时可以显式传 null 模拟"未安装"。 */
  locate?: () => string | null
}

export class NativeDesktop {
  private readonly options: NativeDesktopOptions
  private resolved: string | null | undefined
  constructor(options: NativeDesktopOptions = {}) { this.options = options }
  get platform(): string { return this.options.platform ?? process.platform }

  /** 可执行文件路径；null 表示没找到（调用方据此给出安装指引）。 */
  get bin(): string | null {
    if (this.resolved === undefined) {
      if (this.options.bin !== undefined) this.resolved = this.options.bin
      else if (this.options.locate) this.resolved = this.options.locate()
      else this.resolved = locateAgentDesktop({ platform: this.platform, env: this.options.env })
    }
    return this.resolved
  }
  get available(): boolean { return this.bin !== null }

  /**
   * 调一次 CLI，拿一行 JSON envelope。
   *
   * agent-desktop 的约定：stdout 只放一个 envelope；stderr 是日志。超时或取消都结束进程，
   * 调用方据此报"结果不明、不要自动重试"。
   */
  async run(args: string[], options: { signal?: AbortSignal; input?: string; timeoutMs?: number } = {}): Promise<NativeEnvelope> {
    const bin = this.bin
    if (!bin) throw new NativeUnavailableError()
    if (options.signal?.aborted) throw new Error('请求已取消，未执行')
    const start = this.options.spawn ?? spawn
    const timeoutMs = options.timeoutMs ?? 20_000
    return await new Promise<NativeEnvelope>((resolve, reject) => {
      const child = start(bin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: this.options.env })
      let out = '', err = '', settled = false
      const finish = (work: () => void): void => { if (settled) return; settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort); work() }
      const abort = (): void => finish(() => { try { child.kill() } catch { /* 已退出 */ } reject(new Error('请求已取消；动作可能已执行，请先核对界面')) })
      const timer = setTimeout(() => finish(() => { try { child.kill() } catch { /* 已退出 */ } reject(new Error(`agent-desktop ${args[0] ?? ''} 超时（${timeoutMs}ms）；动作可能已执行，请先核对界面`)) }), timeoutMs)
      options.signal?.addEventListener('abort', abort, { once: true })
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => { if (out.length < 4_000_000) out += chunk })
      child.stderr?.on('data', (chunk: string) => { if (err.length < 8000) err += chunk })
      child.on('error', (error: Error) => finish(() => reject(error)))
      child.on('close', () => finish(() => {
        const line = out.trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? ''
        try {
          const envelope = object(JSON.parse(line))
          if (!envelope || typeof envelope.ok !== 'boolean') throw new Error('缺少 ok 字段')
          resolve(envelope as unknown as NativeEnvelope)
        } catch {
          reject(new Error(`agent-desktop 返回无法解析${err.trim() ? `：${err.trim().slice(0, 300)}` : ''}`))
        }
      }))
      if (child.stdin) {
        child.stdin.on('error', () => { /* 退出回执统一在 close 处理 */ })
        child.stdin.end(options.input ?? '')
      }
    })
  }

  /** 把错误 envelope 转成一句给模型看的话：带错误码和"是否可安全重试"。 */
  static describe(envelope: NativeEnvelope): string {
    const error = envelope.error ?? {}
    const code = string(error.code) || 'UNKNOWN'
    const message = string(error.message) || '操作失败'
    const retry = error.disposition?.retry === 'safe' ? '；可重试（先重新 snapshot）' : '；不要自动重试'
    return `[${code}] ${message}${retry}`
  }

  async status(): Promise<NativeEnvelope> { return await this.run(['status'], { timeoutMs: 15_000 }) }

  /**
   * 读无障碍快照。`--include-bounds` 让模型能看到控件位置（换算截图坐标用），`-i` 只留可操作元素，
   * `--compact` 折叠无名单子节点，避免把整棵树塞给模型。
   */
  async snapshot(app: string, options: { maxDepth?: number; windowId?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<NativeSnapshot> {
    const args = ['snapshot', '--app', app, '-i', '--compact', '--include-bounds',
      '--max-depth', String(Math.min(Math.max(options.maxDepth ?? 8, 1), 20)), '--timeout-ms', String(options.timeoutMs ?? 8000)]
    if (options.windowId) args.push('--window-id', options.windowId)
    const envelope = await this.run(args, { signal: options.signal, timeoutMs: (options.timeoutMs ?? 8000) + 12_000 })
    if (!envelope.ok) throw new Error(NativeDesktop.describe(envelope))
    const data = object(envelope.data) ?? {}
    const window = object(data.window) ?? {}
    const tree = object(data.tree)
    if (!tree) throw new Error('快照缺少 tree')
    const refs: NativeRef[] = []
    const walk = (node: NativeNode): void => {
      const ref = string(node.ref_id)
      if (REF_PATTERN.test(ref)) {
        const actions = Array.isArray(node.available_actions) ? node.available_actions.filter(item => typeof item === 'string') as string[] : []
        refs.push({ index: refs.length, ref, role: string(node.role), name: string(node.name), value: string(node.value),
          actions, ...(node.bounds ? { bounds: node.bounds } : {}) })
      }
      for (const child of node.children ?? []) walk(child)
    }
    walk(tree as NativeNode)
    const controls = formatControls(refs, { maxLines: 150 })
    return {
      app: string(data.app) || app,
      snapshotId: string(data.snapshot_id),
      windowId: string(window.id) || null,
      windowTitle: string(window.title),
      complete: data.complete !== false,
      refCount: refs.length,
      shown: controls.length,
      controls,
      refs,
    }
  }

  /** 按 ref 执行一次元素动作。文本走 stdin，避免命令行转义问题。 */
  async act(action: NativeAction, ref: string, options: { text?: string; signal?: AbortSignal } = {}): Promise<NativeEnvelope> {
    if (!REF_PATTERN.test(ref)) throw new Error('ref 必须是快照里返回的 @<snapshot_id>:eN 形式')
    const command = ACTION_COMMAND[action]
    if (!command) throw new Error(`不支持的桌面动作：${action}`)
    const text = options.text ?? ''
    if (STDIN_ACTIONS.has(action)) {
      if (text.length > 4000) throw new Error('文本不能超过 4000 字')
      const args = [command, ref, '--stdin']
      if (action === 'set_value') args.push('--timeout-ms', '12000')
      return await this.run(args, { signal: options.signal, input: text, timeoutMs: 20_000 + text.length * 40 })
    }
    if (action === 'select') {
      if (!text) throw new Error('select 需要 value：要选中的选项文本')
      if (text.length > 200) throw new Error('选项文本不能超过 200 字')
      return await this.run([command, ref, text], { signal: options.signal, timeoutMs: 20_000 })
    }
    return await this.run([command, ref], { signal: options.signal, timeoutMs: 20_000 })
  }

  /** 全局按键（不绑定元素），例如 enter、ctrl+s、alt+tab。 */
  async press(keys: string, signal?: AbortSignal): Promise<NativeEnvelope> {
    if (!/^[\w+\-]+$/u.test(keys) || keys.length > 40) throw new Error('keys 写法示例：enter、tab、esc、ctrl+s、alt+tab')
    return await this.run(['press', keys], { signal, timeoutMs: 15_000 })
  }

  async screenshot(options: { app?: string; screen?: number; windowId?: string; signal?: AbortSignal } = {}): Promise<NativeScreenshot> {
    const args = ['screenshot']
    if (options.windowId) args.push('--window-id', options.windowId)
    else if (options.app) args.push('--app', options.app)
    else args.push('--screen', String(options.screen ?? 0))
    const envelope = await this.run(args, { signal: options.signal, timeoutMs: 25_000 })
    if (!envelope.ok) throw new Error(NativeDesktop.describe(envelope))
    const base64 = typeof envelope.data === 'string' ? envelope.data : ''
    if (!base64) throw new Error('截图回执缺少图片数据')
    return { pngBase64: base64, width: Number(envelope.width) || 0, height: Number(envelope.height) || 0, format: string(envelope.format) || 'png' }
  }

  async listWindows(app: string): Promise<Array<{ id: string; title: string; focused: boolean }>> {
    const envelope = await this.run(['list-windows', '--app', app], { timeoutMs: 15_000 })
    if (!envelope.ok) throw new Error(NativeDesktop.describe(envelope))
    const data = object(envelope.data) ?? {}
    const list = Array.isArray(data.windows) ? data.windows : []
    return list.map(item => {
      const window = object(item) ?? {}
      return { id: string(window.id), title: string(window.title), focused: window.focused === true }
    })
  }

  async focusWindow(target: { app?: string; title?: string; windowId?: string }): Promise<NativeEnvelope> {
    const args = ['focus-window']
    if (target.windowId) args.push('--window-id', target.windowId)
    else if (target.app) args.push('--app', target.app)
    else if (target.title) args.push('--title', target.title)
    else throw new Error('focusWindow 需要 app、title 或 windowId 之一')
    return await this.run(args, { timeoutMs: 20_000 })
  }

  async launch(app: string, options: { args?: string[]; activate?: boolean; signal?: AbortSignal } = {}): Promise<NativeEnvelope> {
    if (!app || app.length > 200) throw new Error('app 名称无效')
    const args = ['launch', app]
    if (options.activate !== false) args.push('--activate')
    for (const arg of options.args ?? []) args.push('--arg', arg)
    return await this.run(args, { signal: options.signal, timeoutMs: 40_000 })
  }
}

export class NativeUnavailableError extends Error {
  constructor() {
    super('本机还没有安装 agent-desktop（跨平台桌面无障碍通道）。macOS: brew install agent-desktop；'
      + 'Windows/Linux: npm i -g agent-desktop。装好后在设置 → 审批与核对里保持「电脑操作与截图」开启即可使用。')
    this.name = 'NativeUnavailableError'
  }
}

/** 把 ref 列表压成模型好读的行：编号、角色、名称、当前值、可执行动作、位置。 */
export function formatControls(refs: readonly NativeRef[], options: { maxLines?: number } = {}): string[] {
  const max = options.maxLines ?? 150
  const lines: string[] = []
  for (const item of refs) {
    // 浏览器窗口会带出成百上千个 0×0 的菜单项和隐藏节点：它们既点不到，也把真正的页面控件淹没。
    if (item.bounds && (item.bounds.width <= 0 || item.bounds.height <= 0)) continue
    if (!item.name && !item.value && (item.role === 'menu' || item.role === 'menuitem')) continue
    const parts = [`[${item.index}] ${item.role || 'element'}`]
    if (item.name) parts.push(`"${item.name.replace(/\s+/gu, ' ').slice(0, 100)}"`)
    if (item.value) parts.push(`value="${item.value.replace(/\s+/gu, ' ').slice(0, 80)}"`)
    if (item.actions.length) parts.push(`actions=${item.actions.join(',')}`)
    if (item.bounds) parts.push(`@(${Math.round(item.bounds.x)},${Math.round(item.bounds.y)},${Math.round(item.bounds.width)}x${Math.round(item.bounds.height)})`)
    lines.push(parts.join(' '))
    if (lines.length >= max) break
  }
  return lines
}
