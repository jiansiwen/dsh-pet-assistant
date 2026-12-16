import { execTestTool } from './support/tool-root.ts'
import { installTestToolRoot } from './support/tool-root.ts'
import { installPromptProjectionStub } from './support/prompt-host.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents, assembleContextFor, type Agent, type AgentFactory, type AssistantStreamFrame, type CreateAgentOptions, type ResumeAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type LlmCallConfig, type StreamChunk, type TokenUsage, type UserMessage } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '../src/approval.ts'
import type { MemberDraft } from '../src/member-contract.ts'
import { MemberRuntime, documentSessionScope, type MemberDirectory } from '../src/member-runtime.ts'
import { registerMeetingPresentationTools } from '../src/meeting-presentation-tools.ts'
import { TeamStore } from '../src/team-domain.ts'
import { TeamService, watchReplyDeltas } from '../src/team.ts'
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
type Event = { type: string; data: Record<string, any> }

/** 只替换代理驱动与日志介质；请求 waterfall、作用域、工具 schema/restrict/guard 均使用真实 SDK。 */
class Driver {
  agent: Agent
  scope!: { ctx: Context; dispose(): Promise<void> }
  readonly done = deferred<void>()
  readonly controller = new AbortController()
  events: Event[]
  turn: number
  input?: UserMessage
  cancelCalls = 0
  disposeCalls = 0
  failDispose = false
  currentAttempt = ''
  revision = 0
  index = 0
  closed = false
  readonly root: Context
  readonly accepted: (driver: Driver) => void
  constructor(root: Context, id: string, history: Event[], accepted: (driver: Driver) => void) {
    this.root = root
    this.accepted = accepted
    this.events = [...history]
    this.turn = history.filter(event => event.type === 'turn/start').length + 1
    this.agent = {
      id, options: {}, session: { header: { id }, snapshotEvents: () => this.events }, inbox: { nextTurn: [], nextStep: [] },
      status: 'idle', followup: (message: UserMessage) => {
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
  }
  record(type: string, data: Record<string, any>): void {
    const event = { type, data }
    this.events.push(event)
    this.root.emit(scopeTarget(this.agent.session, this.agent), 'session/event', this.agent.session, event as never)
  }
  payload(agent = this.agent) { return { agent, turn: this.turn, step: this.revision + 1, signal: this.controller.signal } }
  async request(next = async (): Promise<LlmCallConfig> => ({ provider: '宿主', model: '宿主模型', maxTokens: 999 })): Promise<LlmCallConfig> {
    return agentEvents(this.root, this.agent).waterfall('agent/request', this.payload(), next)
  }
  async preStep(): Promise<unknown> {
    return agentEvents(this.root, this.agent).waterfall('agent/pre-step', { ...this.payload(), messages: this.input ? [this.input] : [] }, async () => ({ kind: 'enter', messages: [] }))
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
  const store = new TeamStore(file ?? ':memory:')
  let enabled = true
  let desktopBinding: string | null = '当前桌面绑定'
  let notifications = 0
  const memories = new Map<string, string>()
  /** 总助理共享给子助理的投影；由各用例自己改，验证"来源分成两段"。 */
  let sharedMemory = '总助理这次没有共享给你的记忆。'
  const proposals: Array<{ id: string; input: unknown }> = []
  const desktopCalls: Array<{ command: string; payload: Record<string, unknown> }> = []
  const mailReads: number[] = []
  const logs = new Map<string, Event[]>()
  const drivers: Driver[] = []
  const bodies: string[] = []
  const calls: Array<{ kind: string; id: string }> = []
  const arrivals: Driver[] = []
  const waiters: Array<(driver: Driver) => void> = []
  let failResume = false
  let resumeBusyTimes = 0
  let channelFollowup = false
  let beforeSetup: ((driver: Driver) => void) | undefined
  let runtime!: MemberRuntime
  const globalNames = ['read', 'glob', 'grep', 'web_search', 'bash', 'write', 'subagent', 'desktop_team_assign', 'personal_assistant_remember_preference',
    'personal_assistant_list_preferences', 'personal_assistant_start', 'personal_assistant_delete_activity', 'companion_set_owner',
    'personal_assistant_send_mail', 'personal_assistant_meeting_artifacts', 'personal_assistant_send_meeting_minutes',
    'personal_assistant_start_meeting_presentation', 'personal_assistant_meeting_presentation_status', 'personal_assistant_finish_meeting_presentation',
    'personal_assistant_today', 'personal_assistant_get_draft', 'personal_assistant_save_draft',
    'companion_create_reminder', 'companion_create_task', 'companion_task_status']
  for (const name of globalNames) root.tools.register(defineTool({ name, description: '无副作用测试工具', parameters: {},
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
    })
    // 实际工厂的 agent scope 继承驱动插件已声明的服务依赖，不从 registry 的代理调用上下文猜依赖。
    driver.scope = createScope(ctx, driver.agent)
    Object.assign(driver.agent, { ctx: driver.scope.ctx })
    if ('meta' in options && options.meta) Object.assign(driver.agent.session.header, options.meta)
    beforeSetup?.(driver)
    try { await options.setup?.(driver.scope.ctx, driver.agent) }
    catch (error) { await driver.scope.dispose(); throw error }
    drivers.push(driver)
    await agentEvents(root, driver.agent).serial('agent/created', { source: resume ? 'resume' : 'startup' })
    return { agent: driver.agent, dispose: async () => {
      driver.disposeCalls++
      if (driver.failDispose) throw new Error('测试释放失败')
      if (!driver.closed) driver.agent.cancel({ kind: 'disposed' })
      logs.set(id, [...driver.events])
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
      request: async (command: string, payload: Record<string, unknown>) => { desktopCalls.push({ command, payload }); return { ok: true, command } } },
    mailUnread: async (limit?: number) => { mailReads.push(limit ?? 5); return { uidValidity: '1', messages: [{ uid: 1, subject: '主题', from: 'a@example.com', date: '', text: '正文' }] } },
    onChange: () => { notifications++ },
  }
  runtime = new MemberRuntime(options)
  t.after(async () => {
    for (const driver of drivers) driver.failDispose = false
    await runtime.dispose()
    for (const driver of drivers) await driver.scope.dispose()
    await owner.dispose()
    for (const plugin of plugins.reverse()) await plugin.dispose()
    store.close()
  })
  return { root, store, calls, drivers, logs, memories, proposals, desktopCalls, mailReads, bodies, options,
    get runtime() { return runtime }, restart() { runtime = new MemberRuntime(options); return runtime },
    notifications: () => notifications, setEnabled: (value: boolean) => { enabled = value }, setDesktopBinding: (value: string | null) => { desktopBinding = value },
    failResume: () => { failResume = true }, resumeBusy: (times: number) => { resumeBusyTimes = times },
    beforeSetup: (callback: (driver: Driver) => void) => { beforeSetup = callback },
    allowChannelFollowup: () => { channelFollowup = true },
    next: () => arrivals.length ? Promise.resolve(arrivals.shift()!) : new Promise<Driver>(resolve => waiters.push(resolve)),
    async start(id: string, signal = new AbortController().signal, taskId?: string) {
      const started = await runtime.start(id, [{ type: 'text', text: '只处理本次任务' }], signal, taskId)
      return { ...started, driver: drivers.find(driver => driver.agent === started.child)! }
    },
  }
}

async function complete(driver: Driver, value = 10, text = '本次成员回复') {
  await driver.preStep(); await driver.request(); driver.startAttempt(); driver.finish(usage(value)); driver.end('completed', text)
}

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

test('文档 scoped 会话写句柄持续被占：丢弃旧绑定并新建，不判任务失败', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('文档成员', { capabilities: ['document'] }))
  const scope = documentSessionScope('D:/docs/甲.md', 'D:/ws/alpha')
  const preload = h.runtime.chat(member.assistantId, '全文', undefined, undefined, 'desktop', undefined, scope)
  void preload.catch(() => undefined)
  const first = await h.next()
  await complete(first)
  assert.equal(await preload, '本次成员回复')
  const oldId = h.store.directory.getChannelSession(member.assistantId, scope)
  assert.equal(oldId, first.agent.id)

  // 写句柄一直不放（6 次重试全部被占）：scoped 会话可重建，应换新而不是把提问判失败。
  h.resumeBusy(6)
  const question = h.runtime.chat(member.assistantId, '培训过的名词是什么意思？', undefined, undefined, 'desktop', undefined, scope)
  void question.catch(() => undefined)
  const second = await h.next()
  assert.notEqual(second.agent.id, oldId, '旧绑定被丢弃，换新会话')
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scope), second.agent.id, '新绑定立刻写回')
  await complete(second)
  assert.equal(await question, '本次成员回复')
})

test('桌面持久成员会话写句柄持续被占：新建替代会话继续，旧会话不删', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('持久成员'))
  const first = await h.start(member.assistantId)
  await complete(first.driver)
  await first.activation.dispose()
  h.resumeBusy(6)
  const next = await h.start(member.assistantId)
  assert.notEqual(next.child.id, first.child.id)
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, next.child.id)
  assert.equal(h.calls.filter(item => item.kind === 'create').length, 2)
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

test('文档讲解按文档建独立临时会话，与桌面会话隔离、记忆照常注入、关闭扔绑定', async t => {
  const h = await fixture(t)
  const member = h.store.directory.create(draft('讲解成员', { capabilities: ['document'] }))
  h.memories.set(member.assistantId, '本人确认过的成员记忆')
  const desktop = await h.start(member.assistantId)
  await complete(desktop.driver, 10, '桌面私有历史')
  await desktop.activation.dispose()
  await h.next()
  h.allowChannelFollowup()
  const scopeA = documentSessionScope('D:/docs/甲.md', 'D:/ws/alpha')
  const scopeB = documentSessionScope('D:/docs/乙.md', 'D:/ws/alpha')
  assert.match(scopeA, /^[a-f0-9]{64}$/u, '文档范围是 64 位十六进制摘要')
  assert.notEqual(scopeA, scopeB)
  // 工作区进键：同文档换工作区 → 新 scope → 新会话；同三元组 → 同 scope → 复用。
  assert.notEqual(scopeA, documentSessionScope('D:/docs/甲.md', 'D:/ws/beta'), '换工作区必须新开')
  assert.equal(scopeA, documentSessionScope('D:/docs/甲.md', 'D:/ws/alpha'), '同工作区同文档复用')
  // 预读：独立文档会话，不沾桌面历史，记忆仍注入。
  const preload = h.runtime.chat(member.assistantId, '这是全文，读完回收到', undefined, undefined, 'desktop', undefined, scopeA)
  void preload.catch(() => undefined)
  const first = await h.next()
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), first.agent.id, '文档会话先登记再交付')
  assert.notEqual(first.agent.id, desktop.child.id, '文档会话独立于桌面持久会话')
  assert.doesNotMatch(JSON.stringify(first.events), /桌面私有历史/u)
  assert.match(await first.prompt(), /本人确认过的成员记忆/u, '记忆照常注入文档会话')
  await complete(first, 10, '收到')
  assert.equal(await preload, '收到')
  // 提问：复用同一条文档会话，预读历史还在。
  const question = h.runtime.chat(member.assistantId, '为什么限制目录？', undefined, undefined, 'desktop', undefined, scopeA)
  const resumed = await h.next()
  assert.equal(resumed.agent.id, first.agent.id, '提问复用预读那条文档会话')
  assert.match(JSON.stringify(resumed.events), /收到/u, '预读历史还在')
  await complete(resumed, 10, '避免误读')
  assert.equal(await question, '避免误读')
  // 另一份文档：另一条会话，不沾甲文档历史。
  const other = h.runtime.chat(member.assistantId, '乙文档全文', undefined, undefined, 'desktop', undefined, scopeB)
  const second = await h.next()
  assert.notEqual(second.agent.id, first.agent.id)
  assert.doesNotMatch(JSON.stringify(second.events), /收到|桌面私有历史/u)
  await complete(second, 10, '收到')
  assert.equal(await other, '收到')
  // 桌面持久会话绑定不变；关闭扔绑定后查不到。
  assert.equal(h.store.directory.get(member.assistantId)?.sessionId, desktop.child.id)
  h.store.directory.clearChannelSession(member.assistantId, scopeA)
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeA), null, '关闭扔临时会话绑定')
  assert.equal(h.store.directory.getChannelSession(member.assistantId, scopeB), second.agent.id, '只扔甲文档，乙文档不动')
  assert.equal(h.runtime.busy(), false)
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

test('工作区作用域会话被写句柄占用：清旧绑定并新建会话，第二次派单不被「渠道会话已变化」拒绝', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('工作区占用成员'))
  const oldParent = { session: { header: { cwd: 'D:\work\旧目录' } } } as Agent
  const first = await h.runtime.start(member.assistantId, [{ type: 'text', text: '第一次' }], new AbortController().signal, undefined, 'desktop', undefined, oldParent)
  await complete(h.drivers.find(driver => driver.agent === first.child)!)
  await first.activation.dispose()
  h.options.ctx.provide('sessionPersistence', {
    stat: async (id: string) => id === String(first.child.id) ? { header: { cwd: 'D:\work\旧目录' } } : undefined,
  })
  h.resumeBusy(10)
  const newParent = { session: { header: { cwd: 'D:\work\新目录' } } } as Agent
  const second = await h.runtime.start(member.assistantId, [{ type: 'text', text: '第二次' }], new AbortController().signal, undefined, 'desktop', undefined, newParent)
  assert.notEqual(second.child.id, first.child.id, '旧会话被占时新建替代会话')
  await complete(h.drivers.find(driver => driver.agent === second.child)!)
  await second.activation.dispose()
})

test('用户开着成员会话（已接管）时总助理派活复用活会话：不 resume 不新开，任务回合完整结算', async t => {
  const h = await fixture(t)
  h.allowChannelFollowup()
  const member = h.store.directory.create(draft('开着会话成员', { provider: '', model: '' }))
  const id = `member-${randomUUID()}`
  h.store.directory.setSession(member.assistantId, id)
  const driver = await liveDriver(h, id)
  await h.runtime.adoptSession(member.assistantId, driver.agent)
  const parent = { session: { header: { cwd: 'D:\work\目录' } } } as Agent
  const started = await h.runtime.start(member.assistantId, [{ type: 'text', text: '总助理派的任务' }], new AbortController().signal, 'task-1', 'desktop', undefined, parent)
  assert.equal(started.child, driver.agent, '复用已接管的活会话，不另开新会话')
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
