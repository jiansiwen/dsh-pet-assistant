import { execTestTool } from './support/tool-root.ts'
import { installTestToolRoot } from './support/tool-root.ts'
import { installPromptProjectionStub } from './support/prompt-host.ts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { AgentModel, agentEvents, assembleContextFor, modelSelectionProjectionDefinition, type Agent, type AgentFactory, type AgentOptions, type AssistantStreamFrame, type CreateAgentOptions, type PreStepDecision, type ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type LlmCallConfig, type StreamChunk, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '../src/approval.ts'
import { SessionBridge, type BridgeEvent } from '../src/bridge.ts'
import { writeDocScript } from '../src/doc-script.ts'
import type { MemberDraft } from '../src/member-contract.ts'
import { MemberManagement } from '../src/member-management.ts'
import { MemberRuntime, documentSessionScope, type DocumentTurn, type MemberDirectory } from '../src/member-runtime.ts'
import { registerMeetingPresentationTools } from '../src/meeting-presentation-tools.ts'
import type { SessionEntry } from '../src/session-mirror.ts'
import { CompanionTaskRuntime } from '../src/task-runtime.ts'
import { TeamStore } from '../src/team-domain.ts'
import { DOCUMENT_TASK_ORIGIN, TeamService, watchReplyDeltas } from '../src/team.ts'
import { registerTeamTools } from '../src/team-tools.ts'

const require = createRequire(import.meta.url)
const sdkRequire = createRequire(require.resolve('@deepseek-ai/dsh-agent'))
const { default: SystemPrompt, renderPrompt } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-system-prompt')).href)
const { createScope, scopeTarget } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-scope')).href)
const quiet = { info() {}, warn() {}, error() {} }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const draft = (displayName: string, patch: Partial<MemberDraft> = {}): MemberDraft => ({
  displayName, description: `${displayName}的独立职责`, persona: '依据事实回答', skinId: 'panda', enabled: true,
  provider: '成员提供方', model: '成员模型', maxTokens: 80, capabilities: [], allowedTools: [],
  dailyTokenLimit: 1000, totalTokenLimit: 2000, thresholdPercent: 80, timezone: 'Asia/Shanghai', ...patch,
})
const usage = (tokens: number): TokenUsage => ({ inputTokens: tokens, outputTokens: 0 })
type Event = { type: string; data: Record<string, any>; seq?: number; surfaceOp?: string }

/** 只替换代理驱动与日志介质；请求 waterfall、作用域、工具 schema/restrict/guard 均使用真实 SDK。 */
class Driver {
  agent: Agent
  scope!: { ctx: Context; dispose(): Promise<void> }
  done = deferred<void>()
  readonly controller = new AbortController()
  events: Event[]
  turn: number
  input?: UserMessage
  entered?: UserMessage[]
  cancelCalls = 0
  disposeCalls = 0
  failDispose = false
  currentAttempt = ''
  revision = 0
  index = 0
  closed = false
  readonly root: Context
  readonly accepted: (driver: Driver) => void
  constructor(root: Context, id: string, history: Event[], accepted: (driver: Driver) => void, options: AgentOptions = {}) {
    this.root = root
    this.accepted = accepted
    this.events = [...history]
    const events = this.events
    this.turn = history.filter(event => event.type === 'turn/start').length + 1
    this.agent = {
      id, options, session: { header: { id }, snapshotEvents: () => this.events, get seq() { return events.length },
        requestHeader: () => this.events.findLast(event => event.type === 'request/header')?.data.header,
        append: (type: string | ReadonlyArray<readonly [string, Record<string, any>, { surfaceOp: string }?]>, data?: Record<string, any>, options?: { surfaceOp: string }) => {
          if (typeof type === 'string') this.record(type, data!, options?.surfaceOp)
          else for (const [kind, payload, intent] of type) this.record(kind, payload, intent?.surfaceOp)
        } }, inbox: { nextTurn: [], nextStep: [] },
      status: 'idle', followup: (message: UserMessage) => {
        if (this.closed) { this.turn++; this.closed = false; this.done = deferred<void>() }
        this.input = message
        this.record('turn/start', { turn: this.turn })
        agentEvents(root, this.agent).emit('agent/inbox/claimed', { message, turn: this.turn })
        this.accepted(this)
      },
      whenIdle: () => this.done.promise,
      cancel: () => {
        this.cancelCalls++
        this.controller.abort('测试取消')
        this.end('canceled')
      },
    } as unknown as Agent
    const projection = modelSelectionProjectionDefinition
    Object.assign(this.agent, { model: new AgentModel(() => this.events.reduce(
      (state, event) => projection.apply(state, event as never), projection.init()), this.agent.session, options) })
  }
  record(type: string, data: Record<string, any>, surfaceOp?: string): void {
    const event = { type, data, seq: this.events.length, ...(surfaceOp === undefined ? {} : { surfaceOp }) }
    this.events.push(event)
    this.root.emit(scopeTarget(this.agent.session, this.agent), 'session/event', this.agent.session, event as never)
  }
  payload(agent = this.agent) { return { agent, turn: this.turn, step: this.revision + 1, signal: this.controller.signal } }
  async request(next = async (): Promise<LlmCallConfig> => ({ provider: '宿主', model: '宿主模型', maxTokens: 999 })): Promise<LlmCallConfig> {
    return agentEvents(this.root, this.agent).waterfall('agent/request', this.payload(), next)
  }
  async preStep(): Promise<PreStepDecision> {
    const messages = this.input ? [this.input] : []
    const decision = await agentEvents(this.root, this.agent).waterfall('agent/pre-step', { ...this.payload(), step: 1, messages }, async () => ({ kind: 'enter', messages }))
    if (decision.kind === 'enter') {
      this.entered = decision.messages
      // Same boundary as DSH 0.3 loop: persist the accepted user + context before constructing the model request.
      for (const message of decision.messages) this.record('user/message', message, 'append')
    }
    return decision
  }
  frame(frame: object, agent = this.agent): void {
    agentEvents(this.root, agent).emit('agent/assistant-stream', { frame: frame as AssistantStreamFrame })
  }
  startAttempt(): void {
    this.revision++
    this.currentAttempt = `请求-${this.revision}`
    this.index = 0
    this.frame({ type: 'start', turn: this.turn, step: this.revision, revision: this.revision, attemptId: this.currentAttempt })
  }
  chunk(chunk: StreamChunk): void {
    this.frame({ type: 'chunk', attemptId: this.currentAttempt, revision: this.revision, index: this.index++, time: Date.now(), chunk })
  }
  finish(value?: TokenUsage, failure = false, code = 'UNKNOWN'): void {
    if (value) this.chunk({ type: 'usage', usage: value })
    this.chunk({ type: 'finish', reason: failure ? { kind: 'error', failure: { message: '测试失败', code } } : { kind: 'stop' } })
    this.endAttempt()
  }
  endAttempt(): void {
    this.frame({ type: 'end', attemptId: this.currentAttempt, revision: this.revision, index: this.index,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } })
  }
  end(reason = 'completed', text = '本次成员回复'): void {
    if (this.closed) return
    this.closed = true
    if (text) this.record('assistant/message', { turn: this.turn, step: 1, message: { content: [{ type: 'text', text }] } })
    this.record('turn/end', { turn: this.turn, reason: { kind: reason } })
    this.done.resolve()
  }
  tool(name: string, args: unknown = {}, agent = this.agent) {
    return execTestTool(this.root.tools, { name, arguments: args, callId: `调用-${Math.random()}`, agent, signal: this.controller.signal })
  }
  async prompt(agent = this.agent): Promise<string> {
    return renderPrompt(await this.root.systemPrompt.assemble(assembleContextFor(agent, this.controller.signal)))
  }
}

async function fixture(t: TestContext, file?: string) {
  const root = new Context()
  installPromptProjectionStub(root)
  const plugins = [root.plugin(SystemPrompt, {}), root.plugin(ToolRuntime), root.plugin(AgentRegistry)]
  for (const plugin of plugins) await plugin
  installTestToolRoot(root)
  let store = new TeamStore(file ?? ':memory:')
  let enabled = true
  let desktopBinding: string | null = '当前桌面绑定'
  let notifications = 0
  const memories = new Map<string, string>()
  /** 总助理共享给子助理的投影；由各用例自己改，验证"来源分成两段"。 */
  let sharedMemory = '总助理这次没有共享给你的记忆。'
  const proposals: Array<{ id: string; input: unknown }> = []
  const desktopCalls: Array<{ command: string; payload: Record<string, unknown> }> = []
  let desktopHandler: ((command: string, payload: Record<string, unknown>) => unknown) | undefined
  const mailReads: number[] = []
  const logs = new Map<string, Event[]>()
  const headers = new Map<string, { cwd?: string }>()
  const drivers: Driver[] = []
  const bodies: string[] = []
  const calls: Array<{ kind: string; id: string }> = []
  const arrivals: Driver[] = []
  const waiters: Array<(driver: Driver) => void> = []
  let failResume = false
  let resumeBusyTimes = 0
  let channelFollowup = false
  let beforeSetup: ((driver: Driver) => void) | undefined
  let beforeClose: (() => Promise<void>) | undefined
  let runtime!: MemberRuntime
  const globalNames = ['read', 'glob', 'grep', 'web_search', 'bash', 'write', 'subagent', 'desktop_team_assign', 'personal_assistant_remember_preference',
    'personal_assistant_list_preferences', 'personal_assistant_start', 'personal_assistant_delete_activity', 'companion_set_owner',
    'personal_assistant_send_mail', 'personal_assistant_meeting_artifacts', 'personal_assistant_send_meeting_minutes',
    'personal_assistant_start_meeting_presentation', 'personal_assistant_meeting_presentation_status', 'personal_assistant_finish_meeting_presentation',
    'personal_assistant_today', 'personal_assistant_get_draft', 'personal_assistant_save_draft',
    'companion_create_reminder', 'companion_create_task', 'companion_task_status']
  for (const name of globalNames) root.tools.register(defineTool({ name, description: '无副作用测试工具',
    parameters: name === 'read' ? { file_path: { type: 'string' } } : ['glob', 'grep'].includes(name)
      ? { path: { type: 'string' }, pattern: { type: 'string' }, include: { type: 'string' } } : {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: async () => { bodies.push(name); return name === 'personal_assistant_send_mail' ? '待本人审批' : '测试回执' },
  }))
  registerMeetingPresentationTools(root as never, { binding: () => null, request: async () => { throw new Error('不能借用主会话身份') } },
    ['personal_assistant_document_presentation'])
  root.systemPrompt.variable('personal_assistant_preferences', () => '总助理私有偏好')
  root.systemPrompt.variable('personal_assistant_memory_conflicts', () => '总助理私有冲突')
  root.systemPrompt.section({ name: '共享记忆模板', order: 100, text: '{{personal_assistant_preferences}}\n{{personal_assistant_memory_conflicts}}' })
  const make = async (ownerCtx: Context, options: CreateAgentOptions | ResumeAgentOptions) => {
    const resume = 'resumeSessionId' in options
    const id = String(resume ? options.resumeSessionId : options.sessionId)
    calls.push({ kind: resume ? 'resume' : 'create', id })
    if (resume && resumeBusyTimes > 0) {
      resumeBusyTimes--
      throw new Error(`session "${id}" is already owned by an active write handle`)
    }
    if (resume && (failResume || !logs.has(id))) throw new Error('持久日志读取失败')
    const driver = new Driver(root, id, logs.get(id) ?? [], driver => {
      if (!channelFollowup) assert.equal(store.directory.list().find(member => member.sessionId === id)?.sessionId, id, '先持久 sessionId 再 followup')
      const waiter = waiters.shift()
      if (waiter) waiter(driver); else arrivals.push(driver)
    }, options.agentOptions)
    // 实际工厂的 agent scope 继承驱动插件已声明的服务依赖，不从 registry 的代理调用上下文猜依赖。
    driver.scope = createScope(ctx, driver.agent)
    Object.assign(driver.agent, { ctx: driver.scope.ctx })
    Object.assign(driver.agent.session.header, resume ? headers.get(id) : 'meta' in options ? options.meta : undefined)
    beforeSetup?.(driver)
    try { await options.setup?.(driver.scope.ctx, driver.agent) }
    catch (error) { await driver.scope.dispose(); throw error }
    drivers.push(driver)
    await agentEvents(root, driver.agent).serial('agent/created', { source: resume ? 'resume' : 'startup' })
    return { agent: driver.agent, dispose: async () => {
      driver.disposeCalls++
      if (driver.failDispose) throw new Error('测试释放失败')
      if (!driver.closed && driver.input !== undefined) driver.agent.cancel({ kind: 'disposed' })
      logs.set(id, [...driver.events])
      headers.set(id, driver.agent.session.header)
      await driver.scope.dispose()
    } }
  }
  root.agents.setFactory({ createAgent: make, resume: make } as AgentFactory)
  let ctx!: Context
  const owner = root.plugin(Object.assign((inner: Context) => { ctx = inner }, { inject: ['agents', 'tools', 'systemPrompt'] }))
  await owner
  const options = { ctx, directory: store.directory as MemberDirectory, enabled: () => enabled,
    defaultModel: () => ({ provider: '默认提供方', model: '默认模型' }),
    memories: { injectable: (id: string) => memories.get(id) ?? '', shared: () => sharedMemory, propose: (id: string, input: unknown) => { proposals.push({ id, input }); return { status: 'candidate' } } },
    desktop: { binding: () => desktopBinding,
      request: async (command: string, payload: Record<string, unknown>) => {
        desktopCalls.push({ command, payload }); return desktopHandler ? await desktopHandler(command, payload) : { ok: true, command }
      } },
    mailUnread: async (limit?: number) => { mailReads.push(limit ?? 5); return { uidValidity: '1', messages: [{ uid: 1, subject: '主题', from: 'a@example.com', date: '', text: '正文' }] } },
    onChange: () => { notifications++ },
  }
  runtime = new MemberRuntime(options)
  t.after(async () => {
    await beforeClose?.()
    for (const driver of drivers) driver.failDispose = false
    await runtime.dispose()
    for (const driver of drivers) await driver.scope.dispose()
    await owner.dispose()
    for (const plugin of plugins.reverse()) await plugin.dispose()
    store.close()
  })
  return { root, get store() { return store }, calls, drivers, logs, headers, memories, proposals, desktopCalls, mailReads, bodies, options,
    get runtime() { return runtime }, restart(reopenStore = false) {
      if (reopenStore && file !== undefined) { store.close(); store = new TeamStore(file); options.directory = store.directory }
      runtime = new MemberRuntime(options); return runtime
    },
    notifications: () => notifications, setEnabled: (value: boolean) => { enabled = value }, setDesktopBinding: (value: string | null) => { desktopBinding = value },
    setDesktopHandler: (handler: typeof desktopHandler) => { desktopHandler = handler },
    failResume: () => { failResume = true }, resumeBusy: (times: number) => { resumeBusyTimes = times },
    beforeClose: (dispose: () => Promise<void>) => { beforeClose = dispose },
    beforeSetup: (callback: (driver: Driver) => void) => { beforeSetup = callback },
    allowChannelFollowup: () => { channelFollowup = true },
    next: () => arrivals.length ? Promise.resolve(arrivals.shift()!) : new Promise<Driver>(resolve => waiters.push(resolve)),
    async start(id: string, signal = new AbortController().signal, taskId?: string) {
      const started = await runtime.start(id, [{ type: 'text', text: '只处理本次任务' }], signal, taskId)
      return { ...started, driver: drivers.find(driver => driver.agent === started.child)! }
    },
  }
}

function documentFixture(t: TestContext, h: Awaited<ReturnType<typeof fixture>>) {
  const base = mkdtempSync(path.join(tmpdir(), 'dsh-document-scope-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const directories = ['workspace-a', 'workspace-b', 'docs'].map(part => path.join(base, part))
  for (const dir of directories) mkdirSync(dir)
  const [cwd, otherCwd, docs] = directories.map(dir => realpathSync.native(dir)) as [string, string, string]
  const docPath = path.join(docs, '文档.md')
  const otherDoc = path.join(docs, '不同文档.md')
  const body = '测试文档私有正文：不得自动发送'
  writeFileSync(docPath, body)
  for (const file of [otherDoc, path.join(cwd, 'entry.ts'), path.join(otherCwd, 'outside.ts')]) writeFileSync(file, '测试材料')
  const alias = (target: string, name: string) => {
    const redirect = path.join(base, name)
    symlinkSync(target, redirect, process.platform === 'win32' ? 'junction' : 'dir')
    return redirect
  }
  const binding = () => h.options.desktop.binding()!
  let projectCwd = cwd
  let remoteHost = false
  // Header is deliberately stale: DSH's committed working directory can move since creation.
  const parent = new Driver(h.root, '桌面绑定会话', [], () => {}, h.options.defaultModel()).agent
  Object.assign(parent.session.header, { cwd: otherCwd })
  let historyReads = 0, historyCloses = 0
  h.options.ctx.provide('sessionPersistence', { stat: async (id: string) => ({ header: h.headers.get(id) }),
    open: async (id: string, access: string) => {
      assert.equal(access, 'read')
      const header = h.headers.get(id)
      assert.ok(header)
      return { header: { id, ...header }, read: async () => { historyReads++; return { events: h.logs.get(id) } },
        close: async () => { historyCloses++ } }
    } })
  h.options.ctx.provide('sessions', { flush: async (session: Agent['session']) => {
    h.headers.set(String(session.header.id), session.header)
    h.logs.set(String(session.header.id), [...session.snapshotEvents()] as unknown as Event[])
    return true
  } })
  h.options.ctx.provide('workingDirectory', {
    get: (session: Agent['session']) => session === parent.session ? projectCwd : session.header.cwd,
    host: (session: Agent['session']) => session === parent.session && remoteHost ? { id: 'remote', cwd: '/work' } : undefined,
  })
  const catalog = new Map<string, string[]>([['成员提供方', ['成员模型']], ['默认提供方', ['默认模型']]])
  let beforeCatalog: ((provider: string) => Promise<void>) | undefined
  h.options.ctx.provide('llm', {
    listModels: async (provider: string) => {
      await beforeCatalog?.(provider)
      return (catalog.get(provider) ?? []).map(id => ({ id }))
    },
    resolveCallConfig: async (model: unknown) => model,
  })
  const authorized = new Set([docPath, otherDoc])
  const fingerprint = (file = docPath) => {
    const bytes = readFileSync(file)
    return `${bytes.length}:${createHash('sha256').update(bytes).digest('hex')}`
  }
  const desktopResponse = (command: string, payload: Record<string, unknown>) => {
    assert.equal(payload.bindingId, binding())
    assert.ok(['document.verify', 'document.read'].includes(command), `意外的文档命令：${command}`)
    const real = realpathSync.native(String(payload.path))
    if (!authorized.has(real)) throw new Error('文档不在授权目录内')
    if (command === 'document.read') return { path: real, fingerprint: fingerprint(real), sections: [{ index: 0, pageNumber: 1, text: '测试原文' }] }
    if (payload.fingerprint === undefined) return payload.includeFingerprint === true ? { path: real, fingerprint: fingerprint(real) } : { path: real }
    if (payload.fingerprint !== fingerprint(real)) throw new Error('文档已修改，未发送旧版内容')
    return { path: real, fingerprint: fingerprint(real) }
  }
  h.setDesktopHandler(desktopResponse)
  return { cwd, otherCwd, docs, docPath, otherDoc, parent, alias, authorized, binding, body, fingerprint, desktopResponse, catalog,
    historyReads: () => historyReads, historyCloses: () => historyCloses,
    beforeCatalog: (callback: typeof beforeCatalog) => { beforeCatalog = callback },
    setWorkspace: (value: string) => { projectCwd = value }, setRemote: (value: boolean) => { remoteHost = value },
    turn: (mode: DocumentTurn['mode'] = 'question', target = docPath): DocumentTurn => ({ path: target, bindingId: binding(), mode }),
  }
}

async function complete(driver: Driver, value = 10, text = '本次成员回复') {
  await driver.preStep(); await driver.request(); driver.startAttempt(); driver.finish(usage(value)); driver.end('completed', text)
}

test('打开原生文档会话只写入文件名和路径；同版本重开不重复；不发模型、不预读并释放写者', async t => {
  const h = await fixture(t)
  const docs = documentFixture(t, h)
  const member = h.store.directory.create(draft('原生备课成员', { capabilities: ['document', 'computer'], permissionMode: 'full' }))
  const scope = documentSessionScope(docs.docPath, docs.cwd)
  const { sessionId } = await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId)
  assert.match(sessionId, /^member-document-/u)
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scope), sessionId)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, null)
  assert.equal(h.drivers[0]?.input, undefined)
  assert.equal(h.drivers[0]?.disposeCalls, 1)
  assert.equal(h.runtime.busy(member.assistantId), false)
  assert.deepEqual(h.logs.get(sessionId)?.map(event => event.type), ['turn/start', 'user/message', 'turn/end'])
  assert.deepEqual(h.logs.get(sessionId)?.[2]?.data, { turn: 1, reason: { kind: 'completed' } })
  const refs = h.logs.get(sessionId)!.filter(event => event.type === 'user/message')
  assert.equal(refs.length, 1)
  assert.equal(refs[0]?.surfaceOp, 'append')
  assert.deepEqual(refs[0]?.data.source, { kind: 'companion-document-prepare', form: 'notice', summary: '文档引用：文档.md', nativeDocumentPath: docs.docPath, fingerprint: docs.fingerprint() })
  assert.ok(refs[0]?.data.content.every((block: { type: string }) => block.type === 'text'))
  assert.ok(!JSON.stringify(refs).includes(docs.body))
  assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 0)
  assert.equal((await h.runtime.documentDialog(docs.turn(), docs.parent, member.assistantId, true)).prepared, false)
  assert.deepEqual(await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId), { sessionId })
  assert.equal(h.logs.get(sessionId)?.filter(event => event.type === 'user/message').length, 1)
  assert.ok(h.desktopCalls.every(call => call.command === 'document.verify'))
})

test('无法计算版本的授权文件仍可附入路径，原生文字可继续但不读取正文或标记备课', async t => {
  const h = await fixture(t)
  const docs = documentFixture(t, h)
  const member = h.store.directory.create(draft('未钉住版本的原生文件', { capabilities: ['document'] }))
  h.setDesktopHandler((command, payload) => payload.includeFingerprint === true ? { path: docs.docPath } : docs.desktopResponse(command, payload))
  const { sessionId } = await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId)
  const driver = new Driver(h.root, sessionId, h.logs.get(sessionId)!, () => {}, h.options.defaultModel())
  driver.scope = createScope(h.options.ctx, driver.agent)
  t.after(() => driver.scope.dispose())
  Object.assign(driver.agent, { ctx: driver.scope.ctx })
  Object.assign(driver.agent.session.header, { cwd: docs.cwd })
  await h.runtime.adoptDocumentSession(member.assistantId, driver.agent, docs.parent)
  driver.agent.followup(createUserMessage({ content: [{ type: 'text', text: '先谈准备方向' }], source: { kind: 'user' } }))
  assert.equal((await driver.preStep()).kind, 'enter')
  assert.match(JSON.stringify((await driver.tool('companion_document_read')).content), /尚未核验版本，未读取文档正文/u)
  await driver.request(); driver.startAttempt(); driver.finish(usage(5)); driver.end('completed')
  assert.equal((await h.runtime.documentDialog(docs.turn(), docs.parent, member.assistantId, false)).prepared, false)
  assert.ok(h.desktopCalls.every(call => call.command === 'document.verify'))
})

test('原生文档接管只信任宿主引用；手工备课标记版本，桌宠正式请求共用写者并保留原生模型', async t => {
  const h = await fixture(t)
  const docs = documentFixture(t, h)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('原生讲解成员', { capabilities: ['document', 'computer', 'mail'], permissionMode: 'full' }))
  const { sessionId } = await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId)
  const scopeKey = documentSessionScope(docs.docPath, docs.cwd)
  const original = h.logs.get(sessionId)!
  const driver = new Driver(h.root, sessionId, [], () => {}, h.options.defaultModel())
  driver.scope = createScope(h.options.ctx, driver.agent)
  t.after(() => driver.scope.dispose())
  Object.assign(driver.agent, { ctx: driver.scope.ctx })
  Object.assign(driver.agent.session.header, { cwd: docs.cwd })
  driver.record('user/message', createUserMessage({ content: [{ type: 'text', text: JSON.stringify({ nativeDocumentPath: docs.docPath }) }], source: { kind: 'user' } }), 'append')
  await assert.rejects(() => h.runtime.adoptDocumentSession(member.assistantId, driver.agent, docs.parent), /未接管会话/u)
  driver.events.splice(0, driver.events.length, ...original)
  driver.turn = original.filter(event => event.type === 'turn/start').length + 1
  await assert.rejects(() => h.runtime.adoptDocumentSession('其他成员', driver.agent, docs.parent), /成员/u)
  await h.runtime.adoptDocumentSession(member.assistantId, driver.agent, docs.parent)
  assert.ok(h.runtime.ownsAgent(driver.agent))
  assert.match(await driver.prompt(), /讲解备课和问答只读/u)
  const nativeModel = { provider: '手动所选', model: '原生模型' }
  docs.catalog.set(nativeModel.provider, [nativeModel.model])
  driver.agent.model.select(nativeModel)
  driver.agent.followup(createUserMessage({ content: [{ type: 'text', text: '核对当前授权文档' }], source: { kind: 'user' } }))
  assert.equal(driver.turn, 2, '恢复后第一条真人输入跟在本地引用动作之后')
  assert.equal((await driver.preStep()).kind, 'enter')
  assert.deepEqual(await driver.request(async () => ({ ...driver.agent.model.current()!, maxTokens: 100 })), { ...nativeModel, maxTokens: 80 })
  assert.equal((await driver.tool('write')).isError, true)
  assert.equal((await driver.tool('read', { file_path: path.join(docs.otherCwd, 'outside.ts') })).isError, true)
  assert.match(JSON.stringify((await driver.tool('companion_document_read', { path: docs.otherDoc })).content), /只能读取本会话/u)
  assert.equal((await driver.tool('companion_document_read', { section: 0 })).isError, false)
  driver.startAttempt(); driver.finish(usage(10)); driver.end('completed', '备课完成')
  const prepared = await h.runtime.documentDialog(docs.turn(), docs.parent, member.assistantId, true)
  assert.equal(prepared.preparedFingerprint, docs.fingerprint())
  assert.deepEqual(prepared.effectiveModel, nativeModel)
  const calls = h.calls.length
  const { child, activation } = await h.runtime.start(member.assistantId, [{ type: 'text', text: '正式预读' }], new AbortController().signal,
    undefined, 'desktop', { ...docs.turn('preload'), scopeKey, sessionId }, docs.parent)
  assert.equal(child, driver.agent)
  assert.equal(h.calls.length, calls, '不得与已装载的原生写者争抢句柄')
  await driver.preStep()
  assert.equal((await driver.tool('read', { file_path: path.join(docs.cwd, 'entry.ts') })).isError, true, '正式预读不提升工作区权限')
  assert.equal((await driver.tool('companion_document_read')).isError, false)
  await driver.request(async () => ({ ...driver.agent.model.current()!, maxTokens: 100 }))
  driver.startAttempt(); driver.finish(usage(5)); driver.end('completed', '正式答复')
  assert.equal((await activation.result).stopReason, 'completed')
  await activation.dispose()
  assert.ok(h.runtime.ownsAgent(driver.agent), '正式结束不关闭宿主原生标签')
  assert.deepEqual(driver.agent.model.current(), nativeModel)
  writeFileSync(docs.docPath, `${docs.body}，已修改`)
  driver.agent.followup(createUserMessage({ content: [{ type: 'text', text: '不得把新文档静默当成旧版' }], source: { kind: 'user' } }))
  assert.deepEqual(await driver.preStep(), { kind: 'reject' })
  driver.end('blocked', '')
  assert.deepEqual(await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId), { sessionId })
  assert.equal(h.calls.length, calls, '更新版本不争用原生写者')
  assert.equal((await h.runtime.documentDialog(docs.turn(), docs.parent, member.assistantId, true)).preparedFingerprint, prepared.preparedFingerprint,
    '更新引用不伪造对新版的已备课标记')
  driver.agent.followup(createUserMessage({ content: [{ type: 'text', text: '远程参与者不能借桌宠授权' }], source: { kind: 'user', principal: 'remote' } }))
  assert.deepEqual(await driver.preStep(), { kind: 'reject' })
  driver.end('blocked', '')
  docs.authorized.delete(docs.docPath)
  driver.agent.followup(createUserMessage({ content: [{ type: 'text', text: '授权撤回后不能续聊' }], source: { kind: 'user' } }))
  assert.deepEqual(await driver.preStep(), { kind: 'reject' })
  driver.end('blocked', '')
  docs.authorized.add(docs.docPath)
  await h.options.ctx.get('sessions')!.flush(driver.agent.session)
  await h.runtime.releaseAdopted(driver.agent)
  const cold = h.runtime.start(member.assistantId, [{ type: 'text', text: '关闭标签后继续' }], new AbortController().signal,
    undefined, 'desktop', { ...docs.turn(), scopeKey, sessionId }, docs.parent)
  const resumed = await h.next()
  assert.equal(String(resumed.agent.id), sessionId)
  assert.deepEqual(resumed.agent.model.current(), nativeModel, '冷恢复不把原生选择改回成员默认模型')
  await resumed.preStep()
  await resumed.request(); resumed.startAttempt(); resumed.finish(usage(5)); resumed.end()
  const completed = await cold
  await completed.activation.dispose()
})

test('DSH 已加载且占着写句柄的旧文档会话：桌宠直接收回接管，重新绑定后也能再收回，不另开写者', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const docs = documentFixture(t, h)
  const member = h.store.directory.create(draft('收回权柄成员', { capabilities: ['document'] }))
  const id = 'member-document-legacy-live'
  h.store.directory.setChannelSession(member.assistantId, documentSessionScope(docs.docPath, docs.cwd), id)
  h.headers.set(id, { cwd: docs.cwd })
  h.logs.set(id, [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '旧版备课' }] }) },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '旧版答复' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const driver = new Driver(h.root, id, h.logs.get(id)!, () => {}, h.options.defaultModel())
  driver.scope = createScope(h.options.ctx, driver.agent)
  t.after(() => driver.scope.dispose())
  Object.assign(driver.agent, { ctx: driver.scope.ctx })
  Object.assign(driver.agent.session, { id })
  Object.assign(driver.agent.session.header, { cwd: docs.cwd })
  t.after(h.root.agents.enter(driver.agent))
  await assert.rejects(() => h.runtime.adoptDocumentSession(member.assistantId, driver.agent, docs.parent), /未接管会话/u, '旧会话没有可信引用，DSH 自行加载时不接管')
  h.resumeBusy(100)

  Object.assign(driver.agent, { status: 'running' })
  await assert.rejects(() => h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId), /正在回复/u)
  assert.equal(h.runtime.ownsAgent(driver.agent), false)
  Object.assign(driver.agent, { status: 'idle' })

  docs.authorized.delete(docs.docPath)
  await assert.rejects(() => h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId), /授权/u)
  assert.equal(h.runtime.ownsAgent(driver.agent), false, '未授权的文档不能借收回接管')
  docs.authorized.add(docs.docPath)

  assert.deepEqual(await h.runtime.openNativeDocument(docs.turn(), docs.parent, member.assistantId), { sessionId: id })
  assert.ok(h.runtime.ownsAgent(driver.agent))
  assert.equal(driver.input, undefined, '收回接管不发起模型请求')
  assert.equal(driver.events.filter(event => event.data.source?.nativeDocumentPath === docs.docPath).length, 1)

  const formal = async (text: string) => {
    const { child, activation } = await h.runtime.start(member.assistantId, [{ type: 'text', text }], new AbortController().signal,
      undefined, 'desktop', docs.turn(), docs.parent)
    assert.equal(child, driver.agent)
    assert.equal((await driver.preStep()).kind, 'enter')
    await driver.request(async () => ({ ...driver.agent.model.current()!, maxTokens: 100 }))
    driver.startAttempt(); driver.finish(usage(5)); driver.end('completed', '正式答复')
    assert.equal((await activation.result).stopReason, 'completed')
    await activation.dispose()
  }
  await formal('接着旧历史讲')
  h.setDesktopBinding('重新绑定后的桌面')
  await formal('重新绑定后继续讲')
  assert.equal(h.calls.length, 0, '全程不 resume、不新建替代会话')
  assert.match(JSON.stringify(driver.events), /旧版答复/u)
})

test('上一轮写句柄尚未释放时重试恢复会话，不把提问判成任务失败', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('重试成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver)
  await first.activation.dispose()
  h.resumeBusy(2)
  const second = await h.start(member.assistantId)
  assert.equal(h.calls.filter(item => item.kind === 'resume').length, 3, '两次短暂占用 + 一次成功')
  await complete(second.driver)
  await second.activation.dispose()
})

test('旧版文档备课历史仍可查询；写句柄持续被占时保留原会话，关闭占用窗口后继续', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('文档成员', { capabilities: ['document'] }))
  const docs = documentFixture(t, h)
  const scope = documentSessionScope(docs.docPath, docs.cwd)
  const run = (text: string) => h.runtime.chat(member.assistantId, text, undefined, undefined, 'desktop', undefined, docs.turn(), docs.parent)
  const oldId = 'member-document-legacy'
  const fingerprint = docs.fingerprint()
  h.store.directory.setChannelSession(member.assistantId, scope, oldId)
  h.headers.set(oldId, { cwd: docs.cwd })
  h.logs.set(oldId, [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: createUserMessage({
      source: { kind: 'companion-document-prepare', form: 'notice', summary: '附入授权文档的全文提取文字', fingerprint },
      content: [{ type: 'text', text: '旧版本已存的原文' }],
    }) },
    { type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '先读项目' }] }) },
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '已说明讲解口径' }] } } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const lookup = await h.runtime.documentDialog(docs.turn(), docs.parent, member.assistantId, true)
  assert.equal(lookup.sessionId, oldId)
  assert.equal(lookup.preparedFingerprint, fingerprint)
  assert.deepEqual(lookup.turns, [{ question: '先读项目', answer: '已说明讲解口径' }])
  assert.equal(h.calls.length, 0, '只读旧历史时不启动成员')

  h.resumeBusy(4)
  await assert.rejects(run('培训过的名词是什么意思？'), /占用.*未新建替代会话/u)
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scope), oldId)
  assert.equal(h.calls.filter(call => call.kind === 'create').length, 0)
  const question = run('按上次口径回答')
  const second = await h.next()
  assert.equal(second.agent.id, oldId, '写句柄释放后续回原会话')
  assert.match(JSON.stringify(second.events), /旧版本已存的原文/u, '不重写已保存的旧对话')
  assert.match(JSON.stringify(second.events), /已说明讲解口径/u)
  await complete(second)
  assert.equal(await question, '本次成员回复')
})

test('成员会话写句柄持续被占：如实报错且不新建替代会话，释放后仍回原会话', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('持久成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver)
  await first.activation.dispose()
  h.resumeBusy(4)
  await assert.rejects(h.start(member.assistantId), /未创建替代会话/u)
  assert.equal(h.runtime.busy(member.assistantId), false, '失败后不留占用')
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, first.child.id)
  const next = await h.start(member.assistantId)
  assert.equal(next.child.id, first.child.id)
  assert.equal(h.calls.filter(item => item.kind === 'create').length, 1)
  await complete(next.driver)
  await next.activation.dispose()
})

test('具备文档能力的成员可用只读三件套核对工作区代码，普通成员不行', async t => {
  const h = await fixture(t)
  const docMember = h.store.directory.create(draft('文档成员', { capabilities: ['document'] }))
  const first = await h.start(docMember.assistantId)
  for (const name of ['read', 'glob', 'grep']) assert.equal((await first.driver.tool(name)).isError, false, name)
  await complete(first.driver)
  await first.activation.dispose()
  const plain = h.store.directory.create(draft('普通成员'))
  const second = await h.start(plain.assistantId)
  for (const name of ['glob', 'grep']) assert.equal((await second.driver.tool(name)).isError, true, `${name} 不应默认开放`)
  await complete(second.driver)
  await second.activation.dispose()
})

test('不同成员会话隔离，任务与聊天共享持久 id，重建运行时只 resume，流式不重放历史', async t => {
  const h = await fixture(t)
  const a = h.store.directory.create(draft('甲'))
  const b = h.store.directory.create(draft('乙'))
  const first = await h.start(a.assistantId)
  await complete(first.driver, 10, '旧历史文字')
  await first.activation.dispose()
  const second = await h.start(b.assistantId)
  await complete(second.driver)
  await second.activation.dispose()
  await h.runtime.dispose(); h.restart()
  const third = await h.start(a.assistantId, undefined, '任务一')
  assert.equal(third.child.id, first.child.id)
  assert.notEqual(second.child.id, first.child.id)
  assert.deepEqual(h.calls.map(item => item.kind), ['create', 'create', 'resume'])
  assert.equal(third.activation.replyEvents.length, 0)
  await third.driver.request(); third.driver.startAttempt()
  third.driver.chunk({ type: 'text-delta', index: 0, text: '新增片段' })
  third.driver.finish(usage(5)); third.driver.end('completed', '新任务回答')
  assert.equal((await third.activation.result).stopReason, 'completed')
  assert.doesNotMatch(JSON.stringify(third.activation.replyEvents), /旧历史文字/)
  await third.activation.dispose()
  // 清掉手工 start 的到达记录，再走独立聊天入口。
  await h.next(); await h.next(); await h.next()
  const chat = h.runtime.chat(a.assistantId, '新的聊天')
  const driver = await h.next()
  await complete(driver, 7, '聊天结果')
  assert.equal(await chat, '聊天结果')
  assert.equal(driver.agent.id, first.child.id)
  assert.equal(h.store.directory.quota(a.assistantId).totalUsed, 22)
})

test('切换角色不打断已经开始的一轮，下次在原会话采用新性格', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('角色切换成员', { personality: '本轮稳重措辞' }))
  const first = await h.start(member.assistantId)
  assert.match(await first.driver.prompt(), /本轮稳重措辞/u)
  h.store.directory.updateRoleStyle(member.assistantId, member.revision, {
    skinId: 'boy-glasses', voiceProfile: '茉莉', voiceDesign: '', personality: '下一轮使用轻快口吻',
  })
  assert.match(await first.driver.prompt(), /本轮稳重措辞/u)
  await complete(first.driver, 10, '原会话历史')
  await first.activation.dispose()
  const next = await h.start(member.assistantId)
  assert.equal(next.child.id, first.child.id)
  assert.doesNotMatch(await next.driver.prompt(), /本轮稳重措辞/u)
  assert.match(await next.driver.prompt(), /下一轮使用轻快口吻/u)
  await complete(next.driver)
  await next.activation.dispose()
})

test('成员企微会话按机器人和聊天范围持久隔离，桌面历史与确认记忆不丢失', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('企微成员', { capabilities: ['wecom'] }))
  h.memories.set(member.assistantId, '本人确认过的成员记忆')
  const desktop = await h.start(member.assistantId)
  await complete(desktop.driver, 10, '桌面私有历史')
  await desktop.activation.dispose()
  await h.next()
  h.allowChannelFollowup()
  const scopeA = 'a'.repeat(64), scopeB = 'b'.repeat(64)
  const chatA = h.runtime.chat(member.assistantId, '甲消息', undefined, 'wecom:single:主人', 'desktop', scopeA)
  void chatA.catch(() => undefined)
  const first = await h.next()
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), first.agent.id, '先登记专属会话再交付消息')
  assert.notEqual(first.agent.id, desktop.child.id)
  assert.doesNotMatch(JSON.stringify(first.events), /桌面私有历史/u)
  assert.match(await first.prompt(), /本人确认过的成员记忆/u)
  await complete(first, 10, '甲机器人历史')
  assert.equal(await chatA, '甲机器人历史')
  const chatB = h.runtime.chat(member.assistantId, '乙消息', undefined, 'wecom:single:主人', 'desktop', scopeB)
  const second = await h.next()
  assert.notEqual(second.agent.id, first.agent.id)
  assert.doesNotMatch(JSON.stringify(second.events), /甲机器人历史|桌面私有历史/u)
  await complete(second, 10, '乙机器人历史')
  assert.equal(await chatB, '乙机器人历史')
  await h.runtime.dispose(); h.restart()
  const againA = h.runtime.chat(member.assistantId, '甲后续', undefined, 'wecom:single:主人', 'desktop', scopeA)
  const resumed = await h.next()
  assert.equal(resumed.agent.id, first.agent.id)
  assert.match(JSON.stringify(resumed.events), /甲机器人历史/u)
  assert.doesNotMatch(JSON.stringify(resumed.events), /乙机器人历史|桌面私有历史/u)
  await complete(resumed, 10, '甲后续完成')
  assert.equal(await againA, '甲后续完成')
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, desktop.child.id)
  assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 40, '额度仍按成员累计')
  await assert.rejects(h.runtime.chat(member.assistantId, '无范围', undefined, 'wecom:single:主人'), /缺少可核验的会话范围/u)
  await assert.rejects(h.runtime.start(member.assistantId, [{ type: 'text', text: '无任务标识' }], new AbortController().signal, undefined, 'wecom'), /缺少独立任务标识/u)
  h.failResume()
  await assert.rejects(h.runtime.chat(member.assistantId, '不能换会话', undefined, 'wecom:single:主人', 'desktop', scopeA), /不可用.*未创建替代会话/u)
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), first.agent.id)
  assert.equal(h.runtime.busy(), false)
})

test('关闭助理团仍可打开未绑定成员的文档，不降级已有备课对话', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('备课讲解员', { capabilities: ['document'] }))
  const docs = documentFixture(t, h)
  const lookup = () => h.runtime.documentDialog(docs.turn(), docs.parent, undefined, false)
  h.setEnabled(false)
  assert.equal((await lookup()).assistantId, null)
  assert.equal(h.calls.length, 0)
  h.setEnabled(true)
  h.allowChannelFollowup()
  const started = h.runtime.chat(member.assistantId, '请读文档', undefined, undefined, 'desktop', undefined, docs.turn(), docs.parent)
  const driver = await h.next()
  await complete(driver)
  await started
  h.setEnabled(false)
  await assert.rejects(lookup(), /请启用助理团后继续/u)
  assert.equal(h.calls.length, 1, '没有另开模型会话')
})

test('文档备课及问答按已授权的真实文档和当前工作区续接；重开数据库、路径别名不分裂，换文档或工作区不串', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-document-persist-'))
  const h = await fixture(t, path.join(dir, 'team.sqlite'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const member = h.store.directory.create(draft('讲解成员', { capabilities: ['document', 'mail', 'computer'], permissionMode: 'full' }))
  h.memories.set(member.assistantId, '本人确认过的成员记忆')
  const desktop = await h.start(member.assistantId)
  await complete(desktop.driver, 10, '桌面私有历史')
  await desktop.activation.dispose()
  await h.next()
  h.allowChannelFollowup()
  const docs = documentFixture(t, h)
  const fallback = h.store.directory.create(draft('新的默认讲解成员', { capabilities: ['document'] }))
  const scopeA = documentSessionScope(docs.docPath, docs.cwd)
  assert.match(scopeA, /^[a-f0-9]{64}$/u, '文档范围是 64 位十六进制摘要')
  const run = (text: string, turn = docs.turn()) => h.runtime.chat(member.assistantId, text, undefined, undefined, 'desktop', undefined, turn, docs.parent)
  const get = (target = docs.docPath, history = true) => h.runtime.documentDialog(docs.turn('question', target), docs.parent, fallback.assistantId, history)
  const beforeLookup = h.calls.length
  const modelState = { modelOverride: null, effectiveModel: { provider: member.provider, model: member.model } }
  assert.deepEqual(await get(), { scopeKey: scopeA, sessionId: null, assistantId: fallback.assistantId, prepared: false, preparedFingerprint: null, turns: [], ...modelState })
  assert.equal(h.calls.length, beforeLookup, '打开备课界面不启动成员或创建模型会话')
  assert.ok(h.desktopCalls.every(call => call.command === 'document.verify'), '查询不读取文档正文')
  h.desktopCalls.length = 0
  const prepQuestion = '请读第 1 页；以后把订单校验称为验单'
  const prepFingerprint = docs.fingerprint()
  const prep = run(prepQuestion, { ...docs.turn('prepare'), fingerprint: prepFingerprint, question: '不能替换我的原话' })
  const first = await h.next()
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), first.agent.id, '文档会话先登记再交付')
  assert.notEqual(first.agent.id, desktop.child.id, '文档会话独立于桌面持久会话')
  assert.equal(first.agent.session.header.cwd, docs.cwd, '不能跟随父会话陈旧的 header.cwd')
  assert.doesNotMatch(JSON.stringify(first.events), /桌面私有历史/u)
  assert.match(await first.prompt(), /本人确认过的成员记忆/u, '记忆照常注入文档会话')
  assert.deepEqual(first.input?.content, [{ type: 'text', text: prepQuestion }], '历史中的真人输入不夹带全文和宿主指令')
  const target = { path: docs.docPath, bindingId: docs.binding(), fingerprint: prepFingerprint }
  assert.deepEqual(h.desktopCalls, [{ command: 'document.verify', payload: target }, { command: 'document.verify', payload: target }])
  assert.equal((await first.tool('read', { file_path: 'entry.ts' })).isError, false)
  assert.equal((await first.tool('grep', { path: docs.otherCwd })).isError, true, '不能指定其他项目')
  assert.equal((await first.tool('glob', { pattern: `${docs.otherCwd}/**/*.ts` })).isError, true)
  assert.equal((await first.tool('glob', { pattern: '{../other,src}/**/*.ts' })).isError, true)
  assert.equal((await first.tool('grep', { include: '../other/*.ts' })).isError, true)
  assert.equal((await first.tool('grep', { pattern: '[.][.]/' })).isError, false, 'grep pattern 是内容正则，不是文件路径')
  mkdirSync(path.join(docs.cwd, '~'))
  writeFileSync(path.join(docs.cwd, '~', 'local.ts'), '只是工作区内的同名文件')
  assert.equal((await first.tool('read', { file_path: '~/local.ts' })).isError, true, '不能用 ~ 绕过文件体解析')
  const redirect = path.join(docs.cwd, 'outside-link')
  symlinkSync(docs.otherCwd, redirect, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await first.tool('read', { file_path: `outside-link${path.sep}outside.ts` })).isError, true, '链接不能越界')
  assert.equal((await first.tool('companion_document_list')).isError, true)
  const beforeBlockedDoc = h.desktopCalls.length
  assert.match(JSON.stringify((await first.tool('companion_document_read', { path: docs.otherDoc })).content), /只能读取本会话/u)
  assert.equal(h.desktopCalls.length, beforeBlockedDoc, '即便另一份也获授权，当前会话不能顺手读取它')
  assert.equal((await first.tool('write')).isError, true)
  assert.equal((await first.tool('web_search')).isError, true)
  assert.equal((await first.tool('companion_member_remember')).isError, true)
  await first.preStep()
  const [reference, literal] = first.entered!
  assert.deepEqual(reference.source, { kind: 'companion-document-prepare', form: 'notice', summary: '引用授权文档', fingerprint: prepFingerprint })
  assert.equal(literal, first.input)
  assert.match(JSON.stringify(reference.content[0]), /仅在本人明确要求阅读或使用这份文档时/u)
  const block = reference.content[1]
  assert.equal(block.type, 'text')
  assert.deepEqual(JSON.parse((block as { text: string }).text.split('\n')[1]), { path: docs.docPath, name: path.basename(docs.docPath) })
  assert.ok(!JSON.stringify(first.entered).includes(docs.body), '真正模型入参只附引用，不附正文')
  await first.request(); first.startAttempt()
  const passage = { section: 0, maxChars: 500 }
  assert.match(JSON.stringify((await first.tool('companion_document_read', passage)).content), /测试原文/u)
  assert.deepEqual(h.desktopCalls.at(-1), { command: 'document.read', payload: { ...passage, ...target } })
  writeFileSync(docs.docPath, '请求期间变化的文档版本')
  const changedRead = JSON.stringify((await first.tool('companion_document_read', passage)).content)
  assert.match(changedRead, /文档版本已变化/u)
  assert.doesNotMatch(changedRead, /测试原文/u, '即使桌宠返回了新版本内容，模型也拿不到')
  writeFileSync(docs.docPath, docs.body)
  first.finish(usage(10)); first.end('completed', '验单是讲解局部口径')
  assert.equal(await prep, '验单是讲解局部口径')

  await h.runtime.dispose(); h.restart(true)
  h.setDesktopBinding('重新绑定的新代次')
  docs.setWorkspace(docs.alias(docs.cwd, 'workspace-alias'))
  const docAlias = path.join(docs.alias(docs.docs, 'doc-alias'), path.basename(docs.docPath))
  const callsAfterRestart = h.calls.length
  const dialog = await get(docAlias)
  assert.deepEqual(dialog, { scopeKey: scopeA, sessionId: first.agent.id, assistantId: member.assistantId, prepared: true, preparedFingerprint: prepFingerprint,
    turns: [{ question: prepQuestion, answer: '验单是讲解局部口径' }], ...modelState }, '换默认成员仍定位原备课人；只展示真实历史')
  assert.equal(h.calls.length, callsAfterRestart, '查询不启动模型或恢复写句柄')
  const question = run('带引文的模型请求：仅后台使用的段落素材', { ...docs.turn('question', docAlias), sessionId: dialog.sessionId!, question: '先解释验单？' })
  const resumed = await h.next()
  assert.equal(resumed.agent.id, first.agent.id, '重开 SQLite 与 runtime 后仍用同一会话')
  assert.match(JSON.stringify(resumed.events), /授权文档引用/u, '原对话的备课引用还在')
  assert.ok(!JSON.stringify(resumed.events).includes(docs.body), '不把文档正文写入会话供后续重发')
  assert.match(JSON.stringify(resumed.events), /验单是讲解局部口径/u, '模型备课答复还在')
  await complete(resumed, 10, '避免误读')
  assert.equal(await question, '避免误读')
  assert.deepEqual((await get()).turns, [...dialog.turns, { question: '先解释验单？', answer: '避免误读' }])
  assert.deepEqual((await get(docs.docPath, false)).turns, [], '讲解启动只查会话标识和备课版本')
  h.desktopCalls.length = 0
  const repeat = run('把已有材料再总结一遍', { ...docs.turn('prepare'), sessionId: dialog.sessionId!, fingerprint: prepFingerprint })
  const repeated = await h.next()
  assert.equal(repeated.agent.id, first.agent.id)
  await complete(repeated)
  await repeat
  assert.deepEqual(repeated.entered![0].content, reference.content, '相同版本仍只附文档引用')
  assert.ok(h.desktopCalls.every(call => call.command === 'document.verify'), '相同版本也不自动读取文档')
  writeFileSync(docs.docPath, '新版本正文也不自动上传')
  const update = run('请更新口径', { ...docs.turn('prepare'), sessionId: dialog.sessionId!, fingerprint: docs.fingerprint() })
  const updated = await h.next()
  assert.equal(updated.agent.id, first.agent.id)
  await complete(updated)
  await update
  assert.deepEqual(updated.entered![0].content, reference.content, '新版本仍只附相同的真实路径和文件名')
  assert.equal((await get()).preparedFingerprint, docs.fingerprint())

  const ids = new Set([first.agent.id])
  for (const [cwd, target] of [[docs.cwd, docs.otherDoc], [docs.otherCwd, docs.docPath]]) {
    docs.setWorkspace(cwd)
    assert.equal((await get(target)).sessionId, null, '不同文档或工作区不能查询到原备课会话')
    const other = run('不同的文档/工作区', docs.turn('question', target))
    const second = await h.next()
    assert.equal(second.agent.session.header.cwd, cwd)
    assert.equal(ids.has(second.agent.id), false)
    ids.add(second.agent.id)
    assert.doesNotMatch(JSON.stringify(second.events), /授权文档引用|验单|桌面私有历史/u)
    await complete(second)
    await other
  }
  await assert.rejects(h.runtime.chatRun(member.assistantId, '绕过文档选择', undefined, undefined, 'desktop', undefined, undefined, docs.parent, String(first.agent.id)), /从桌宠打开原文档/u)
  docs.setWorkspace(docs.cwd)
  docs.authorized.delete(docs.docPath)
  const callsBefore = h.calls.length
  await assert.rejects(run('授权撤销后不得读取既有历史'), /文档不在授权目录内/u)
  await assert.rejects(get(), /文档不在授权目录内/u)
  assert.equal(h.calls.length, callsBefore)
  assert.equal(docs.historyReads(), docs.historyCloses(), '读取历史始终释放只读句柄')
  docs.setRemote(true)
  await assert.rejects(run('不能用本机路径猜远程工作区'), /本机工作区/u)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, desktop.child.id)
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), first.agent.id)
  assert.equal(h.runtime.busy(), false)
})

test('备课核验错误的路径与版本、拒绝及取消；只有真实完成的轮次才记录已备课', { timeout: 15_000 }, async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('文档核验成员', { capabilities: ['document'] }))
  const docs = documentFixture(t, h)
  const { scopeKey, assistantId } = await h.runtime.documentDialog(docs.turn(), docs.parent, undefined, false)
  assert.equal(assistantId, member.assistantId, '没有预设讲解成员时，使用仅具备文档能力的专家')
  const target = { ...docs.turn('prepare'), scopeKey, fingerprint: docs.fingerprint() }
  const prepare = (turn: DocumentTurn = target, signal?: AbortSignal) => h.runtime.chat(member.assistantId, '我的备课请求', signal, undefined, 'desktop', undefined, turn, docs.parent)
  docs.setWorkspace(docs.otherCwd)
  await assert.rejects(prepare(), /工作区已变化/u)
  docs.setWorkspace(docs.cwd)
  const current = docs.desktopResponse('document.verify', target)
  for (const [changes, error] of [
    [{ path: docs.otherDoc }, /真实授权路径/u],
    [{ ok: false }, /真实授权路径/u],
    [{ fingerprint: undefined }, /文档版本已变化/u],
    [{ fingerprint: docs.fingerprint(docs.otherDoc) }, /文档版本已变化/u],
  ] as const) {
    h.setDesktopHandler(() => ({ ...current, ...changes }))
    await assert.rejects(prepare(), error)
  }
  h.setDesktopHandler(docs.desktopResponse)
  await assert.rejects(prepare({ ...target, fingerprint: docs.fingerprint(docs.otherDoc) }), /文档已修改/u)
  assert.equal(h.calls.length, 0)

  h.setDesktopHandler((command, payload) => {
    const result = docs.desktopResponse(command, payload)
    docs.setWorkspace(docs.otherCwd)
    return result
  })
  await assert.rejects(prepare(), /工作区已变化/u)
  docs.setWorkspace(docs.cwd)
  h.setDesktopHandler((command, payload) => {
    const result = docs.desktopResponse(command, payload)
    h.setDesktopBinding('另一个桌面绑定')
    return result
  })
  await assert.rejects(prepare(), /绑定或工作区已变化/u)
  h.setDesktopBinding(target.bindingId)
  const cancelled = new AbortController()
  h.setDesktopHandler((command, payload) => {
    const result = docs.desktopResponse(command, payload)
    cancelled.abort(new Error('测试取消发送'))
    return result
  })
  await assert.rejects(prepare(target, cancelled.signal), /测试取消发送/u)
  assert.equal(h.calls.length, 0, '迟到回执不会启动会话')

  h.setDesktopHandler((command, payload) => {
    const result = docs.desktopResponse(command, payload)
    docs.authorized.delete(docs.docPath)
    return result
  })
  await assert.rejects(prepare(), /不在授权目录/u)
  assert.ok(h.drivers.every(driver => driver.input === undefined), '二次核验失败，没有跟 agent followup')
  assert.equal(h.store.directory.getChannelSession(member.assistantId, documentSessionScope(docs.docPath, docs.cwd)), null)
  docs.authorized.add(docs.docPath)

  // Verify can attest to the path/version only. A receipt with extra fields cannot inject other data.
  h.setDesktopHandler((command, payload) => ({ ...docs.desktopResponse(command, payload), text: '伪造正文', image: '伪造图片' }))
  const rejectedByModel = prepare()
  const driver = await h.next()
  await driver.preStep()
  assert.doesNotMatch(JSON.stringify(driver.entered), /伪造正文|伪造图片/u)
  await assert.rejects(driver.request(async () => { throw new Error('模型未完成备课') }), /模型未完成备课/u)
  driver.end('error', '')
  await assert.rejects(rejectedByModel, /模型未完成备课/u)
  const lookup = await h.runtime.documentDialog(target, docs.parent, member.assistantId, true)
  assert.equal(lookup.sessionId, driver.agent.id, '失败保留原会话可再试')
  assert.equal(lookup.preparedFingerprint, null, '只有持久完成的模型轮次可核实备课')
  assert.deepEqual(lookup.turns, [])

  const unpinned = prepare({ ...target, fingerprint: undefined, sessionId: String(lookup.sessionId) })
  const resumed = await h.next()
  assert.equal(resumed.agent.id, lookup.sessionId)
  await complete(resumed)
  await unpinned
  const withoutVersion = await h.runtime.documentDialog(target, docs.parent, member.assistantId, true)
  assert.equal(withoutVersion.preparedFingerprint, null, '无版本校验的旧请求只可继续聊天，不能声明文档版本已备课')
  assert.deepEqual(withoutVersion.turns, [{ question: '我的备课请求', answer: '本次成员回复' }])
  assert.ok(h.desktopCalls.every(call => call.command === 'document.verify'))
})

test('文档模型可在首发前保存；切换、恢复默认、预读/讲解/问答均复用原日志', { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-document-model-'))
  const h = await fixture(t, path.join(dir, 'team.sqlite'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const docs = documentFixture(t, h)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('可换对话模型', { provider: '', model: '', capabilities: ['document'], permissionMode: 'full' }))
  const assistantId = member.assistantId
  const target = docs.turn()
  const scopeKey = documentSessionScope(docs.docPath, docs.cwd)
  const defaultModel = h.options.defaultModel()
  const initial = { provider: 'configured-one', model: 'large' }
  const next = { provider: 'configured-two', model: 'capable' }
  for (const { provider, model } of [initial, next]) docs.catalog.set(provider, [model])
  docs.parent.model.select({ provider: 'unconfigured', model: 'missing' })
  const lookup = (file = docs.docPath) => h.runtime.documentDialog(docs.turn('question', file), docs.parent, assistantId, true)
  const set = (model: typeof initial | null, sessionId: string | null = null) =>
    h.runtime.setDocumentModel(target, docs.parent, { assistantId, scopeKey, sessionId }, model)
  assert.equal((await lookup()).effectiveModel, null)
  assert.deepEqual(await set(initial), { modelOverride: initial, effectiveModel: initial })
  assert.equal(h.store.directory.getChannelSession(assistantId, scopeKey), null)
  assert.equal(h.store.directory.quota(assistantId).totalUsed, 0)
  assert.equal(h.calls.length, 0, '只验证目录，不启动模型或会话')
  await h.runtime.dispose(); h.restart(true)
  assert.deepEqual((await lookup()).modelOverride, initial)

  const run = (text: string, turn: DocumentTurn) => h.runtime.chat(assistantId, text, undefined, undefined, 'desktop', undefined, turn, docs.parent)
  const finish = async (driver: Driver, model: typeof initial, text: string) => {
    assert.deepEqual(driver.agent.model.current(), model)
    await driver.preStep()
    assert.deepEqual(await driver.request(async () => ({ ...driver.agent.model.current()!, maxTokens: 100 })), { ...model, maxTokens: 80 })
    driver.startAttempt(); driver.finish(usage(10)); driver.end('completed', text)
  }
  const prepared = run('第一次备课', { ...docs.turn('prepare'), scopeKey, fingerprint: docs.fingerprint() })
  const first = await h.next()
  await finish(first, initial, '原材料备课口径')
  await prepared
  const id = String(first.agent.id)
  await assert.rejects(set(next), /会话已变化/u, '建会话后，空 pin 不能覆盖原对话')
  assert.deepEqual(await set(next, id), { modelOverride: next, effectiveModel: next })

  const narrated = run('开始讲解', { ...target, scopeKey, sessionId: id, question: null })
  const narration = await h.next()
  assert.equal(narration.agent.id, id)
  assert.match(JSON.stringify(narration.events), /原材料备课口径/u)
  assert.equal((await narration.tool('write')).isError, true, '切换为另一提供方不放开文档权限')
  await finish(narration, next, '讲解稿')
  await narrated
  const asked = run('接着问', { ...target, scopeKey, sessionId: id })
  const answer = await h.next()
  assert.equal(answer.agent.id, id)
  await finish(answer, next, '追问答复')
  await asked
  assert.deepEqual((await lookup()).turns, [{ question: '第一次备课', answer: '原材料备课口径' }, { question: '接着问', answer: '追问答复' }])

  assert.equal((await lookup(docs.otherDoc)).modelOverride, null)
  docs.setWorkspace(docs.otherCwd)
  assert.equal((await lookup()).modelOverride, null)
  docs.setWorkspace(docs.cwd)
  const normal = await h.start(assistantId)
  await h.next()
  assert.notEqual(normal.child.id, id)
  await finish(normal.driver, defaultModel, '普通工作')
  await normal.activation.dispose()

  docs.catalog.delete(next.provider)
  const stale = await lookup()
  assert.deepEqual(stale.modelOverride, next, '失效的选择仍可显示，不能悄悄回退')
  assert.equal(stale.effectiveModel, null)
  assert.equal(stale.sessionId, id)
  const callsBefore = h.calls.length
  await assert.rejects(run('不可换发现的模型', { ...target, scopeKey, sessionId: id }), /保存的模型目前不可用/u)
  assert.equal(h.calls.length, callsBefore)
  assert.deepEqual(await set(null, id), { modelOverride: null, effectiveModel: null }, '默认目录仍失效也可以撤销指定选择')
  docs.parent.model.select(defaultModel)
  assert.deepEqual((await lookup()).effectiveModel, defaultModel)
  const restored = run('默认恢复后再问', { ...target, scopeKey, sessionId: id })
  const last = await h.next()
  assert.equal(last.agent.id, id)
  assert.match(JSON.stringify(last.events), /原材料备课口径/u)
  await finish(last, defaultModel, '默认答复')
  await restored
  assert.equal(h.calls.filter(call => call.kind === 'create' && call.id === id).length, 1)
  assert.equal(h.store.directory.get(assistantId)?.revision, member.revision)
})

test('文档模型选择拒绝重叠保存、运行期间提交及旧绑定', { timeout: 15_000 }, async t => {
  const h = await fixture(t)
  const docs = documentFixture(t, h)
  const member = h.store.directory.create(draft('模型竞争', { capabilities: ['document'] }))
  const pin = { assistantId: member.assistantId, scopeKey: documentSessionScope(docs.docPath, docs.cwd), sessionId: null }
  const model = { provider: 'configured-write', model: 'exact' }
  docs.catalog.set(model.provider, [model.model])
  const entered = deferred<void>(), proceed = deferred<void>()
  docs.beforeCatalog(async provider => { if (provider === model.provider) { entered.resolve(); await proceed.promise } })
  const target = docs.turn()
  const set = (value: typeof model | null) => h.runtime.setDocumentModel(target, docs.parent, pin, value)
  const updating = set(model)
  void updating.catch(() => undefined)
  await entered.promise
  await assert.rejects(set(null), /正在保存/u)
  const current = await h.start(member.assistantId)
  proceed.resolve()
  await assert.rejects(updating, /正在处理其他请求/u)
  await complete(current.driver)
  await current.activation.dispose()
  assert.equal(h.store.directory.getDocumentModel(pin.assistantId, pin.scopeKey), null)
  h.setDesktopBinding('换绑')
  await assert.rejects(set(model), /桌面绑定或工作区已变化/u)
  assert.equal(h.store.directory.getDocumentModel(pin.assistantId, pin.scopeKey), null)
})

test('文档问答用真实成员作用域和 /chat requestId 推送思考与工具快照，不读取过去的轮次', { timeout: 15_000 }, async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const presenter = h.store.directory.create(draft('问答成员', { capabilities: ['document'] }))
  const elsewhere = h.store.directory.create(draft('另一个成员', { capabilities: ['document'] }))
  const docs = documentFixture(t, h)
  const docKey = docs.docPath
  const preload = h.runtime.chat(presenter.assistantId, '预读全文', undefined, undefined, 'desktop', undefined, docs.turn('preload'), docs.parent)
  const pre = await h.next()
  pre.record('tool/call', { turn: pre.turn, step: 1, callId: 'old', name: '旧预读工具', arguments: '{}' })
  assert.equal((await pre.tool('read', { file_path: 'entry.ts' })).isError, true, '即使提示词要求，预读也不能读工作区')
  assert.match(JSON.stringify((await pre.tool('companion_document_read')).content), /测试原文/u)
  await complete(pre, 10, '预读正文')
  await preload

  const home = mkdtempSync(path.join(tmpdir(), 'dsh-doc-progress-'))
  const bridge = new SessionBridge({ dshHome: home })
  const approvals = new ApprovalService(h.store, { ttlMs: 60_000, runtimeEpoch: bridge.epoch })
  const team = new TeamService(h.root, h.store, { teamId: '测试', provider: 'spawn', members: h.runtime,
    maxConcurrentInference: 2, maxConcurrentSideEffect: 1, taskTimeoutMs: 10_000, defaultBudgetTokens: 0,
    seats: [], denyExpertTools: [], approvals, logger: quiet })
  const companion = new CompanionTaskRuntime(h.store, approvals, { epoch: bridge.epoch })
  companion.attachMemberManagement(new MemberManagement({ directory: h.store.directory, runtime: h.runtime, memories: {} as never,
    enabled: () => true, setMode: async () => {}, defaultModel: h.options.defaultModel, changed: () => {},
    documentParent: () => bridge.sessionAgent() as Agent | undefined }))
  bridge.attachCompanion(companion, approvals)
  companion.start()
  h.beforeClose(async () => { await companion.dispose(); await bridge.dispose(); await team.dispose(); rmSync(home, { recursive: true, force: true }) })
  const { port } = await bridge.bind(docs.parent)
  const bindingId = bridge.currentDesktopBinding()!
  h.setDesktopBinding(bindingId)
  bridge.attachTeam(team, approvals)
  const { token } = JSON.parse(readFileSync(path.join(home, 'personal-assistant', 'bridge.json'), 'utf8'))
  const { companionOwnerToken } = JSON.parse(readFileSync(path.join(home, 'personal-assistant', 'bridge-approval.json'), 'utf8'))
  const url = `http://127.0.0.1:${port}`
  const post = (route: string, body: object, owner = true) => fetch(`${url}${route}?token=${token}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(owner ? { 'x-dsh-companion-token': companionOwnerToken } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  })
  const payload = { assistantId: presenter.assistantId, docKey, bindingId, text: '仅送成员的问句' }
  const dialogRoute = '/companion/v1/members/doc-dialog'
  const modelRoute = '/companion/v1/members/doc-model'
  const lookupPayload = { assistantId: elsewhere.assistantId, docKey, bindingId }
  const scopeKey = documentSessionScope(docs.docPath, docs.cwd)
  const defaultModel = { provider: presenter.provider, model: presenter.model }
  const model = { provider: 'configured-http', model: 'exact' }
  docs.catalog.set(model.provider, [model.model])
  const pin = { docKey, bindingId, scopeKey, sessionId: String(pre.agent.id), assistantId: presenter.assistantId, model }
  assert.equal((await post(dialogRoute, lookupPayload, false)).status, 403, '桌面 owner 才能读私有文档对话')
  assert.equal((await post(modelRoute, pin, false)).status, 403, '聊天令牌不能修改文档对话模型')
  assert.equal((await post(modelRoute, { ...pin, sessionId: undefined })).status, 422, '必须显式钉住原会话或 null')
  for (const stale of [{ bindingId: '旧绑定' }, { scopeKey: 'a'.repeat(64) }, { sessionId: null }, { assistantId: elsewhere.assistantId },
    { model: { ...model, model: '未配置' } }]) {
    const rejected = await post(modelRoute, { ...pin, ...stale })
    assert.equal(rejected.status, 409)
    assert.equal((await rejected.json()).ok, false)
  }
  assert.deepEqual(await (await post(modelRoute, pin)).json(), { ok: true, modelOverride: model, effectiveModel: model })
  assert.equal(h.calls.length, 1, '选择模型不恢复会话、不开新会话')
  assert.equal((await post(dialogRoute, { ...lookupPayload, bindingId: '旧绑定' })).status, 409)
  assert.equal((await post('/chat', payload, false)).status, 403, '聊天令牌不能访问授权文档会话')
  assert.equal((await post('/chat', { ...payload, bindingId: '旧绑定' })).status, 409)
  assert.equal((await post('/chat', { ...payload, assistantId: undefined, docPrepare: true })).status, 400, '备课不回落到总助理')
  assert.equal((await post('/chat', { ...payload, docKey: undefined, docPrepare: true })).status, 400, '备课必须指定已打开的文档')
  assert.equal((await post('/chat', { ...payload, text: '  ', docPrepare: true })).status, 400, '不能用空消息触发备课')
  const send = async (requestId: string, assistantId: string, docProgress?: true, docPrepare?: true) => {
    const response = await post('/chat', { ...payload, requestId, assistantId, docProgress, docPrepare,
      ...(docPrepare ? { docScope: scopeKey, docSessionId: pin.sessionId, docFingerprint: docs.fingerprint() } : {}) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).requestId, requestId)
    return h.next()
  }
  const events: BridgeEvent[] = []
  const entries = (event: BridgeEvent) => (event.payload as { entries: SessionEntry[] }).entries
  const nextEvent = async (matches: (event: BridgeEvent) => boolean) => {
    const signal = AbortSignal.timeout(5_000)
    while (!events.some(matches)) {
      const response = await fetch(`${url}/events?token=${token}&since=${events.at(-1)?.seq ?? 0}`, { signal })
      const page = await response.json() as { events: BridgeEvent[] }
      events.push(...page.events)
    }
    return events.find(matches)!
  }
  const forRequest = (type: BridgeEvent['type'], id: string) => (event: BridgeEvent) => event.type === type && event.id === id
  const prep = await send('doc-prep', presenter.assistantId, undefined, true)
  assert.equal(prep.agent.id, pre.agent.id, '显式备课与预读走同一个会话')
  assert.deepEqual(prep.agent.model.current(), model)
  assert.deepEqual(prep.input?.content, [{ type: 'text', text: payload.text }])
  assert.equal((await prep.tool('read', { file_path: 'entry.ts' })).isError, false)
  await complete(prep, 10, '备课的工作区知识')
  assert.equal((await nextEvent(forRequest('reply', 'doc-prep'))).reply, '备课的工作区知识')
  assert.deepEqual(await (await post(dialogRoute, lookupPayload)).json(), { ok: true, prepMode: 'reference', sessionId: pre.agent.id,
    scopeKey, assistantId: presenter.assistantId, prepared: true, preparedFingerprint: docs.fingerprint(), modelOverride: model, effectiveModel: model,
    turns: [{ question: payload.text, answer: '备课的工作区知识' }] })
  const spawnedBeforeMismatch = h.calls.length
  assert.equal((await post('/chat', { ...payload, requestId: 'doc-wrong-session', assistantId: elsewhere.assistantId, docSessionId: pre.agent.id })).status, 200)
  assert.match((await nextEvent(forRequest('reply', 'doc-wrong-session'))).error ?? '', /未新建替代会话/u)
  assert.equal(h.calls.length, spawnedBeforeMismatch, '被钉住的会话不能被别的成员接管或替换')
  const question = await send('doc-qa-A', presenter.assistantId, true)
  assert.equal(question.agent.id, pre.agent.id, '复用预读会话也不能从历史重放过程')
  assert.deepEqual(question.agent.model.current(), model)
  assert.match(JSON.stringify(question.events), /备课的工作区知识/u)
  assert.equal((await post(modelRoute, { ...pin, model: null })).status, 409, '忙时不能改本对话的模型')
  question.record('tool/call', { turn: question.turn - 1, step: 1, callId: 'wrong', name: '迟到的旧轮工具' })
  assert.equal((await post('/chat', { ...payload, requestId: 'doc-qa-busy' })).status, 200)
  assert.match((await nextEvent(forRequest('reply', 'doc-qa-busy'))).error ?? '', /未排队/u)
  const other = await send('doc-lecture', elsewhere.assistantId)
  other.record('tool/call', { turn: other.turn, step: 1, callId: 'other', name: '逐段讲解的工具' })
  await complete(other)

  await question.preStep(); await question.request()
  const attemptId = 'doc-native-attempt'
  question.frame({ type: 'start', attemptId, revision: 1, turn: question.turn, step: 1 })
  const chunk = (index: number, value: object, agent = question.agent) => {
    question.frame({ type: 'chunk', attemptId, revision: index + 2, index, time: Date.now(), chunk: value }, agent)
  }
  chunk(0, { type: 'reasoning-delta', index: 0, text: '现查' })
  chunk(0, { type: 'reasoning-delta', index: 0, text: '重复帧' })
  chunk(1, { type: 'reasoning-delta', index: 0, text: '另一成员的思考' }, other.agent)
  chunk(1, { type: 'text-delta', index: 1, text: '只给正文链的片段' })
  chunk(2, { type: 'tool-call-delta', index: 2, id: 'read-a', name: 'read', argumentsDelta: '{' })
  const first = entries(await nextEvent(forRequest('doc/progress', 'doc-qa-A')))
  assert.deepEqual(first.map(e => [e.kind, e.text, e.status, e.streaming]), [
    ['think', '现查', undefined, true], ['tool', '{', 'preparing', true],
  ])
  const tool = { type: 'tool-call', id: 'read-a', name: 'read', arguments: '{"file_path":"文档.md"}' }
  question.record('assistant/message', { turn: question.turn, step: 1, usage: usage(8), message: { content: [
    { type: 'reasoning', text: '现查证据' }, { type: 'text', text: '中间正文' }, tool,
  ] } })
  question.frame({ type: 'end', attemptId, revision: 5, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: question.events.at(-1)!.seq } })
  question.record('tool/call', { turn: question.turn, step: 1, callId: tool.id, name: tool.name, arguments: tool.arguments })
  question.record('tool/result', { turn: question.turn, step: 1, message: { role: 'tool', toolCallId: tool.id,
    content: [{ type: 'text', text: `只读回执${'长'.repeat(5_000)}大回执末尾` }, { type: 'file', attachment: { name: '不能转发附件' } }] }, meta: { secret: '不转发宿主元数据' } })
  question.record('assistant/message', { turn: question.turn, step: 2, message: { content: [
    { type: 'reasoning', text: '基于回执组织答案' }, { type: 'text', text: '最终答复' },
  ] } })
  question.end('completed', '')
  const reply = await nextEvent(forRequest('reply', 'doc-qa-A'))
  assert.equal(reply.reply, '最终答复')
  assert.deepEqual(await (await post(modelRoute, { ...pin, model: null })).json(), { ok: true, modelOverride: null, effectiveModel: defaultModel })
  const progress = events.filter(event => event.type === 'doc/progress')
  assert.ok(progress.every(event => event.id === 'doc-qa-A' && event.seq < reply.seq))
  assert.deepEqual(progress.flatMap(entries).filter(e => e.id === first[1].id).map(e => e.status), ['preparing', 'pending', 'running', 'completed', 'completed'])
  const final = entries(progress.at(-1)!)
  assert.deepEqual(final.map(e => [e.kind, e.text, e.streaming]), [
    ['think', '现查证据', false], ['tool', tool.arguments, false], ['think', '基于回执组织答案', false],
  ])
  assert.equal(final[1].name, 'read')
  assert.match(final[1].result ?? '', /^只读回执长+\n…（已截断）$/u)
  assert.ok(final[1].result!.length <= 4_000)
  assert.equal(final[1].seq, first[1].seq)
  assert.ok(final.every(e => e.role === 'assistant' && e.turn === question.turn))
  assert.doesNotMatch(JSON.stringify(progress), /旧预读|迟到的旧轮|逐段讲解|另一成员|问句|正文|最终答复|附件|元数据|大回执末尾/u)
  assert.doesNotMatch(team.latestReports(), /备课的工作区知识|最终答复/u, '文档问答不交给总助理作为通用任务历史')
  const moved = await send('doc-qa-moved', presenter.assistantId, true)
  await moved.preStep(); await moved.request(); moved.startAttempt()
  docs.setWorkspace(docs.otherCwd)
  moved.chunk({ type: 'reasoning-delta', index: 0, text: '不得推送的旧思考' })
  moved.chunk({ type: 'text-delta', index: 1, text: '不得推送的旧正文' })
  await new Promise(resolve => setTimeout(resolve, 400))
  moved.finish(usage(10)); moved.end('completed', '不得推送的旧结论')
  assert.match((await nextEvent(forRequest('reply', 'doc-qa-moved'))).error ?? '', /未返回旧文档会话/u)
  assert.doesNotMatch(JSON.stringify(events), /不得推送/u)
  docs.setWorkspace(docs.cwd)
  const stale = team.submitTask({ ownerId: presenter.assistantId, goal: '遗留文档任务', originChannel: DOCUMENT_TASK_ORIGIN })
  const retried = (await team.runReady(docs.parent, AbortSignal.timeout(5_000))).find(output => output.task.taskId === stale.taskId)
  assert.equal(retried?.stopReason, 'document-scope-unavailable', '重启等场景缺少桌面授权时，不将文档请求当作普通团队任务重放')

  const closing = await send('doc-qa-close', presenter.assistantId, true)
  closing.record('tool/call', { turn: closing.turn, step: 1, callId: 'read-close', name: 'read' })
  await nextEvent(forRequest('doc/progress', 'doc-qa-close'))
  const cancelled = await post('/chat/cancel', { id: 'doc-qa-close' })
  assert.equal((await cancelled.json()).state, 'terminated')
  assert.equal(closing.cancelCalls, 1)
  closing.record('tool/result', { turn: closing.turn, step: 1, message: { toolCallId: 'read-close', content: [{ type: 'text', text: '迟到回执' }] } })
  assert.equal((await nextEvent(forRequest('reply', 'doc-qa-close'))).ok, false)
  assert.equal(events.filter(forRequest('doc/progress', 'doc-qa-close')).length, 1)
})

test('预读、文档追问、备课用绑定会话的当前选择；复用旧 scoped 日志也不沿用失效型号', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const docs = documentFixture(t, h)
  const member = h.store.directory.create(draft('跟随桌面模型', { capabilities: ['document'], provider: '', model: '', dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const stale = { provider: 'lakala-pri', model: 'deepseek-flash' }
  const initial = { provider: 'mimo', model: 'mimo-v2-flash' }
  const next = { provider: 'mimo', model: 'mimo-v2-pro' }
  const requestHeader = { type: 'request/header', data: { header: { config: stale }, reason: 'initial' } }
  const parent = docs.parent
  parent.session.append('request/header', requestHeader.data as never)
  parent.model.select(initial) // 父会话还没实际请求，不能取旧 header 或全局默认。
  const docKey = docs.docPath
  const scriptModels: unknown[] = []
  const service = new MemberManagement({ directory: h.store.directory, runtime: h.runtime, memories: {} as never,
    enabled: () => true, setMode: async () => {}, defaultModel: h.options.defaultModel, changed: () => {},
    documentParent: () => parent,
    docScript: async model => { scriptModels.push(model); return { ok: true, text: '', covers: ['code'], imageUnsupported: false } },
  })
  const preload = service.request('POST', '/companion/v1/members/doc-preload', { assistantId: member.assistantId, docKey, text: '全文', bindingId: docs.binding() })
  const first = await h.next()
  assert.deepEqual(first.agent.model.current(), initial)
  assert.equal((await first.tool('companion_document_read')).isError, false)
  await complete(first, 10, '预读已完成')
  assert.deepEqual((await preload).body, { ok: true })

  const id = String(first.agent.id)
  h.logs.get(id)!.push(requestHeader, { type: 'model/selection', data: stale }) // 模拟升级前留下的路由。
  await h.runtime.dispose(); h.restart()
  parent.model.select(next)
  const question = await h.runtime.start(member.assistantId, [{ type: 'text', text: '追问' }], new AbortController().signal,
    undefined, 'desktop', docs.turn(), parent)
  const resumed = await h.next()
  assert.equal(String(question.child.id), id, '不扔 scoped 会话或另开一条')
  assert.match(JSON.stringify(resumed.events), /预读已完成/)
  assert.deepEqual(resumed.agent.model.current(), next, '宿主真实的 selection 投影必须覆盖旧头及旧 pending')
  await resumed.preStep()
  const routed = await resumed.request(async () => ({ ...resumed.agent.model.current()!, maxTokens: 100 }))
  assert.deepEqual(routed, { ...next, maxTokens: 80 })
  resumed.startAttempt(); resumed.finish(usage(10)); resumed.end()
  assert.equal((await question.activation.result).stopReason, 'completed')
  await question.activation.dispose()

  const script = await service.request('POST', '/companion/v1/members/doc-script', { assistantId: member.assistantId,
    name: '文档.md', visuals: [{ kind: 'code', source: 'return true' }] })
  assert.equal((script.body as { ok: boolean }).ok, true)
  assert.deepEqual(scriptModels, [next])
})

test('文档续聊对显式成员使用精确配置；未绑发起会话的空配置不走旧模型或全局默认', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const docs = documentFixture(t, h)
  const scope = documentSessionScope(docs.docPath, docs.cwd)
  const exact = { provider: 'precise-provider', model: 'precise/model' }
  const stale = { provider: 'lakala-pri', model: 'deepseek-flash' }
  const pinned = h.store.directory.create(draft('指定模型', { ...exact, capabilities: ['document'], dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const inherited = h.store.directory.create(draft('空配置模型', { provider: '', model: '', capabilities: ['document'], dailyTokenLimit: 0, totalTokenLimit: 0 }))
  for (const member of [pinned, inherited]) {
    const id = `member-document-${member.assistantId}`
    h.store.directory.setChannelSession(member.assistantId, scope, id)
    h.logs.set(id, [{ type: 'request/header', data: { header: { config: stale }, reason: 'initial' } }])
    h.headers.set(id, { cwd: docs.cwd })
  }
  await assert.rejects(h.runtime.chat(inherited.assistantId, '没有父会话', undefined, undefined, 'desktop', undefined, docs.turn()), /没有可继承的模型/)
  assert.equal(h.calls.length, 0)

  const reply = h.runtime.chat(pinned.assistantId, '指定模型追问', undefined, undefined, 'desktop', undefined, docs.turn(), docs.parent)
  const resumed = await h.next()
  assert.equal(h.calls[0]?.kind, 'resume')
  assert.deepEqual(resumed.agent.model.current(), exact)
  await complete(resumed)
  assert.equal(await reply, '本次成员回复')

  const attempts: unknown[] = []
  const missing = '显式配置的模型不存在'
  const scriptHost = { get: (name: string) => name === 'llm' ? { prepareCall: async (config: unknown) => {
    attempts.push(config); throw new Error(missing)
  } } : undefined } as never
  let bound: Agent | undefined
  const service = new MemberManagement({ directory: h.store.directory, runtime: h.runtime, memories: {} as never,
    enabled: () => true, setMode: async () => {}, defaultModel: h.options.defaultModel, changed: () => {},
    documentParent: () => bound, docScript: (model, input) => writeDocScript(scriptHost, model, input) })
  const script = (assistantId: string) => service.request('POST', '/companion/v1/members/doc-script', { assistantId,
    name: '文档.md', visuals: [{ kind: 'code', source: 'return true' }] })
  assert.equal((await script(inherited.assistantId)).body.code, 'UNAVAILABLE')
  assert.deepEqual(attempts, [])
  bound = docs.parent
  assert.deepEqual((await script(pinned.assistantId)).body, { ok: false, code: 'FAILED', error: missing })
  assert.deepEqual(attempts, [{ ...exact, maxTokens: 4096 }], '显式模型失效不偷偷换成绑定模型')
})

test('恢复失败不创建替代会话，持久收件箱残留不自动重发', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('持久成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver); await first.activation.dispose()
  h.beforeSetup(driver => { Object.assign(driver.agent.inbox, { nextTurn: [{}] }) })
  await assert.rejects(h.start(member.assistantId), /不可用.*未结输入/)
  h.failResume()
  await assert.rejects(h.start(member.assistantId), /不可用.*读取失败/)
  assert.equal(h.calls.filter(item => item.kind === 'create').length, 1)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, first.child.id)
  assert.equal(h.runtime.busy(), false)
})

test('真实工具过滤与 guard，零能力仍可回答及提交本成员记忆，引用不可伪造', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('无外部能力'))
  h.memories.set(member.assistantId, '仅甲的记忆 {{字面量}}')
  h.memories.set('其他成员', '乙的私密记忆')
  const { driver, activation } = await h.start(member.assistantId)
  const prompt = await driver.prompt()
  assert.match(prompt, /仅甲的记忆 \{\{字面量\}\}/)
  assert.doesNotMatch(prompt, /总助理私有|乙的私密/)
  for (const name of ['read', 'bash', 'write', 'subagent', 'desktop_team_assign', 'personal_assistant_remember_preference', 'personal_assistant_list_preferences', 'companion_set_owner']) {
    assert.equal((await driver.tool(name)).isError, true, name)
    assert.equal(h.root.tools.get(name, driver.agent), undefined, '模型看不到未授权全局工具')
  }
  const remembered = await driver.tool('companion_member_remember', { kind: 'project_fact', topic: '事项', text: '记忆候选', assistantId: '其他成员', sourceRefs: ['伪造'] })
  assert.equal(remembered.isError, false)
  assert.deepEqual(h.proposals, [{ id: member.assistantId, input: { kind: 'project_fact', topic: '事项', text: '记忆候选',
    sourceRefs: [`session:${driver.agent.id}`, `message:${driver.input!.id}`] } }])
  const other = { id: '外部', session: {}, ctx: {} } as Agent
  const childScope = createScope(driver.scope.ctx, other, { parent: driver.agent })
  Object.assign(other, { ctx: childScope.ctx })
  try {
    assert.equal((await driver.tool('companion_member_remember', { kind: 'project_fact', topic: '事项', text: '不能越权' }, other)).isError, true)
    assert.doesNotMatch(await driver.prompt(other), /仅甲的记忆/)
    const original = { provider: '外部提供方', model: '外部模型', maxTokens: 12 }
    assert.deepEqual(await agentEvents(h.root, other).waterfall('agent/request', { turn: 1, step: 1, signal: driver.controller.signal }, async () => original), original)
    driver.frame({ type: 'start', turn: 1, attemptId: '跨代理', revision: 1, step: 1 }, other)
    assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 0)
  } finally { await childScope.dispose() }
  await complete(driver); await activation.dispose()
  assert.equal(h.root.tools.get('companion_member_remember', driver.agent), undefined, '局部工具随上下文释放')
})

test('能力精确映射，允许工具仍与只读白名单取交集，邮件不绕过原审批', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('能力成员', { capabilities: ['mail', 'activity', 'reminders'], allowedTools: ['read'] }))
  // 恶意或旧目录数据也不能把白名单外工具带入运行时；仅覆盖 get，其他方法保留真实目录的 this。
  h.options.directory = new Proxy(h.store.directory, { get(target, key) {
    if (key === 'get') return (id: string) => ({ ...target.get(id)!, allowedTools: ['read', 'bash', 'write', 'subagent', 'personal_assistant_list_preferences'] })
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value
  } })
  const { driver, activation } = await h.start(member.assistantId)
  for (const name of ['read', 'personal_assistant_today', 'personal_assistant_get_draft', 'personal_assistant_save_draft', 'companion_create_reminder', 'companion_task_status']) assert.equal((await driver.tool(name)).isError, false, name)
  const mail = await driver.tool('personal_assistant_send_mail')
  assert.match(JSON.stringify(mail), /待本人审批/)
  for (const name of ['bash', 'write', 'subagent', 'personal_assistant_list_preferences', 'personal_assistant_start', 'personal_assistant_delete_activity', 'companion_set_owner']) assert.equal((await driver.tool(name)).isError, true, name)
  await complete(driver); await activation.dispose()
})

test('会议能力只在桌面来源注册工具，并驱动一次性桌面命令', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('会议成员', { capabilities: ['meeting'] }))
  const first = await h.start(member.assistantId)
  await h.next()
  const started = await first.driver.tool('companion_meeting_start', { name: '周会' })
  assert.equal(started.isError, false)
  assert.deepEqual(h.desktopCalls[0], { command: 'meeting.recording.start',
    payload: { bindingId: '当前桌面绑定', name: '周会', sources: 'mic+loopback', retentionDays: 30 } })
  const stopped = await first.driver.tool('companion_meeting_stop')
  assert.equal(stopped.isError, false)
  assert.deepEqual(h.desktopCalls[1], { command: 'meeting.recording.stop', payload: { bindingId: '当前桌面绑定' } })
  const status = await first.driver.tool('companion_meeting_status')
  assert.equal(status.isError, false)
  assert.match(JSON.stringify(status), /meeting.status/)
  h.setDesktopBinding('已切换绑定')
  const stale = await first.driver.tool('companion_meeting_start', { name: '旧绑定不能开录' })
  assert.match(JSON.stringify(stale), /桌面会话已变化/u)
  assert.equal(h.desktopCalls.length, 3)
  await complete(first.driver)
  await first.activation.dispose()

  const second = await h.runtime.start(member.assistantId, [{ type: 'text', text: '邮件来源不能开麦' }], new AbortController().signal, undefined, 'mail')
  const driver = await h.next()
  const denied = await driver.tool('companion_meeting_start', { name: '不该开' })
  assert.equal(denied.isError, true)
  assert.equal(h.desktopCalls.length, 3)
  await complete(driver)
  await second.activation.dispose()
})

test('会议邮件交接只向同时具备会议和邮件能力的桌面成员开放，渠道来源不可借用', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('会议邮件成员', { capabilities: ['meeting', 'mail'] }))
  const desktop = await h.start(member.assistantId)
  await h.next()
  assert.equal((await desktop.driver.tool('personal_assistant_meeting_artifacts')).isError, false)
  assert.equal((await desktop.driver.tool('personal_assistant_send_meeting_minutes')).isError, false)
  await complete(desktop.driver); await desktop.activation.dispose()
  h.allowChannelFollowup()
  const remote = await h.runtime.start(member.assistantId, [{ type: 'text', text: '企微任务' }], new AbortController().signal, '企微任务-2', 'wecom')
  const driver = await h.next()
  assert.equal((await driver.tool('personal_assistant_meeting_artifacts')).isError, true)
  assert.equal((await driver.tool('personal_assistant_send_meeting_minutes')).isError, true)
  await complete(driver); await remote.activation.dispose()
})

test('独立文档讲解只对不限额且具有文档能力的桌面成员开放，换绑和远程来源均不能执行', async t => {
  const h = await fixture(t)
  const limited = h.store.directory.create(draft('有限额讲解成员', { capabilities: ['document'], dailyTokenLimit: 500 }))
  const first = await h.start(limited.assistantId)
  await h.next()
  assert.equal((await first.driver.tool('personal_assistant_document_presentation', { action: 'start', documentName: '方案.md' })).isError, true)
  await complete(first.driver); await first.activation.dispose()
  const unlimited = h.store.directory.create(draft('不限额讲解成员', { capabilities: ['document'], dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const second = await h.start(unlimited.assistantId)
  await h.next()
  assert.equal((await second.driver.tool('personal_assistant_document_presentation', { action: 'start', documentName: '方案.md' })).isError, false)
  assert.deepEqual(h.desktopCalls, [{ command: 'document.presentation.start', payload: { bindingId: '当前桌面绑定', documentName: '方案.md' } }])
  const changed = h.store.directory.update(unlimited.assistantId, unlimited.revision,
    draft('不限额讲解成员', { capabilities: ['document'], dailyTokenLimit: 500, totalTokenLimit: 0 }))
  assert.equal((await second.driver.tool('personal_assistant_document_presentation', { action: 'start', documentName: '方案.md' })).isError, true)
  h.store.directory.update(unlimited.assistantId, changed.revision,
    draft('不限额讲解成员', { capabilities: ['document'], dailyTokenLimit: 0, totalTokenLimit: 0 }))
  assert.equal(h.desktopCalls.length, 1, '成员额度发生变化后不能继续借用共享模型')
  h.setDesktopBinding('换绑后的桌面')
  const stale = await second.driver.tool('personal_assistant_document_presentation', { action: 'start', documentName: '方案.md' })
  assert.match(JSON.stringify(stale), /只接受当前本人桌面会话/)
  assert.equal(h.desktopCalls.length, 1)
  await complete(second.driver); await second.activation.dispose()
  h.allowChannelFollowup()
  const remote = await h.runtime.start(unlimited.assistantId, [{ type: 'text', text: '企微任务' }], new AbortController().signal, '企微讲解任务', 'wecom')
  const driver = await h.next()
  assert.equal((await driver.tool('personal_assistant_document_presentation', { action: 'start', documentName: '方案.md' })).isError, true)
  assert.equal((await driver.tool('personal_assistant_finish_meeting_presentation')).isError, true)
  await complete(driver); await remote.activation.dispose()
})

test('旧组合任务仅向同时具有会议和文档能力的桌面成员提供状态与收尾', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('历史任务成员', { capabilities: ['meeting', 'document'], dailyTokenLimit: 500 }))
  const { driver, activation } = await h.start(member.assistantId)
  assert.equal((await driver.tool('personal_assistant_start_meeting_presentation')).isError, true)
  assert.equal((await driver.tool('personal_assistant_meeting_presentation_status')).isError, false)
  assert.equal((await driver.tool('personal_assistant_finish_meeting_presentation')).isError, false)
  await complete(driver); await activation.dispose()
})

test('有限额成员不能借共享会话生成纪要，其他会议工具仍可用', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('有限额会议成员', { capabilities: ['meeting'], dailyTokenLimit: 500 }))
  const first = await h.start(member.assistantId)
  await h.next()
  assert.equal((await first.driver.tool('companion_meeting_status')).isError, false)
  const minutes = await first.driver.tool('companion_meeting_minutes')
  assert.equal(minutes.isError, true, '纪要走共享会话、不进成员账本，有限额成员不应获得该工具')
  assert.equal(h.desktopCalls.some(call => call.command === 'meeting.minutes'), false)
  await complete(first.driver)
  await first.activation.dispose()
})

test('不限额成员仍可使用纪要工具', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('不限额会议成员',
    { capabilities: ['meeting'], dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const first = await h.start(member.assistantId)
  await h.next()
  const minutes = await first.driver.tool('companion_meeting_minutes')
  assert.equal(minutes.isError, false)
  assert.deepEqual(h.desktopCalls[0], { command: 'meeting.minutes', payload: {} })
  await complete(first.driver)
  await first.activation.dispose()
})

test('文档能力只读取授权文档参数，非桌面来源不注册工具', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('文档成员', { capabilities: ['document'] }))
  const first = await h.start(member.assistantId)
  await h.next()
  const read = await first.driver.tool('companion_document_read', { name: '产品说明', section: 1, maxChars: 2000 })
  assert.equal(read.isError, false)
  assert.deepEqual(h.desktopCalls[0], { command: 'document.read', payload: { name: '产品说明', section: 1, maxChars: 2000 } })
  await complete(first.driver)
  await first.activation.dispose()

  h.allowChannelFollowup()
  const second = await h.runtime.start(member.assistantId, [{ type: 'text', text: '企业微信来源不能读文档' }], new AbortController().signal, '企微任务', 'wecom')
  const driver = await h.next()
  assert.equal((await driver.tool('companion_document_read', { name: '产品说明' })).isError, true)
  await complete(driver)
  await second.activation.dispose()
})

test('真实宿主的会话 assistant/message 用量快照会结算，不把已发生用量记未知', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('会话用量成员'))
  const { driver, activation } = await h.start(member.assistantId)
  await driver.preStep()
  await driver.request()
  driver.startAttempt()
  driver.chunk({ type: 'finish', reason: { kind: 'tool-calls' } })
  driver.endAttempt()
  driver.record('assistant/message', { turn: driver.turn, step: 1, message: { content: [{ type: 'text', text: '调用工具' }] }, usage: usage(30) })
  driver.end('completed', '完成')
  await activation.result
  const quota = h.store.directory.quota(member.assistantId)
  assert.equal(quota.totalUsed, 30)
  assert.equal(quota.unknown, false)
  await activation.dispose()
})

test('邮件能力可只读检查未读；邮件来源和企微来源不能拿这个工具', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('邮件成员', { capabilities: ['mail'] }))
  const first = await h.start(member.assistantId)
  await h.next()
  const result = await first.driver.tool('companion_mail_unread', { limit: 3 })
  assert.equal(result.isError, false)
  assert.match(JSON.stringify(result), /正文/)
  assert.deepEqual(h.mailReads, [3])
  await complete(first.driver)
  await first.activation.dispose()

  const second = await h.runtime.start(member.assistantId, [{ type: 'text', text: '邮件值守不能调工具' }], new AbortController().signal, undefined, 'mail')
  const driver = await h.next()
  assert.equal((await driver.tool('companion_mail_unread', { limit: 3 })).isError, true)
  await complete(driver)
  await second.activation.dispose()
})

test('每请求只覆盖输出上限（模型随会话固定），usage 快照不累加，重复终止与跨代理帧不重复结账', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('计量成员', { dailyTokenLimit: 100, totalTokenLimit: 150 }))
  const { driver, activation } = await h.start(member.assistantId)
  // 模型由会话创建时的 agentOptions 固定；request 阶段不能再改（宿主会拒绝）。
  assert.deepEqual(await driver.request(), { provider: '宿主', model: '宿主模型', maxTokens: 80 })
  driver.startAttempt()
  driver.chunk({ type: 'usage', usage: usage(3) })
  driver.finish({ inputTokens: 5, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 15, reasoningTokens: 7, totalTokens: 50 })
  driver.finish(usage(500))
  assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 50)
  assert.equal((await driver.request()).maxTokens, 50)
  driver.startAttempt(); driver.finish(usage(35))
  assert.equal(h.store.directory.requests()[0]?.state, 'pending')
  assert.ok(h.notifications() > 0)
  assert.equal((await driver.request()).maxTokens, 15)
  driver.startAttempt(); driver.finish(usage(25))
  assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 110, '如实记录首输入导致的超线，不伪装硬上限')
  await assert.rejects(driver.request(), /额度/)
  driver.end(); await activation.dispose()
  await assert.rejects(h.start(member.assistantId), /额度/)
})

for (const mode of ['无流', '缺终止', '缺用量', '失败', '无效用量']) {
  test(`${mode}记未知并跨轮阻断，不假装零用量，不允许请求错误钩子重试`, async t => {
    const h = await fixture(t)
    const member = h.store.directory.create(draft('未知成员', { dailyTokenLimit: 100, totalTokenLimit: 300 }))
    const { driver, activation } = await h.start(member.assistantId)
    await driver.request()
    if (mode !== '无流') {
      driver.startAttempt()
      if (mode === '缺终止') { driver.chunk({ type: 'usage', usage: usage(20) }); driver.endAttempt() }
      else driver.finish(mode === '缺用量' ? undefined : mode === '无效用量' ? usage(-1) : usage(20), mode === '失败')
    }
    await assert.rejects(agentEvents(h.root, driver.agent).waterfall('agent/request-error', {
      ...driver.payload(), provider: '测试', failure: { message: '失败', code: 'UNKNOWN' }, retryPolicy: undefined,
    }, async () => ({ kind: 'retry' })), /未知|停止重试/)
    driver.end('error'); await activation.dispose()
    assert.equal(h.store.directory.quota(member.assistantId).unknown, true)
    await assert.rejects(h.start(member.assistantId), /未知/)
  })
}

test('同成员不无界排队，不同成员可并发；signal 取消只影响目标并结算未完用量', async t => {
  const h = await fixture(t)
  const a = h.store.directory.create(draft('取消甲'))
  const b = h.store.directory.create(draft('继续乙'))
  const controller = new AbortController()
  const first = await h.start(a.assistantId, controller.signal)
  await assert.rejects(h.runtime.chat(a.assistantId, '不能混入'), /正在处理/)
  const second = await h.start(b.assistantId)
  await first.driver.request(); first.driver.startAttempt()
  controller.abort('用户取消')
  assert.equal((await first.activation.result).stopReason, 'aborted')
  await first.activation.dispose()
  assert.equal(first.driver.cancelCalls, 1)
  assert.equal(second.driver.cancelCalls, 0)
  assert.equal(h.store.directory.quota(a.assistantId).unknown, true)
  await complete(second.driver); await second.activation.dispose()
  assert.equal(h.runtime.busy(), false)
  h.setEnabled(false)
  await assert.rejects(h.start(b.assistantId), /关闭/)
})

test('释放失败保留成员锁，可重试释放；权限或记忆失效清 session 后不带旧历史', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('清理成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver)
  first.driver.failDispose = true
  await assert.rejects(first.activation.dispose(), /释放失败/)
  assert.equal(h.runtime.busy(member.assistantId), true)
  first.driver.failDispose = false
  await first.activation.dispose()
  h.store.directory.setSession(member.assistantId, null)
  h.memories.set(member.assistantId, '新确认的记忆')
  const second = await h.start(member.assistantId)
  assert.notEqual(first.child.id, second.child.id)
  assert.equal(second.driver.events.filter(event => event.type === 'assistant/message').length, 0)
  assert.match(await second.driver.prompt(), /新确认的记忆/)
  await complete(second.driver); await second.activation.dispose()
})

test('真实文件 SQLite 保留成员 session 与用量，重开不重置', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-member-runtime-'))
  const file = path.join(dir, 'team.sqlite')
  const h = await fixture(t, file)
  const member = h.store.directory.create(draft('落库成员'))
  const { driver, activation } = await h.start(member.assistantId)
  await complete(driver, 38); await activation.dispose()
  const reopened = new TeamStore(file)
  try {
    assert.equal(reopened.directory.get(member.assistantId)?.sessionId, driver.agent.id)
    assert.equal(reopened.directory.quota(member.assistantId).totalUsed, 38)
  } finally { reopened.close() }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
})

test('团队接线保留任务账本、通用成员和已保存启用状态，非零旧预算不替代成员额度', async t => {
  const h = await fixture(t)
  const approvals = new ApprovalService(h.store, { ttlMs: 60_000, runtimeEpoch: '成员测试' })
  const team = new TeamService(h.root, h.store, { teamId: '测试团队', provider: '未使用的旧提供方', members: h.runtime,
    maxConcurrentInference: 3, maxConcurrentSideEffect: 1, taskTimeoutMs: 10_000, defaultBudgetTokens: 999,
    seats: [], denyExpertTools: [], approvals, logger: quiet })
  team.ensureRoster()
  const old = h.store.getMember('member-wukong')!
  h.store.upsertMember({ ...old, enabled: false })
  team.ensureRoster()
  assert.equal(h.store.getMember(old.assistantId)?.enabled, false)
  const member = h.store.directory.create(draft('新通用成员', { capabilities: ['mail'] }))
  assert.equal(team.resolveByName(member.assistantId)?.displayName, '新通用成员')
  assert.equal(team.resolveByName('新通用成员')?.assistantId, member.assistantId)
  const task = team.submitTask({ goal: '整理报告', ownerId: member.assistantId })
  const running = team.runTask(task.taskId, {} as Agent, new AbortController().signal)
  const driver = await h.next()
  assert.equal(h.runtime.busy(member.assistantId), true)
  assert.equal((await driver.tool('personal_assistant_send_mail')).isError, false, '旧只读门禁不能阻塞能力工具')
  assert.equal((await driver.tool('write')).isError, true)
  await driver.request(); driver.startAttempt(); driver.finish(usage(9))
  await driver.tool('structured_output', { summary: '已整理', artifacts: ['待核验材料'], blockers: [], needsApproval: [] })
  driver.end()
  const outcome = await running
  assert.equal(outcome?.stopReason, 'completed')
  assert.equal(outcome?.report?.summary, '已整理')
  assert.equal(outcome?.task.status, 'done')
  assert.equal(h.store.listRuns(task.taskId)[0]?.childSessionId, driver.agent.id)
  assert.equal(h.store.directory.quota(member.assistantId).totalUsed, 9)
  assert.equal(h.runtime.busy(), false)
  await team.dispose()
})

test('活动成员桌面派单按日报导出回执结单，失败不采信模型自报，企微不能导出', async t => {
  const h = await fixture(t)
  const name = 'personal_assistant_export_daily_report'
  h.root.tools.register(defineTool({ name, description: '测试日报导出回执',
    parameters: { date: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: async ({ date }) => JSON.stringify(date === '2026-11-24'
      ? { exported: true, savedPath: 'D:/reports/drafts/2026-11-24-r1.md' }
      : { exported: false, error: '该日期没有可导出的日报草稿' }),
  }))
  const approvals = new ApprovalService(h.store, { ttlMs: 60_000, runtimeEpoch: '成员测试' })
  const team = new TeamService(h.root, h.store, { teamId: '测试团队', provider: 'spawn', members: h.runtime,
    maxConcurrentInference: 1, maxConcurrentSideEffect: 1, taskTimeoutMs: 2000, defaultBudgetTokens: 0,
    seats: [], denyExpertTools: [], approvals, logger: quiet })
  t.after(() => team.dispose())
  const member = h.store.directory.create(draft('史官', { capabilities: ['activity'] }))
  for (const [date, status] of [['2026-11-24', 'done'], ['2026-11-23', 'blocked']] as const) {
    const task = team.submitTask({ goal: `导出 ${date} 的日报`, ownerId: member.assistantId })
    const running = team.runTask(task.taskId, {} as Agent, new AbortController().signal)
    const driver = await h.next()
    assert.equal((await driver.tool(name, { date })).isError, false)
    await driver.tool('structured_output', { summary: '已经生成文件', artifacts: ['文件'], blockers: [], needsApproval: [] })
    await complete(driver)
    const outcome = await running
    assert.equal(outcome?.task.status, status)
    if (status === 'blocked') {
      assert.match(team.taskDiagnostic(outcome!.task) ?? '', /没有可导出的日报草稿/)
      assert.doesNotMatch(outcome?.report?.summary ?? '', /已经生成文件/)
      assert.deepEqual(outcome?.task.artifacts, [])
    } else {
      assert.match(outcome?.report?.summary ?? '', /2026-11-24-r1\.md/)
      assert.ok(outcome?.task.artifacts.includes('D:/reports/drafts/2026-11-24-r1.md'))
    }
    assert.equal(team.confirmTask(task.taskId).ok, false)
  }
  h.allowChannelFollowup()
  const started = await h.runtime.start(member.assistantId, [{ type: 'text', text: '企微任务' }], new AbortController().signal, '企微任务', 'wecom')
  const driver = await h.next()
  assert.equal((await driver.tool(name, { date: '2026-11-24' })).isError, true)
  await complete(driver)
  await started.activation.dispose()
  await team.dispose()
})

test('宿主在会话自身注册的未授权工具不会进入成员模型列表，也不能执行', async t => {
  const h = await fixture(t)
  let called = false
  h.beforeSetup(driver => {
    driver.scope.ctx.tools.register(defineTool({
      name: 'local_fixture_tool', description: '隔离测试的会话局部工具', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      async execute() { called = true; return '测试工具被执行' },
    }))
    driver.scope.ctx.systemPrompt.section({ name: 'tool:local_fixture_tool', order: 20, text: '不应显示的工具提示' })
  })
  const member = h.store.directory.create(draft('工具投影测试'))
  const { driver, activation } = await h.start(member.assistantId)
  assert.equal(h.root.tools.get('local_fixture_tool', driver.agent), undefined, '0.3 起成员作用域的执行注册表直接不暴露未授权局部工具（声明与执行都不见）')
  const prompt = await h.root.systemPrompt.assemble(assembleContextFor(driver.agent))
  assert.ok(prompt.tools.some(tool => tool.name === 'companion_member_remember'))
  assert.ok(!prompt.tools.some(tool => tool.name === 'local_fixture_tool'))
  assert.doesNotMatch(renderPrompt(prompt), /不应显示的工具提示/)
  assert.equal((await driver.tool('local_fixture_tool')).isError, true)
  assert.equal(called, false)
  await complete(driver)
  await activation.dispose()
})

test('动态团队提示与工具禁止模型设置额度，不固定成员或要求用户选人', async t => {
  const h = await fixture(t)
  const approvals = new ApprovalService(h.store, { ttlMs: 60_000, runtimeEpoch: '工具测试' })
  const team = new TeamService(h.root, h.store, { teamId: '测试', provider: 'spawn', members: h.runtime,
    maxConcurrentInference: 2, maxConcurrentSideEffect: 1, taskTimeoutMs: 1000, defaultBudgetTokens: 0,
    seats: [], denyExpertTools: [], approvals, logger: quiet })
  team.ensureRoster()
  h.store.directory.create(draft('写作成员', { description: '汇总资料', capabilities: ['activity'] }))
  const definitions = new Map<string, any>()
  const variables = new Map<string, () => string | undefined>()
  let prompt = ''
  const release = registerTeamTools({ tools: { register: (definition: any) => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } },
    systemPrompt: { section: section => { prompt = section.text; return () => {} }, variable: (name, value) => { variables.set(name, value); return () => {} } } },
  { team, approvals, bridge: {} as never })
  const assign = definitions.get('desktop_team_assign')
  assert.equal(assign.parameters.properties.budgetTokens, undefined)
  assert.match(prompt, /不要让用户手工挑选/)
  assert.match(variables.get('desktop_team_roster')!()!, /写作成员.*汇总资料.*活动\/日报/)
  const result = await assign.execute({ member: '写作成员', goal: '整理', budgetTokens: 999999 }, { agent: {} })
  assert.match(result, /不能设置或扩大额度/)
  assert.equal(team.listTasks().length, 0)
  release(); await team.dispose()
})

test('增量观察器支持当前输入游标，旧会话文本不重播', async () => {
  const events: Event[] = [{ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '旧' } } }]
  const received = deferred<string>()
  const stop = watchReplyDeltas(() => events, text => received.resolve(text), 1, events.length)
  events.push({ type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: '新' } } })
  const keepAlive = setTimeout(() => received.resolve('超时'), 500)
  try { assert.equal(await received.promise, '新') } finally { clearTimeout(keepAlive); stop() }
})

test('成员会话创建成功后按 cwd 挂入侧栏工作区分组', async t => {
  const h = await fixture(t)
  h.options.cwd = () => 'D:\\work\\dsh-github'
  const resolved: string[] = []
  const attached: string[] = []
  h.options.ctx.provide('workspaceRegistry', {
    resolveByPath: async (p: string) => { resolved.push(p); return { attachSession: async (id: string) => { attached.push(id) } } },
  })
  const member = h.store.directory.create(draft('入组成员'))
  const { driver, activation } = await h.start(member.assistantId)
  assert.deepEqual(resolved, ['D:\\work\\dsh-github'], '按成员 cwd 解析工作区')
  assert.deepEqual(attached, [driver.agent.id], 'create 成功后 attach 该会话')
  await complete(driver)
  assert.equal((await activation.result).stopReason, 'completed')
  await activation.dispose()
})

test('attach 失败只记日志，不阻塞成员派活', async t => {
  const h = await fixture(t)
  const logs: string[] = []
  h.options.log = (message: string) => { logs.push(message) }
  h.options.cwd = () => 'D:\\work\\dsh-github'
  h.options.ctx.provide('workspaceRegistry', {
    resolveByPath: async () => ({ attachSession: async () => { throw new Error('工作区写入失败') } }),
  })
  const member = h.store.directory.create(draft('attach失败成员'))
  const { driver, activation } = await h.start(member.assistantId)
  assert.equal(driver.agent.id, h.store.directory.get(member.assistantId)?.sessionId, 'attach 失败仍持久会话并交付')
  assert.ok(logs.some(message => /挂入工作区失败/u.test(message)), '失败要记日志')
  await complete(driver)
  assert.equal((await activation.result).stopReason, 'completed')
  await activation.dispose()
})

test('找不到 cwd 对应工作区时只记日志，不阻塞派活', async t => {
  const h = await fixture(t)
  const logs: string[] = []
  h.options.log = (message: string) => { logs.push(message) }
  h.options.cwd = () => 'D:\\work\\未注册目录'
  h.options.ctx.provide('workspaceRegistry', { resolveByPath: async () => undefined })
  const member = h.store.directory.create(draft('无工作区成员'))
  const { driver, activation } = await h.start(member.assistantId)
  assert.ok(logs.some(message => /未找到.*工作区/u.test(message)))
  await complete(driver)
  assert.equal((await activation.result).stopReason, 'completed')
  await activation.dispose()
})

test('workspaceRegistry 服务不可用时记日志并照常派活', async t => {
  const h = await fixture(t)
  const logs: string[] = []
  h.options.log = (message: string) => { logs.push(message) }
  h.options.cwd = () => 'D:\\work\\dsh-github'
  // 夹具宿主未挂载 workspaceRegistry：ctx.get 返回 undefined。
  const member = h.store.directory.create(draft('无注册表成员'))
  const { driver, activation } = await h.start(member.assistantId)
  assert.ok(logs.some(message => /workspaceRegistry 服务不可用/u.test(message)))
  await complete(driver)
  assert.equal((await activation.result).stopReason, 'completed')
  await activation.dispose()
})

test('旧成员会话 cwd 与当前目录不一致时，另开并复用工作区会话，不清除主历史', async t => {
  const h = await fixture(t)
  h.options.cwd = () => 'D:\\work\\新目录'
  const member = h.store.directory.create(draft('清理成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver); await first.activation.dispose()
  // 旧会话的不可变 header 仍指向错误的桌面进程目录。
  h.options.ctx.provide('sessions', {
    get: (id: string) => id === first.child.id ? { header: { cwd: 'C:\\Users\\lakala\\.dsh\\profiles\\desktop' } } : undefined,
  })
  h.allowChannelFollowup()
  const second = await h.start(member.assistantId)
  assert.notEqual(second.child.id, first.child.id, 'cwd 不一致必须重建')
  assert.deepEqual(h.calls.map(item => item.kind), ['create', 'create'], '不走 resume')
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, first.child.id)
  await complete(second.driver); await second.activation.dispose()
  const third = await h.start(member.assistantId)
  assert.equal(third.child.id, second.child.id, '同工作区复用独立会话')
  await complete(third.driver); await third.activation.dispose()
})

test('旧成员会话 cwd 一致时保留 resume', async t => {
  const h = await fixture(t)
  h.options.cwd = () => 'D:\\work\\同一目录'
  const member = h.store.directory.create(draft('保留成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver); await first.activation.dispose()
  h.options.ctx.provide('sessions', { get: (id: string) => id === first.child.id ? { header: { cwd: 'D:\\work\\同一目录' } } : undefined })
  const second = await h.start(member.assistantId)
  assert.equal(second.child.id, first.child.id)
  assert.deepEqual(h.calls.map(item => item.kind), ['create', 'resume'])
  await complete(second.driver); await second.activation.dispose()
})

test('读不到旧会话 cwd 时保留原绑定，不误清', async t => {
  const h = await fixture(t)
  h.options.cwd = () => 'D:\\work\\同一目录'
  const member = h.store.directory.create(draft('未知cwd成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver); await first.activation.dispose()
  // 活注册表查不到该会话，宿主也没有持久层：cwd 未知，不能据此清绑定。
  h.options.ctx.provide('sessions', { get: () => undefined })
  const second = await h.start(member.assistantId)
  assert.equal(second.child.id, first.child.id)
  assert.deepEqual(h.calls.map(item => item.kind), ['create', 'resume'])
  await complete(second.driver); await second.activation.dispose()
})

test('定时走成员配置的工作区，派活走真实发起者，普通会话在首轮之前装配宿主预设', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  h.options.cwd = () => 'D:\\错误兜底目录'
  const workspaceId = 'c0d0ab4e-3c88-4ee3-a390-e147a1e91e27'
  const directory = 'D:\\work\\日常运营'
  const attach: string[] = [], mounts: string[] = [], titles: string[] = []
  const workspace = { id: workspaceId, path: directory, title: '日常运营', status: async () => 'ok', attachSession: async (id: string) => { attach.push(id) } }
  let live = true
  h.options.ctx.provide('workspaceRegistry', { get: (id: string) => live && id === workspaceId ? workspace : undefined,
    list: () => live ? [workspace] : [], resolveByPath: async () => undefined })
  h.options.ctx.provide('agentPresets', { defaultId: '测试预设', mount: async (_ctx: Context, id: string) => { mounts.push(id) } })
  h.options.ctx.provide('sessionTitle', { rename: (_session: unknown, title: string) => { titles.push(title) } })
  const member = h.store.directory.create(draft('信使', { scheduleWorkspaceId: workspaceId }))

  const run = h.runtime.chatRun(member.assistantId, '定时任务输入', undefined, undefined, 'schedule')
  const driver = await h.next()
  assert.equal(driver.agent.session.header.cwd, directory)
  assert.deepEqual(mounts, ['测试预设'])
  await complete(driver)
  const done = await run
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, done.sessionId)
  assert.deepEqual(attach, [done.sessionId])
  assert.match(titles[0]!, /信使.*工作会话/u)

  h.options.ctx.provide('sessions', { get: (id: string) => id === done.sessionId ? { header: { cwd: directory } } : undefined })
  const parent = { session: { header: { cwd: 'D:\\work\\大赛演示' } } } as Agent
  const delegated = await h.runtime.start(member.assistantId, [{ type: 'text', text: '办一件事' }], new AbortController().signal,
    undefined, 'desktop', undefined, parent)
  const delegatedDriver = h.drivers.at(-1)!
  assert.equal(delegated.child.session.header.cwd, 'D:\\work\\大赛演示')
  assert.notEqual(delegated.child.id, done.sessionId)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, done.sessionId)
  await complete(delegatedDriver); await delegated.activation.dispose()

  const alternative = await h.runtime.newSession(member.assistantId, '复盘')
  assert.equal(h.store.directory.ownsSession(member.assistantId, alternative.sessionId), true)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, done.sessionId)
  live = false
  await assert.rejects(h.runtime.chatRun(member.assistantId, '不要跑到其他目录', undefined, undefined, 'schedule'), /工作区已不可用/u)
  assert.equal(h.runtime.busy(member.assistantId), false)
})

test('操作电脑免审批时提示一步执行与截图看验证码；成员能把办成的做法沉淀成自己的技能，密码不进技能', async t => {
  const h = await fixture(t)
  const saved: Array<{ id: string; plan: { name: string; body: string } }> = []
  Object.assign(h.options, {
    computer: () => () => {},
    computerFullControl: () => true,
    skills: { renderFor: () => '', save: (id: string, plan: { name: string; body: string }) => {
      saved.push({ id, plan }); return { name: plan.name, version: saved.length, status: 'active' }
    } },
  })
  const member = h.store.directory.create(draft('会议室预订员', { capabilities: ['computer'] }))
  const { driver, activation } = await h.start(member.assistantId)
  const prompt = await driver.prompt()
  assert.match(prompt, /电脑操作与截图」免审批/)
  assert.match(prompt, /personal_assistant_computer_screenshot/)
  assert.match(prompt, /personal_assistant_computer_act/)
  assert.match(prompt, /companion_member_save_skill/)
  const text = (result: { content: Array<{ type: string; text?: string }> }) => JSON.parse(result.content.find(block => block.type === 'text')?.text ?? 'null')
  const leaked = await driver.tool('companion_member_save_skill', { name: 'OA会议室预订', body: '登录页账号已自动填好，密码：abc12345，验证码截图后输入' })
  assert.equal(text(leaked).ok, false)
  assert.equal(saved.length, 0, '含密码的技能不保存')
  const kept = await driver.tool('companion_member_save_skill', { name: 'OA会议室预订',
    body: '入口 http://10.75.24.8/login/Login.jsp；账号密码由 Firefox 已保存凭据自动填充；截图验证码后输入并点登录；会议 → 会议室使用情况里选空闲会议室。' })
  assert.equal(kept.isError, false)
  assert.equal(text(kept).ok, true)
  assert.deepEqual(saved.map(item => item.id), [member.assistantId])
  await complete(driver); await activation.dispose()
})

test('未打开操作电脑免审批时，成员提示词说明逐次审批流程', async t => {
  const h = await fixture(t)
  Object.assign(h.options, {
    computer: () => () => {},
    computerFullControl: () => false,
    skills: { renderFor: () => '', save: () => { throw new Error('不应保存') } },
  })
  const member = h.store.directory.create(draft('电脑成员', { capabilities: ['computer'] }))
  const { driver, activation } = await h.start(member.assistantId)
  const prompt = await driver.prompt()
  assert.match(prompt, /操作电脑（逐次审批）/)
  await complete(driver); await activation.dispose()
})

test('图片预算超限的失败不记未知用量，账本保持干净', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('图片预算成员'))
  const { driver, activation } = await h.start(member.assistantId)
  await driver.preStep()
  await driver.request()
  driver.startAttempt()
  driver.finish(undefined, true, 'IMAGE_OFFLOAD_REQUIRED')
  driver.end('error')
  const result = await activation.result
  assert.equal(result.stopReason, 'error')
  const quota = h.store.directory.quota(member.assistantId)
  assert.equal(quota.unknown, false, '请求没发出去，不能记成未知用量')
  assert.equal(h.store.directory.hasInFlight(member.assistantId), false, '预留已经删除')
  assert.equal(quota.dailyUsed, 0)
  await activation.dispose()
})

test('真实请求失败仍记未知用量，避免把可能计费的请求当成零消耗', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('真实失败成员'))
  const { driver, activation } = await h.start(member.assistantId)
  await driver.preStep()
  await driver.request()
  driver.startAttempt()
  driver.finish(undefined, true, 'UNKNOWN')
  driver.end('error')
  await activation.result
  assert.equal(h.store.directory.quota(member.assistantId).unknown, true)
  await activation.dispose()
})

test('不限量成员即使存在未知用量也不阻断继续请求', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('不限量成员', { dailyTokenLimit: 0, totalTokenLimit: 0 }))
  h.store.directory.beginUsage(member.assistantId, 'req-unknown')
  h.store.directory.finishUsage('req-unknown', null)
  const quota = h.store.directory.quota(member.assistantId)
  assert.equal(quota.unknown, false, '不限量历史未知不显示脏标记')
  assert.equal(quota.blocked, false, '日/总都是 0（不限量）时未知用量不影响准入')
  h.store.directory.checkAvailable(member.assistantId)
})

test('成员可以单独配置任务超时（分钟），越界拒绝', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('超时成员', { taskTimeoutMinutes: 45 }))
  assert.equal(h.store.directory.get(member.assistantId)?.taskTimeoutMinutes, 45, '保存后读回')
  const updated = h.store.directory.update(member.assistantId, member.revision, draft('超时成员', { taskTimeoutMinutes: 30 }))
  assert.equal(updated.taskTimeoutMinutes, 30, '修改后生效')
  assert.throws(() => h.store.directory.create(draft('越界成员', { taskTimeoutMinutes: 121 })), /任务超时/)
  assert.throws(() => h.store.directory.create(draft('负数成员', { taskTimeoutMinutes: -1 })), /任务超时/)
})

/** 模拟宿主侧栏 resume 出来的活会话：不经成员运行时工厂，setup 由接管现场安装。 */
async function liveDriver(h: Awaited<ReturnType<typeof fixture>>, id: string): Promise<Driver> {
  const driver = new Driver(h.root, id, [], () => {})
  driver.scope = createScope(h.options.ctx, driver.agent)
  Object.assign(driver.agent, { ctx: driver.scope.ctx })
  return driver
}

test('侧栏直接回复：恢复时接管装好人设门禁，连续两轮不串账，会话卸载才释放', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('接管成员', { provider: '', model: '' }))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  const prompt = await driver.prompt()
  assert.match(prompt, /你是独立成员「接管成员」/, '人设从会话恢复时就生效，不等第一轮 pre-step')
  assert.ok(prompt.indexOf('你是独立成员「接管成员」') < prompt.indexOf('【本成员记忆材料开始'), '成员身份占据部署人设槽，排在成员上下文段之前')
  assert.equal((await driver.tool('bash')).isError, true, '接管期间副作用工具仍被成员门禁拦住')
  const message = createUserMessage({ content: [{ type: 'text', text: '直接回复的问题' }], source: { kind: 'user' } })
  driver.input = message
  agentEvents(h.root, driver.agent).emit('agent/inbox/claimed', { message, turn: driver.turn })
  await driver.preStep(); await driver.request(); driver.startAttempt(); driver.finish(usage(10)); driver.end('completed', '接管回复')
  // 第二轮：常驻接管靠每轮认领重置状态，不串账、不误停线。
  driver.closed = false
  driver.turn++
  const second = createUserMessage({ content: [{ type: 'text', text: '再问一句' }], source: { kind: 'user' } })
  driver.input = second
  agentEvents(h.root, driver.agent).emit('agent/inbox/claimed', { message: second, turn: driver.turn })
  await driver.preStep()
  assert.equal((await driver.request()).maxTokens, 80, '第二轮仍按成员额度改写 maxTokens')
  driver.startAttempt(); driver.finish(usage(5)); driver.end('completed', '第二轮回复')
  await h.runtime.releaseAdopted(driver.agent)
  assert.equal(driver.disposeCalls, 0, '宿主活会话不被 dispose')
  assert.equal((await driver.request()).maxTokens, 999, '卸载后不再改写成员 maxTokens')
  assert.equal((await driver.tool('bash')).isError, false, '卸载后工具限制解除')
  await driver.scope.dispose()
})

test('指定模型的成员直接回复：会话模型不一致就报错不跑，不 dispose 宿主会话', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('指定模型成员'))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  const message = createUserMessage({ content: [{ type: 'text', text: '问' }], source: { kind: 'user' } })
  driver.input = message
  agentEvents(h.root, driver.agent).emit('agent/inbox/claimed', { message, turn: driver.turn })
  await driver.preStep()
  await assert.rejects(() => driver.request(), /不一致/)
  await h.runtime.releaseAdopted(driver.agent)
  assert.equal(driver.disposeCalls, 0)
  await driver.scope.dispose()
})

test('成员正忙时会话接管立即拒绝，不排队不打断', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('忙碌成员', { provider: '', model: '' }))
  const first = await h.start(member.assistantId)
  const driver = await liveDriver(h, `member-${randomUUID()}`)
  await assert.rejects(() => h.runtime.adoptSession(member.assistantId, driver.agent), /正在处理其他请求/)
  await complete(first.driver)
  await first.activation.dispose()
  await driver.scope.dispose()
})

const requestError = (h: Awaited<ReturnType<typeof fixture>>, d: Driver, code: string, message: string) =>
  agentEvents(h.root, d.agent).waterfall('agent/request-error',
    { ...d.payload(), provider: 'lakala-pri', failure: { code, message }, retryPolicy: undefined },
    async () => ({ kind: 'retry' }))

test('不限量成员连接失败：删预留交宿主重试，不写未知脏标记', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('不限量成员', { provider: '', model: '', dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const first = await h.start(member.assistantId)
  const d = first.driver
  await d.preStep(); await d.request()
  const action = await requestError(h, d, 'TRANSPORT', 'Connection error.')
  assert.equal(action.kind, 'retry', '无额度可保护，交宿主重试')
  const q = h.store.directory.quota(member.assistantId)
  assert.equal(q.unknown, false, '不写未知脏标记')
  assert.equal(q.dailyReserved, 0, '预留已删')
  assert.equal((await d.request()).maxTokens, 80, '重试不被未结算阻挡')
  d.startAttempt(); d.finish(usage(10)); d.end('completed', '重试后回复')
  await first.activation.dispose()
})

test('有限额成员零用量连接失败/超时：删预留允许重试，不记未知', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('限额成员', { provider: '', model: '' }))
  const first = await h.start(member.assistantId)
  const d = first.driver
  await d.preStep(); await d.request()
  const action = await requestError(h, d, 'TIMEOUT', 'Request timed out.')
  assert.equal(action.kind, 'retry')
  const q = h.store.directory.quota(member.assistantId)
  assert.equal(q.unknown, false)
  assert.equal(q.dailyReserved, 0)
  d.startAttempt(); d.finish(usage(10)); d.end('completed', '重试后回复')
  await first.activation.dispose()
})

test('有限额成员可能已计费的失败：记未知停重试，文案带真实失败码', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('限额成员乙', { provider: '', model: '' }))
  const first = await h.start(member.assistantId)
  const d = first.driver
  await d.preStep(); await d.request()
  await assert.rejects(() => requestError(h, d, 'PROVIDER', 'upstream 500'), /PROVIDER：upstream 500/)
  assert.equal(h.store.directory.quota(member.assistantId).unknown, true)
  await first.activation.dispose()
})

test('流内零用量连接错误：删预留不记未知，下一请求不被阻挡', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('流内失败成员', { provider: '', model: '' }))
  const first = await h.start(member.assistantId)
  const d = first.driver
  await d.preStep(); await d.request(); d.startAttempt()
  d.finish(undefined, true, 'TRANSPORT')
  const q = h.store.directory.quota(member.assistantId)
  assert.equal(q.unknown, false)
  assert.equal(q.dailyReserved, 0)
  assert.equal((await d.request()).maxTokens, 80)
  d.startAttempt(); d.finish(usage(10)); d.end('completed', '重试后回复')
  await first.activation.dispose()
})

test('不限量成员的历史未知记录不再显示脏标记，有限额成员仍显示', async t => {
  const h = await fixture(t)
  const free = h.store.directory.create(draft('历史未知不限量', { dailyTokenLimit: 0, totalTokenLimit: 0 }))
  const limited = h.store.directory.create(draft('历史未知有限额'))
  for (const m of [free, limited]) {
    const req = `req-${m.assistantId}`
    h.store.directory.beginUsage(m.assistantId, req)
    h.store.directory.finishUsage(req, null)
  }
  assert.equal(h.store.directory.quota(free.assistantId).unknown, false, '不限量无上限可突破，不显示脏标记')
  assert.equal(h.store.directory.quota(free.assistantId).blocked, false)
  assert.equal(h.store.directory.quota(limited.assistantId).unknown, true, '有限额仍需核查')
})

test('0.3 持久会话 cwd 走 sessionPersistence.stat：换目录派活另开工作区会话而不是被门禁拒绝', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('冷会话成员'))
  const oldParent = { session: { header: { cwd: 'D:\\work\\旧目录' } } } as Agent
  const first = await h.runtime.start(member.assistantId, [{ type: 'text', text: '旧目录任务' }], new AbortController().signal, undefined, 'desktop', undefined, oldParent)
  await complete(h.drivers.find(driver => driver.agent === first.child)!)
  await first.activation.dispose()
  h.options.ctx.provide('sessionPersistence', {
    stat: async (id: string) => id === String(first.child.id) ? { header: { cwd: 'D:\\work\\旧目录' } } : undefined,
  })
  const newParent = { session: { header: { cwd: 'D:\\work\\新目录' } } } as Agent
  const second = await h.runtime.start(member.assistantId, [{ type: 'text', text: '新目录任务' }], new AbortController().signal, undefined, 'desktop', undefined, newParent)
  assert.notEqual(second.child.id, first.child.id, 'cwd 不一致时另开工作区会话，而不是拿旧会话触发目录门禁')
  await complete(h.drivers.find(driver => driver.agent === second.child)!)
  await second.activation.dispose()
})

test('同一工作区的会话被写句柄占用：不清绑定、不顶替，释放后继续原会话', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('工作区占用成员'))
  const oldParent = { session: { header: { cwd: 'D:\\work\\旧目录' } } } as Agent
  const first = await h.runtime.start(member.assistantId, [{ type: 'text', text: '第一次' }], new AbortController().signal, undefined, 'desktop', undefined, oldParent)
  await complete(h.drivers.find(driver => driver.agent === first.child)!)
  await first.activation.dispose()
  h.options.ctx.provide('sessionPersistence', {
    stat: async (id: string) => id === String(first.child.id) ? { header: { cwd: 'D:\\work\\旧目录' } } : undefined,
  })
  const newParent = { session: { header: { cwd: 'D:\\work\\新目录' } } } as Agent
  const run = (text: string) => h.runtime.start(member.assistantId, [{ type: 'text', text }], new AbortController().signal, undefined, 'desktop', undefined, newParent)
  const second = await run('第二次')
  assert.notEqual(second.child.id, first.child.id, '不同工作区各有一条会话')
  await complete(h.drivers.find(driver => driver.agent === second.child)!)
  await second.activation.dispose()
  h.resumeBusy(4)
  await assert.rejects(run('第三次'), /未创建替代会话/u)
  const fourth = await run('第四次')
  assert.equal(fourth.child.id, second.child.id)
  await complete(h.drivers.findLast(driver => driver.agent === fourth.child)!)
  await fourth.activation.dispose()
  assert.equal(h.calls.filter(item => item.kind === 'create').length, 2)
})

test('用户开着成员会话（已接管）时总助理派活复用活会话：不 resume 不新开，任务回合完整结算', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('开着会话成员', { provider: '', model: '' }))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  driver.agent.model.select({ provider: 'lakala-pri', model: 'deepseek-flash' })
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  const current = { provider: 'mimo', model: 'mimo-v2-pro' }
  const parent = new Driver(h.root, '桌面绑定会话', [], () => {}, current).agent
  const started = await h.runtime.start(member.assistantId, [{ type: 'text', text: '总助理派的任务' }], new AbortController().signal, 'task-1', 'desktop', undefined, parent)
  assert.equal(started.child, driver.agent, '复用已接管的活会话，不另开新会话')
  assert.deepEqual(driver.agent.model.current(), current, '继承当前发起模型，不选旧路由或全局默认')
  await driver.preStep()
  const report = await driver.tool('structured_output', { summary: '完成', artifacts: ['a'], blockers: [], needsApproval: [] })
  assert.equal(report.isError, false, '任务回合里 structured_output 可见可用')
  await driver.request(); driver.startAttempt(); driver.finish(usage(10)); driver.end('completed', '任务回复')
  const result = await started.activation.result
  assert.equal(result.stopReason, 'completed')
  assert.equal((result.structured as { summary?: string } | undefined)?.summary, '完成', '结构化报告被收割')
  assert.match(JSON.stringify(result.output), /任务回复/)
  await started.activation.dispose()
  assert.equal(driver.disposeCalls, 0, '不释放用户开着的宿主活会话')
  await driver.scope.dispose()
})

test('会话在 DSH 里开着：定时、企微、任务都跑在原会话，各用各的权限，跑完还给桌面', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  let computerTools = 0
  Object.assign(h.options, { computer: (ctx: Context) => {
    const off = ctx.tools.register(defineTool({ name: 'personal_assistant_computer_look', description: '测试看屏幕', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] }, execute: async () => '看到了' }))
    computerTools++
    return () => { computerTools--; off() }
  } })
  const member = h.store.directory.create(draft('常驻成员', { provider: '', model: '', permissionMode: 'full', capabilities: ['computer', 'activity', 'wecom'] }))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  assert.equal(computerTools, 1)
  const settle = async (text: string) => { await driver.preStep(); await driver.request(); driver.startAttempt(); driver.finish(usage(5)); driver.end('completed', text) }

  for (const day of ['第一天', '第二天']) {
    const reply = h.runtime.chatRun(member.assistantId, `${day}日报`, undefined, undefined, 'schedule')
    while (!JSON.stringify(driver.input ?? null).includes(day)) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(h.runtime.busy(member.assistantId), true)
    assert.equal(computerTools, 0, '定时任务不沿用桌面标签页的电脑权限')
    assert.match(await driver.prompt(), /无人值守的定时任务/u)
    assert.equal((await driver.tool('bash')).isError, true, '定时任务不能执行命令')
    await settle(`${day}完成`)
    assert.deepEqual(await reply, { text: `${day}完成`, sessionId: id })
    assert.equal(h.runtime.busy(member.assistantId), false)
    assert.equal(computerTools, 1, '跑完恢复桌面接管，且不重复注册')
    assert.ok(h.runtime.ownsAgent(driver.agent))
    assert.doesNotMatch(await driver.prompt(), /无人值守的定时任务/u)
  }

  const wecom = h.runtime.chatRun(member.assistantId, '企微继续', undefined, 'wecom:single:主人', 'wecom', 'c'.repeat(64), undefined, undefined, id)
  while (!JSON.stringify(driver.input ?? null).includes('企微继续')) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal((await driver.tool('bash')).isError, true)
  assert.equal(computerTools, 0)
  await settle('企微回复')
  assert.equal((await wecom).sessionId, id)

  const task = await h.runtime.start(member.assistantId, [{ type: 'text', text: '导出日报' }], new AbortController().signal, '任务')
  assert.equal(task.child, driver.agent)
  await settle('任务完成')
  assert.equal((await task.activation.result).stopReason, 'completed')
  await task.activation.dispose()

  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, id)
  assert.equal(h.calls.length, 0, '全程不 resume、不新建')
  assert.equal(driver.cancelCalls, 0, '交接时不取消宿主会话')
  assert.equal(driver.disposeCalls, 0)
  await h.runtime.releaseAdopted(driver.agent)
  assert.equal(computerTools, 0)
  await driver.scope.dispose()
})

test('本人正在会话里聊天：派活不打断；定时任务等聊完再跑，仍用原会话', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('聊天中的成员', { provider: '', model: '' }))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  Object.assign(driver.agent, { status: 'running' })
  await assert.rejects(h.runtime.chatRun(member.assistantId, '插队'), /正在处理其他请求/u)
  const waiting = h.runtime.chatRun(member.assistantId, '到点日报', undefined, undefined, 'schedule')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(driver.input, undefined, '聊天没结束前不投递')
  Object.assign(driver.agent, { status: 'idle' })
  while (driver.input === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  await complete(driver, 5, '日报好了')
  assert.deepEqual(await waiting, { text: '日报好了', sessionId: id })
  assert.equal(driver.cancelCalls, 0)
  assert.equal(h.calls.length, 0)
  await h.runtime.releaseAdopted(driver.agent)
  await driver.scope.dispose()
})

test('会话开着时改了成员模型：沿用原会话，按新设置重装后切到新模型', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('换模型成员'))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  assert.equal(driver.agent.model.current()?.model, '成员模型', '打开标签页时按成员设置选好模型，直接打字也能用')
  h.store.directory.update(member.assistantId, member.revision, draft('换模型成员', { provider: '新提供方', model: '新模型' }))
  const reply = h.runtime.chatRun(member.assistantId, '继续')
  while (driver.input === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  assert.deepEqual(driver.agent.model.current(), { provider: '新提供方', model: '新模型' })
  await driver.preStep()
  await driver.request(async () => ({ provider: '新提供方', model: '新模型', maxTokens: 999 }))
  driver.startAttempt(); driver.finish(usage(5)); driver.end('completed', '接着聊')
  assert.deepEqual(await reply, { text: '接着聊', sessionId: id })
  assert.equal(h.calls.length, 0)
  await h.runtime.releaseAdopted(driver.agent)
  await driver.scope.dispose()
})
