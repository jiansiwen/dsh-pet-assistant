import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { pathToFileURL } from 'node:url'
import { ASSISTANT_SETTINGS_LIMITS as LIMITS, type AssistantAgentSettings, type AssistantSettingsInputs, type AssistantSettingsResult, type AssistantSettingsSection, type AssistantSettingsSnapshot } from '../assistant-settings-types.ts'

export const ASSISTANT_SETTINGS_CHANNELS = { state: 'assistant-settings-state', save: 'assistant-settings-save' } as const
/** 插件侧免审批开关的读写通道（经 owner 凭据直达 /companion/v1/approval-switches）。 */
export const ASSISTANT_APPROVAL_SWITCHES_CHANNELS = { state: 'assistant-approval-switches-state', save: 'assistant-approval-switches-save' } as const
export interface ApprovalSwitchRow { key: string; title: string; description: string; enabled: boolean }
export type ApprovalSwitchesResult = { ok: true; switches: ApprovalSwitchRow[] } | { ok: false; message: string }
/** 专属词库的读写通道；与设置共用发送方校验，但回包是列表而不是配置投影。 */
export const ASSISTANT_GLOSSARY_CHANNELS = { state: 'assistant-glossary-state', update: 'assistant-glossary-update' } as const
export type GlossaryResult =
  | { ok: true; terms: Array<{ term: string; expansion: string }> }
  | { ok: false; error: string; message: string }
/** 最近产物列表通道（只读）。 */
export const ASSISTANT_ARTIFACTS_CHANNEL = 'assistant-artifacts-state'
export type ArtifactsResult =
  | { ok: true; artifacts: Array<{ path: string; label: string; kind: string; state: 'ok' | 'missing'; createdAt: number }> }
  | { ok: false; message: string }
/** 技能读写通道。 */
export const ASSISTANT_SKILLS_CHANNELS = { state: 'assistant-skills-state', update: 'assistant-skills-update' } as const
/** 总助理记忆：列表 + 新增/修改 + 删除（只读写全局范围）。 */
export const ASSISTANT_OWNER_MEMORIES_CHANNELS = { state: 'assistant-owner-memories-state', save: 'assistant-owner-memories-save', remove: 'assistant-owner-memories-delete' } as const
export interface OwnerMemoryRow {
  id: string; kind: string; topic: string; text: string; scope: string; status: string
  sensitivity: string; revision: number; updatedAt: number; expiresAt: number | null; shared: boolean
}
export type OwnerMemoriesResult = { ok: true; records: OwnerMemoryRow[] } | { ok: false; error: string; message: string }
/** 技能证据的确认/撤回通道：作用于"还没形成技能"的样本，没有技能编号可用。 */
export const ASSISTANT_SKILL_EVIDENCE_CHANNEL = 'assistant-skills-evidence'
/** 工作时间线（只读）。 */
export const ASSISTANT_TIMELINE_CHANNEL = 'assistant-timeline-state'
export interface TimelineRow { id: string; start: number; end: number; action: string; outcome: string; project: string | null; status: string }
export type TimelineResult = { ok: true; items: TimelineRow[] } | { ok: false; message: string }
export interface SkillRow {
  id: string; assistantId: string; assistantName: string; name: string; body: string
  version: number; status: string; createdAt: number
}
export type SkillsResult = { ok: true; skills: SkillRow[]; pending?: Array<{ assistantId: string; assistantName: string; shape: string; count: number }> } | { ok: false; message: string }
const deniedGlossary = (): GlossaryResult => ({ ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' })
interface Options {
  getStageWindow(): BrowserWindow | null
  pagePath: string
  request(method: string, pathname: string, body: unknown, subject: 'owner'): Promise<{ status: number; body: unknown }>
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置数据无效')
  return value as Record<string, unknown>
}
function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('配置文字无效')
  return value
}
function integer(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error('配置数值无效')
  return value
}
function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('配置开关无效')
  return value
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('配置列表无效')
  return value.map(text)
}
function agent(value: unknown): AssistantAgentSettings {
  const input = record(value)
  return {
    name: text(input.name), persona: text(input.persona), provider: text(input.provider), model: text(input.model),
    maxTokens: integer(input.maxTokens, 1), tokenBudget: integer(input.tokenBudget),
  }
}

/** 从服务回包逐字段投影，忽略额外字段，尤其不能回传密钥或凭据。 */
export function projectAssistantSettings(value: unknown): AssistantSettingsSnapshot {
  const input = record(value)
  const wecom = record(input.wecom)
  const reminder = record(input.reminder)
  const defaultModel = input.defaultModel === null ? null : record(input.defaultModel)
  return {
    revision: integer(input.revision),
    wecom: {
      enabled: boolean(wecom.enabled), botId: text(wecom.botId), secretConfigured: boolean(wecom.secretConfigured),
      connected: boolean(wecom.connected), allowedUserIds: strings(wecom.allowedUserIds), deliverHere: strings(wecom.deliverHere),
    },
    reminder: { repeatEverySeconds: integer(reminder.repeatEverySeconds, 1) },
    agent: agent(input.agent),
    defaultModel: defaultModel === null ? null : { provider: text(defaultModel.provider), model: text(defaultModel.model) },
  }
}

function parseInput(section: AssistantSettingsSection, value: unknown): AssistantSettingsInputs[AssistantSettingsSection] {
  const input = record(value)
  const fields: Record<AssistantSettingsSection, readonly string[]> = {
    wecom: ['expectedRevision', 'enabled', 'botId', 'secret'],
    reminders: ['expectedRevision', 'repeatEverySeconds'],
    agent: ['expectedRevision', 'name', 'persona', 'provider', 'model', 'maxTokens', 'tokenBudget'],
    'wecom/reconnect': ['expectedRevision'],
  }
  if (Object.keys(input).some(key => !fields[section].includes(key))) throw new Error('不支持这个配置字段')
  const expectedRevision = integer(input.expectedRevision)
  switch (section) {
    case 'wecom': {
      const secret = input.secret === undefined ? '' : text(input.secret)
      const botId = text(input.botId).trim()
      const enabled = boolean(input.enabled)
      if (botId.length > LIMITS.botId || secret.length > LIMITS.secret || ((enabled || secret.trim()) && !botId)) throw new Error('机器人配置无效')
      return { expectedRevision, enabled, botId, ...(secret.trim() ? { secret } : {}) }
    }
    case 'reminders': {
      const repeatEverySeconds = integer(input.repeatEverySeconds, 60)
      if (repeatEverySeconds > 604800) throw new Error('提醒间隔超过范围')
      return { expectedRevision, repeatEverySeconds }
    }
    case 'agent': {
      const next = agent(input)
      if (!next.name.trim() || !!next.provider.trim() !== !!next.model.trim()
        || next.maxTokens > LIMITS.maxTokens || next.tokenBudget > LIMITS.tokenBudget
        || (['name', 'persona', 'provider', 'model'] as const).some(key => next[key].length > LIMITS[key])) throw new Error('智能体配置无效')
      return { expectedRevision, ...next }
    }
    case 'wecom/reconnect': return { expectedRevision }
  }
}

const failure = (error: string, message: string): AssistantSettingsResult => ({ ok: false, error, message })

/** 仅当前舞台的真实本地入口可以读写；请求路径和凭据身份完全由主进程固定。 */
export function registerAssistantSettings(options: Options): () => void {
  const pageURL = pathToFileURL(options.pagePath).href
  let saving = false
  let disposed = false
  const allowed = (event: IpcMainInvokeEvent): boolean => {
    try {
      const win = options.getStageWindow()
      return !disposed && !!win && !win.isDestroyed() && event.sender === win.webContents
        && event.senderFrame !== null && event.senderFrame === win.webContents.mainFrame
        && event.senderFrame === event.sender.mainFrame
        && event.senderFrame.url === pageURL && win.webContents.getURL() === pageURL
    } catch { return false }
  }
  const denied = () => failure('denied', '请求不是来自当前舞台的本地入口，未执行。')
  const call = async (event: IpcMainInvokeEvent, section?: AssistantSettingsSection, input?: unknown): Promise<AssistantSettingsResult> => {
    let result: { status: number; body: unknown }
    try {
      result = await options.request(section ? 'POST' : 'GET', `/companion/v1/settings${section ? `/${section}` : ''}`, input, 'owner')
    } catch {
      return failure('unavailable', section ? '连接中断，保存结果未知；请刷新核对，不会自动重发。' : '读取失败，请确认助理已连接后刷新。')
    }
    // 等待期间主窗口可能被替换或导航，不把配置交给新的页面。
    if (!allowed(event)) return denied()
    if (result.status === 409) return failure('conflict', '配置已被其他操作更新，请刷新后重新核对并保存。')
    if (result.status === 400 || result.status === 422) return failure('invalid_input', '保存未完成，请核对输入范围；更换机器人编号时需要同时填写新密钥。')
    if (result.status < 200 || result.status >= 300) {
      const code = result.body && typeof result.body === 'object' && !Array.isArray(result.body)
        ? (result.body as Record<string, unknown>).code : undefined
      if (result.status === 503 && code === 'DEVICE_OFFLINE') {
        return failure('unavailable', section ? '任务运行时尚未就绪或已停止；保存未确认，请刷新核对，不会自动重发。'
          : '任务运行时尚未就绪或已停止，请检查运行时后刷新。')
      }
      if (result.status === 0 && code === 'NO_OWNER_CREDENTIAL') {
        return failure('unavailable', section ? '本机确认凭据不可用；保存未确认，请刷新核对，不会自动重发。'
          : '本机确认凭据不可用，请检查助理连接后刷新。')
      }
      return failure('unavailable', section ? '保存未确认，请刷新核对配置与连接状态；不会自动重发。' : '读取失败：配置服务暂时不可用或连接异常，请检查后刷新。')
    }
    try {
      const body = record(result.body)
      if (body.ok === false) return failure('rejected', '操作未完成，请刷新配置后重试。')
      return { ok: true, state: projectAssistantSettings(body),
        ...((section === 'wecom' || section === 'wecom/reconnect') && body.message === '设置已保存，但企业微信重连失败，请检查连接状态后重试。'
          ? { message: '设置已保存，但渠道重连未完成；请稍后重新连接并刷新状态。' } : {}) }
    } catch {
      return failure('invalid_response', '配置回执不完整，请刷新核对；不会自动重发。')
    }
  }
  ipcMain.handle(ASSISTANT_SETTINGS_CHANNELS.state, async event => allowed(event) ? call(event) : denied())
  /*
   * 专属词库：与设置同一套发送方校验（只有当前舞台的本地页面能读写），
   * 但回包形状不同 —— 它是一张列表，不是一份配置投影，所以单独两个通道，
   * 不硬塞进 AssistantSettingsResult。
   */
  const glossaryCall = async (event: IpcMainInvokeEvent, body?: { term: string; expansion?: string; remove?: boolean }): Promise<GlossaryResult> => {
    let result: { status: number; body: unknown }
    try {
      result = body === undefined
        ? await options.request('GET', '/companion/v1/glossary', undefined, 'owner')
        : await options.request('POST', '/companion/v1/glossary', body, 'owner')
    } catch {
      return { ok: false, error: 'unavailable', message: '连接中断，词库暂时读不到；请确认助理已连接后刷新。' }
    }
    if (!allowed(event)) return { ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status === 400) return { ok: false, error: 'invalid_input', message: '新增术语必须写清楚它指的是什么。' }
    if (result.status < 200 || result.status >= 300) return { ok: false, error: 'unavailable', message: '词库服务暂时不可用，请刷新核对。' }
    try {
      const payload = record(result.body)
      const terms = Array.isArray(payload.terms) ? payload.terms : []
      return { ok: true, terms: terms.map(item => {
        const row = record(item)
        return { term: String(row.term ?? ''), expansion: String(row.expansion ?? '') }
      }).filter(item => item.term !== '') }
    } catch {
      return { ok: false, error: 'invalid_response', message: '词库回执不完整，请刷新核对。' }
    }
  }
  ipcMain.handle(ASSISTANT_GLOSSARY_CHANNELS.state, async event => allowed(event) ? glossaryCall(event) : deniedGlossary())
  /*
   * 工作时间线：只读，区间缺省"今天"。
   *
   * 只显示**解释过的工作事项**。原始采样（前台是哪个窗口）不入界面：
   * 它是线索不是事实，没解释过就摆上时间线，用户会以为那是"我做过的事"。
   */
  ipcMain.handle(ASSISTANT_TIMELINE_CHANNEL, async (event, from?: unknown, to?: unknown): Promise<TimelineResult> => {
    const query = new URLSearchParams()
    if (typeof from === 'number' && Number.isFinite(from)) query.set('from', String(from))
    if (typeof to === 'number' && Number.isFinite(to)) query.set('to', String(to))
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`
    let result: { status: number; body: unknown }
    try { result = await options.request('GET', `/companion/v1/timeline${suffix}`, undefined, 'owner') }
    catch { return { ok: false, message: '连接中断，时间线暂时读不到；请确认助理已连接后刷新。' } }
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status === 400) return { ok: false, message: '时间区间无效或超过 366 天，请缩小区间。' }
    if (result.status < 200 || result.status >= 300) return { ok: false, message: '时间线暂时不可用，请刷新核对。' }
    try {
      const payload = record(result.body)
      const rows = Array.isArray(payload.items) ? payload.items : []
      return { ok: true, items: rows.map(item => {
        const row = record(item)
        return {
          id: String(row.id ?? ''), start: Number(row.start ?? 0), end: Number(row.end ?? 0),
          action: String(row.action ?? ''), outcome: String(row.outcome ?? ''),
          project: row.project === null || row.project === undefined ? null : String(row.project),
          status: String(row.status ?? ''),
        }
      }).filter(item => item.id !== '') }
    } catch { return { ok: false, message: '时间线回执不完整，请刷新核对。' } }
  })
  /*
   * 技能：列表 + 三种操作（晋升/回滚/退役）。
   *
   * 回滚必须带版本号；晋升/退役作用于最新一版。技能是"这个助理自己的做法"，
   * 所以操作只影响该助理自己的注入内容，不会波及别人。
   */
  const skillsCall = async (event: IpcMainInvokeEvent, body?: Record<string, unknown>): Promise<SkillsResult> => {
    let result: { status: number; body: unknown }
    try {
      result = body === undefined
        ? await options.request('GET', '/companion/v1/skills', undefined, 'owner')
        : await options.request('POST', '/companion/v1/skills', body, 'owner')
    } catch { return { ok: false, message: '连接中断，技能库暂时读不到；请确认助理已连接后刷新。' } }
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status === 400) return { ok: false, message: '操作参数不对：回滚需要指定版本号。' }
    if (result.status < 200 || result.status >= 300) return { ok: false, message: '技能库暂时不可用，请刷新核对。' }
    try {
      const payload = record(result.body)
      const rows = Array.isArray(payload.skills) ? payload.skills : []
      const pendingRows = Array.isArray(payload.pending) ? payload.pending : []
      return { ok: true, skills: rows.map(item => {
        const row = record(item)
        return {
          id: String(row.id ?? ''), assistantId: String(row.assistantId ?? ''), assistantName: String(row.assistantName ?? ''),
          name: String(row.name ?? ''), body: String(row.body ?? ''), version: Number(row.version ?? 0),
          status: String(row.status ?? 'candidate'), createdAt: Number(row.createdAt ?? 0),
        }
      }).filter(item => item.id !== ''), pending: pendingRows.map(item => {
        const row = record(item)
        return {
          assistantId: String(row.assistantId ?? ''), assistantName: String(row.assistantName ?? ''),
          shape: String(row.shape ?? ''), count: Number(row.count ?? 0),
        }
      }).filter(item => item.shape !== '') }
    } catch { return { ok: false, message: '技能回执不完整，请刷新核对。' } }
  }
  /*
   * 总助理记忆：列表 + 新增/修改 + 删除。
   *
   * 只读写全局范围：项目/会话记忆由对话自动产生，不在编辑器里手工制造。
   */
  const ownerMemoriesCall = async (event: IpcMainInvokeEvent, body?: Record<string, unknown>, removeId?: string): Promise<OwnerMemoriesResult> => {
    let result: { status: number; body: unknown }
    try {
      result = removeId !== undefined
        ? await options.request('POST', `/companion/v1/owner/memories/${encodeURIComponent(removeId)}/delete`, body ?? {}, 'owner')
        : body === undefined
          ? await options.request('GET', '/companion/v1/owner/memories', undefined, 'owner')
          : await options.request('POST', '/companion/v1/owner/memories', body, 'owner')
    } catch {
      return { ok: false, error: 'unavailable', message: '连接中断，记忆暂时读不到；请确认助理已连接后刷新。' }
    }
    if (!allowed(event)) return { ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status === 400 || result.status === 422) return { ok: false, error: 'invalid_input', message: '记忆没有保存：请检查类型、主题和正文；正文不能为空、不超过 4000 字。' }
    if (result.status < 200 || result.status >= 300) return { ok: false, error: 'unavailable', message: '记忆服务暂时不可用，请刷新核对。' }
    try {
      const payload = record(result.body)
      const rows = Array.isArray(payload.records) ? payload.records : []
      return { ok: true, records: rows.map(item => {
        const row = record(item)
        return {
          id: String(row.id ?? ''), kind: String(row.kind ?? ''), topic: String(row.topic ?? ''),
          text: String(row.text ?? ''), scope: String(row.scope ?? 'global'), status: String(row.status ?? ''),
          sensitivity: String(row.sensitivity ?? 'normal'), revision: Number(row.revision ?? 0),
          updatedAt: Number(row.updatedAt ?? 0),
          expiresAt: row.expiresAt === null || row.expiresAt === undefined ? null : Number(row.expiresAt),
          shared: row.shared === true,
        }
      }).filter(item => item.id !== '') }
    } catch { return { ok: false, error: 'invalid_response', message: '记忆回执不完整，请刷新核对。' } }
  }
  ipcMain.handle(ASSISTANT_OWNER_MEMORIES_CHANNELS.state, async event => allowed(event)
    ? ownerMemoriesCall(event) : { ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' })
  ipcMain.handle(ASSISTANT_OWNER_MEMORIES_CHANNELS.save, async (event, input: unknown) => {
    if (!allowed(event)) return { ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' }
    try { return await ownerMemoriesCall(event, record(input)) } catch { return { ok: false, error: 'invalid_input', message: '记忆字段无效，请核对后重试。' } }
  })
  ipcMain.handle(ASSISTANT_OWNER_MEMORIES_CHANNELS.remove, async (event, id: unknown, reason: unknown) => {
    if (!allowed(event)) return { ok: false, error: 'denied', message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (typeof id !== 'string' || !id.trim()) return { ok: false, error: 'invalid_input', message: '缺少要删除的记忆编号。' }
    const input = typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 200) } : {}
    return await ownerMemoriesCall(event, input, id.trim())
  })
  ipcMain.handle(ASSISTANT_SKILLS_CHANNELS.state, async event => allowed(event) ? skillsCall(event) : { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' })
  /*
   * 技能证据：本人确认 / 撤回。
   *
   * 这是**唯一**能把"成员自报成功"的样本转正的路径 —— 四态回执那条在受管执行器里，
   * 成员任务暂时拿不到。所以这个按钮不是便利功能，是技能成形的必要一步。
   */
  ipcMain.handle(ASSISTANT_SKILL_EVIDENCE_CHANNEL, async (event, action: unknown, assistantId: unknown, shape: unknown): Promise<SkillsResult> => {
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (action !== 'verify' && action !== 'retract') return { ok: false, message: '不支持的证据操作。' }
    if (typeof assistantId !== 'string' || assistantId.trim() === '' || assistantId.length > 200) return { ok: false, message: '成员编号无效。' }
    if (typeof shape !== 'string' || shape.trim() === '' || shape.length > 120) return { ok: false, message: '同类工作的名称无效。' }
    return skillsCall(event, { action, assistantId: assistantId.trim(), shape: shape.trim() })
  })
  ipcMain.handle(ASSISTANT_SKILLS_CHANNELS.update, async (event, action: unknown, id: unknown, version: unknown): Promise<SkillsResult> => {
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (action !== 'promote' && action !== 'rollback' && action !== 'retire') return { ok: false, message: '不支持的技能操作。' }
    if (typeof id !== 'string' || id.trim() === '' || id.length > 400) return { ok: false, message: '技能编号无效。' }
    if (action === 'rollback' && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)) {
      return { ok: false, message: '回滚需要指定要回到哪一版。' }
    }
    return skillsCall(event, { action, id: id.trim(), ...(action === 'rollback' ? { version: version as number } : {}) })
  })
  /*
   * 最近产物列表：只读。含 state='missing' 的条目 —— 界面上要如实标"文件已不在"，
   * 悄悄从列表里消失会让用户以为"我记错了，它没给我做过这个"。
   */
  ipcMain.handle(ASSISTANT_ARTIFACTS_CHANNEL, async (event): Promise<ArtifactsResult> => {
    let result: { status: number; body: unknown }
    try { result = await options.request('GET', '/companion/v1/artifacts', undefined, 'owner') }
    catch { return { ok: false, message: '连接中断，产物列表暂时读不到；请确认助理已连接后刷新。' } }
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status < 200 || result.status >= 300) return { ok: false, message: '产物索引暂时不可用，请刷新核对。' }
    try {
      const payload = record(result.body)
      const rows = Array.isArray(payload.artifacts) ? payload.artifacts : []
      return { ok: true, artifacts: rows.map(item => {
        const row = record(item)
        return {
          path: String(row.path ?? ''), label: String(row.label ?? ''), kind: String(row.kind ?? 'other'),
          state: row.state === 'missing' ? 'missing' as const : 'ok' as const, createdAt: Number(row.createdAt ?? 0),
        }
      }).filter(item => item.path !== '') }
    } catch { return { ok: false, message: '产物回执不完整，请刷新核对。' } }
  })
  ipcMain.handle(ASSISTANT_GLOSSARY_CHANNELS.update, async (event, term: unknown, expansion: unknown, remove: unknown): Promise<GlossaryResult> => {
    if (!allowed(event)) return deniedGlossary()
    if (typeof term !== 'string' || term.trim() === '' || term.length > 120) return { ok: false, error: 'invalid_input', message: '术语不能为空且最长 120 字。' }
    if (remove === true) return glossaryCall(event, { term: term.trim(), remove: true })
    if (typeof expansion !== 'string' || expansion.trim() === '' || expansion.length > 2000) {
      return { ok: false, error: 'invalid_input', message: '新增术语必须写清楚它指的是什么（最长 2000 字）。' }
    }
    return glossaryCall(event, { term: term.trim(), expansion: expansion.trim() })
  })
  ipcMain.handle(ASSISTANT_SETTINGS_CHANNELS.save, async (event, section: unknown, input: unknown): Promise<AssistantSettingsResult> => {
    if (!allowed(event)) return denied()
    if (section !== 'wecom' && section !== 'reminders' && section !== 'agent' && section !== 'wecom/reconnect') {
      return failure('invalid_section', '不支持这个配置分类，未执行。')
    }
    if (saving) return failure('busy', '配置正在提交，请勿重复操作。')
    let parsed: AssistantSettingsInputs[AssistantSettingsSection]
    try { parsed = parseInput(section, input) } catch {
      // 不返回异常内容，避免输入、密钥或服务响应被拼入错误。
      return failure('invalid_input', '配置格式或数值无效，请核对输入后重试。')
    }
    saving = true
    try { return await call(event, section, parsed) } finally { saving = false }
  })
  const switchesCall = async (event: IpcMainInvokeEvent, switches?: Record<string, boolean>): Promise<ApprovalSwitchesResult> => {
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    let result: { status: number; body: unknown }
    try {
      result = switches === undefined
        ? await options.request('GET', '/companion/v1/approval-switches', undefined, 'owner')
        : await options.request('POST', '/companion/v1/approval-switches', { switches }, 'owner')
    } catch { return { ok: false, message: '尚未连接到 DSH 插件，暂时无法读取或保存插件免审批开关。' } }
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (result.status !== 200) {
      const msg = typeof (result.body as { message?: unknown })?.message === 'string' ? (result.body as { message: string }).message : '免审批开关没有保存成功。'
      return { ok: false, message: msg }
    }
    const raw = (result.body as { switches?: unknown } | null)?.switches
    if (!Array.isArray(raw)) return { ok: false, message: '插件返回的开关列表格式不完整。' }
    return {
      ok: true,
      switches: raw.map(item => {
        const row = item as Record<string, unknown>
        return {
          key: String(row.key ?? ''),
          title: String(row.title ?? ''),
          description: String(row.description ?? ''),
          enabled: row.enabled === true,
        }
      }).filter(item => item.key !== ''),
    }
  }
  ipcMain.handle(ASSISTANT_APPROVAL_SWITCHES_CHANNELS.state, async event => switchesCall(event))
  ipcMain.handle(ASSISTANT_APPROVAL_SWITCHES_CHANNELS.save, async (event, patch: unknown): Promise<ApprovalSwitchesResult> => {
    if (!allowed(event)) return { ok: false, message: '请求不是来自当前舞台的本地入口，未执行。' }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, message: '开关参数格式不正确。' }
    const cleaned: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
      if (typeof value !== 'boolean') return { ok: false, message: `开关 ${key} 只能是开或关。` }
      cleaned[key] = value
    }
    return switchesCall(event, cleaned)
  })
  return () => {
    disposed = true
    for (const channel of Object.values(ASSISTANT_SETTINGS_CHANNELS)) ipcMain.removeHandler(channel)
    for (const channel of Object.values(ASSISTANT_APPROVAL_SWITCHES_CHANNELS)) ipcMain.removeHandler(channel)
    for (const channel of Object.values(ASSISTANT_GLOSSARY_CHANNELS)) ipcMain.removeHandler(channel)
    ipcMain.removeHandler(ASSISTANT_ARTIFACTS_CHANNEL)
    for (const channel of Object.values(ASSISTANT_SKILLS_CHANNELS)) ipcMain.removeHandler(channel)
    ipcMain.removeHandler(ASSISTANT_SKILL_EVIDENCE_CHANNEL)
    ipcMain.removeHandler(ASSISTANT_TIMELINE_CHANNEL)
  }
}
