import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentActivation, SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import { ApprovalService } from '../src/approval.ts'
import { Config } from '../src/config.ts'
import { TeamStore } from '../src/team-domain.ts'
import { TeamService, type TeamOptions } from '../src/team.ts'

const report = { summary: '分析结果', artifacts: ['未经独立核实的来源'], blockers: [], needsApproval: [] }
const completed: SubagentResult = { stopReason: 'completed', output: [], structured: report }
const signal = () => new AbortController().signal
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(t: TestContext, options: Partial<TeamOptions> = {}) {
  const store = new TeamStore(':memory:')
  const approvals = new ApprovalService(store, { ttlMs: 60_000, runtimeEpoch: 'test' })
  const startupGuards: ToolGuard[] = []
  const childGuards: ToolGuard[] = []
  const requests: SubagentActivationSpec[] = []
  const parent = { id: 'parent' } as Agent
  const child = { id: 'child' } as Agent
  const childCtx = { agent: child, tools: { guard: (guard: ToolGuard) => { childGuards.push(guard); return () => undefined } } }
  Object.assign(child, { ctx: childCtx })
  let disposed = 0
  const run: SubagentActivation = { childId: child.id, messageId: 'test-message' as never, result: Promise.resolve(completed), async dispose() { disposed += 1 } }
  let start: (request: SubagentActivationSpec) => Promise<SubagentActivation> = async () => run
  const host = {
    tools: {
      get: (name: string, scope: unknown) => scope === parent && ['read', 'grep', 'personal_assistant_set_team_mode', 'desktop_team_assign', 'bash'].includes(name),
      guard: (guard: ToolGuard) => { startupGuards.push(guard); return () => { startupGuards.splice(startupGuards.indexOf(guard), 1) } },
    },
    agents: { get: (id: string) => id === child.id ? child : undefined },
    subagents: { startActivation: async (request: SubagentActivationSpec) => { requests.push(request); return start(request) } },
  }
  const team = new TeamService(host as never, store, {
    teamId: 'test', provider: 'spawn', maxConcurrentInference: 1, maxConcurrentSideEffect: 1,
    taskTimeoutMs: 10_000, defaultBudgetTokens: 0, seats: [], denyExpertTools: [], approvals,
    logger: { info() {}, warn() {}, error() {} }, ...options,
  })
  team.ensureRoster()
  t.after(async () => { await team.dispose(); store.close() })
  return { team, store, approvals, parent, child, run, requests, startupGuards, childGuards,
    setStart: (fn: typeof start) => { start = fn }, disposed: () => disposed }
}

test('总助理的只读任务使用独立运行与只读守卫，不放行插件写工具和再委派', async t => {
  const f = fixture(t)
  const task = f.team.submitTask({ goal: '只读分析', ownerId: 'member-tangseng', toolScope: 'read-only' })
  const outcome = await f.team.runTask(task.taskId, f.parent, signal())
  assert.equal(f.requests[0]?.delivery, 'caller')
  assert.equal(f.requests[0]?.request.parent, f.parent)
  assert.equal(outcome?.task.status, 'done')
  assert.equal(f.startupGuards.length, 0)
  assert.equal(f.disposed(), 1)
  for (const name of ['write', 'bash', 'desktop_team_assign', 'personal_assistant_remember', 'run_code', 'future_tool']) {
    assert.ok(f.childGuards[0]!({ agent: f.child, name, signal: signal() } as never), name)
  }
  assert.equal(f.childGuards[0]!({ agent: f.child, name: 'read', signal: signal() } as never), undefined)
})

test('启动窗口守卫只拦目标子代理，不干扰普通主会话或其他子代理', async t => {
  const f = fixture(t)
  let checked = false
  f.setStart(async request => {
    const execution = (name: string, label: string, parentSession: string) => {
      const events = [{ type: 'subagent/descriptor', data: { label } }]
      return { name, agent: { session: { header: { parentSession }, events, snapshotEvents: () => events } } }
    }
    const guard = f.startupGuards[0]!
    assert.ok(guard(execution('personal_assistant_write', request.label!, 'parent') as never))
    assert.ok(guard(execution('run_code', request.label!, 'parent') as never))
    assert.equal(guard(execution('write', 'other-task', 'parent') as never), undefined)
    assert.equal(guard(execution('write', request.label!, 'unrelated') as never), undefined)
    assert.equal(guard({ name: 'write', agent: f.parent } as never), undefined)
    checked = true
    return f.run
  })
  const outcome = await f.team.runTask(f.team.submitTask({ goal: '检查启动窗口' }).taskId, f.parent, signal())
  assert.equal(checked, true, '启动替身内的断言不能被运行时捕获后误报通过')
  assert.equal(outcome?.task.status, 'done')
})

for (const [title, structured, status, reason] of [
  ['报告有阻碍', { ...report, blockers: ['缺少证据'] }, 'blocked', /缺少证据/],
  ['只声称需要审批', { ...report, needsApproval: ['需要写文件'] }, 'blocked', /没有.*审批/],
  ['有阻碍也声称待批', { ...report, blockers: ['未完成'], needsApproval: ['写文件'] }, 'blocked', /未完成/],
  ['把「无」错放进需审批', { ...report, needsApproval: ['无：仅执行查询'] }, 'done', null],
  ['不需要文件产物的回答', { ...report, artifacts: [] }, 'done', null],
  ['空报告', { ...report, summary: '' }, 'blocked', /结构化报告/],
  ['无效列表', { ...report, blockers: '被错误丢弃的阻碍' }, 'blocked', /结构化报告/],
] as const) {
  test(`结单：${title}按实际结果结束，不要求点确认，也不重跑`, async t => {
    const f = fixture(t)
    f.setStart(async () => ({ ...f.run, result: Promise.resolve({ ...completed, structured }) }))
    const task = f.team.submitTask({ goal: '验收', acceptance: ['必须核验'] })
    const outcome = await f.team.runTask(task.taskId, f.parent, signal())
    assert.equal(outcome?.task.status, status)
    if (reason) {
      assert.match(outcome?.diagnostic ?? '', reason)
      assert.equal(f.team.taskDiagnostic(outcome!.task), outcome?.diagnostic)
    }
    assert.equal(f.team.confirmTask(task.taskId).ok, false)
    assert.deepEqual(f.approvals.pendingProposals(), [])
    await f.team.runReady(f.parent, signal())
    await f.team.runTask(task.taskId, f.parent, signal())
    assert.equal(f.requests.length, 1)
  })
}

test('成员没交结构化报告但给了文本答复（如讲解提问），直接结单不判受阻', async t => {
  const f = fixture(t)
  f.setStart(async () => ({ ...f.run, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '提醒按设定的周期持续催办，直到本人回应。' }] }) }))
  const task = f.team.submitTask({ goal: '提醒功能是怎么实现的？' })
  const outcome = await f.team.runTask(task.taskId, f.parent, signal())
  assert.equal(outcome?.task.status, 'done')
  assert.equal(outcome?.diagnostic, null)
  const done = f.team.eventsSince(0).find(event => event.type === 'reply/done' && event.taskId === task.taskId)
  assert.match(String((done?.payload as { text?: string })?.text ?? ''), /提醒按设定的周期持续催办/)
})

test('前置任务结单后直接放行下一步，前置受阻则不启动下一步', async t => {
  const f = fixture(t)
  const upstream = f.team.submitTask({ goal: '先查数据' })
  const downstream = f.team.submitTask({ goal: '整理结论', dependsOn: [upstream.taskId] })
  assert.equal((await f.team.runTask(upstream.taskId, f.parent, signal()))?.task.status, 'done')
  assert.equal((await f.team.runTask(downstream.taskId, f.parent, signal()))?.task.status, 'done')
  const blocked = f.team.submitTask({ goal: '取不到数据' })
  const notStarted = f.team.submitTask({ goal: '下游不要继续', dependsOn: [blocked.taskId] })
  f.setStart(async () => ({ ...f.run, result: Promise.resolve({ ...completed, structured: { ...report, blockers: ['缺少证据'] } }) }))
  assert.equal((await f.team.runTask(blocked.taskId, f.parent, signal()))?.task.status, 'blocked')
  assert.equal((await f.team.runTask(notStarted.taskId, f.parent, signal()))?.stopReason, 'dependency-blocked')
  assert.equal(f.requests.length, 3)
})

test('非零累计预算、副作用及未核实 provider 明确拒绝启动', async t => {
  const f = fixture(t)
  for (const input of [{ goal: '预算', budgetTokens: 100 }, { goal: '副作用', toolScope: 'side-effect' as const }]) {
    const outcome = await f.team.runTask(f.team.submitTask(input).taskId, f.parent, signal())
    assert.equal(outcome?.task.status, 'blocked')
    assert.match(outcome!.stopReason, /unsupported/)
    const reply = f.store.eventsSince(0).filter(event => event.type === 'reply/done').at(-1)!
    assert.equal((reply.payload as { diagnostic: string }).diagnostic, outcome?.diagnostic)
  }
  assert.equal(f.requests.length, 0)
  assert.throws(() => f.team.submitTask({ goal: '无效预算', budgetTokens: NaN }), /预算/)
  assert.throws(() => f.team.submitTask({ goal: '无效截止', deadlineAt: Infinity }), /截止/)
  const other = fixture(t, { provider: 'fork' })
  assert.equal((await other.team.runTask(other.team.submitTask({ goal: '未核实提供者' }).taskId, other.parent, signal()))?.stopReason, 'provider-unsupported')
  assert.equal(other.requests.length, 0)
})

test('启动中即计入并发额度，同任务不能重复领取', async t => {
  const f = fixture(t)
  const start = deferred<SubagentActivation>()
  f.setStart(() => start.promise)
  const task = f.team.submitTask({ goal: '任务一' })
  const pending = f.team.runTask(task.taskId, f.parent, signal())
  assert.equal(f.team.runningCount(), 1)
  assert.equal((await f.team.runTask(task.taskId, f.parent, signal()))?.task.status, 'running')
  const next = f.team.submitTask({ goal: '任务二' })
  assert.equal((await f.team.runTask(next.taskId, f.parent, signal()))?.task.status, 'queued')
  assert.equal(f.requests.length, 1)
  start.resolve(f.run)
  await pending
  assert.equal(f.team.runningCount(), 0)
})

test('运行超时结清任务、运行及未知操作，迟到成功不覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(t, { taskTimeoutMs: 20 })
  const result = deferred<SubagentResult>()
  f.setStart(async () => ({ ...f.run, result: result.promise }))
  const task = f.team.submitTask({ goal: '等待超时' })
  const pending = f.team.runTask(task.taskId, f.parent, signal())
  f.store.insertOperation({ operationId: 'interrupted-op', taskId: task.taskId, approvalId: null, kind: 'write',
    state: 'planned', resultDigest: null, startedAt: 1, endedAt: null })
  t.mock.timers.tick(21)
  const outcome = await pending
  assert.equal(outcome?.stopReason, 'timeout')
  assert.equal(outcome?.task.status, 'failed')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'failed')
  assert.equal(f.store.getOperation('interrupted-op')?.state, 'unknown')
  assert.equal(f.requests[0]?.signal.aborted, true)
  result.resolve(completed)
  await Promise.resolve()
  assert.equal(f.team.getTask(task.taskId)?.status, 'failed')
  assert.equal(f.store.eventsSince(0).filter(event => event.type === 'run/ended').length, 1)
})

test('已取消信号和已过期截止时间在启动前拒绝', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  controller.abort()
  const cancelled = await f.team.runTask(f.team.submitTask({ goal: '先取消' }).taskId, f.parent, controller.signal)
  const overdue = await f.team.runTask(f.team.submitTask({ goal: '已过期', deadlineAt: Date.now() - 1 }).taskId, f.parent, signal())
  assert.equal(cancelled?.task.status, 'cancelled')
  assert.equal(overdue?.stopReason, 'deadline-exceeded')
  assert.equal(f.requests.length, 0)
})

test('运行中截止时间与启动阶段超时都会向提供者取消', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const f = fixture(t)
  f.setStart(request => new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })))
  const task = f.team.submitTask({ goal: '启动阶段截止', deadlineAt: 1050 })
  const pending = f.team.runTask(task.taskId, f.parent, signal())
  t.mock.timers.tick(51)
  const outcome = await pending
  assert.equal(outcome?.stopReason, 'deadline-exceeded')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'failed')
  assert.equal(f.team.runningCount(), 0)
})

test('启动失败和结果基础设施异常都结算运行', async t => {
  for (const phase of ['start', 'result']) {
    const f = fixture(t)
    f.setStart(async () => {
      if (phase === 'start') throw new Error('模拟启动故障')
      return { ...f.run, result: Promise.reject(new Error('模拟基础设施故障')) }
    })
    const task = f.team.submitTask({ goal: '失败检查' })
    const outcome = await f.team.runTask(task.taskId, f.parent, signal())
    assert.equal(outcome?.task.status, 'failed')
    assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'failed')
    assert.equal(f.team.runningCount(), 0)
  }
})

test('取消与正常完成竞争时仅有一条取消终态，退出等待启动阶段收尾', async t => {
  const f = fixture(t)
  const start = deferred<SubagentActivation>()
  f.setStart(() => start.promise)
  const task = f.team.submitTask({ goal: '取消竞争' })
  const pending = f.team.runTask(task.taskId, f.parent, signal())
  let stopped = false
  const shutdown = f.team.dispose().then(() => { stopped = true })
  await Promise.resolve()
  assert.equal(stopped, false)
  start.resolve(f.run)
  await shutdown
  assert.equal((await pending)?.task.status, 'cancelled')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'cancelled')
  assert.equal(f.store.eventsSince(0).filter(event => event.type === 'run/ended').length, 1)
  assert.equal(f.disposed(), 1)
})

test('恢复只对账，不重发中断任务或未知副作用，且重复恢复幂等', async t => {
  const f = fixture(t)
  const task = f.team.submitTask({ goal: '重启恢复', toolScope: 'side-effect' })
  f.store.updateTask(task.taskId, task.revision, { status: 'running' })
  f.store.insertRun({ runId: 'old-run', taskId: task.taskId, assistantId: task.ownerId, childSessionId: 'old-child',
    messageId: null, state: 'running', stopReason: null, outputDigest: null, startedAt: 1, endedAt: null })
  f.store.insertOperation({ operationId: 'old-op', taskId: task.taskId, approvalId: null, kind: 'write', state: 'running', resultDigest: null, startedAt: 1, endedAt: null })
  f.team.recoverInterruptedTasks()
  const events = f.store.eventsSince(0).length
  f.team.recoverInterruptedTasks()
  assert.equal(f.store.eventsSince(0).length, events)
  assert.equal(f.team.getTask(task.taskId)?.status, 'unknown')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'unknown')
  assert.equal(f.store.getOperation('old-op')?.state, 'unknown')
  await f.team.runReady(f.parent, signal())
  await f.team.runTask(task.taskId, f.parent, signal())
  assert.equal(f.requests.length, 0)
})

test('成员只读权限不能被任务扩大，额外禁令也进入守卫过滤', async t => {
  const f = fixture(t, { denyExpertTools: ['grep'] })
  const task = f.team.submitTask({ goal: '范围交集', ownerId: 'member-wukong', toolScope: 'side-effect' })
  assert.equal((await f.team.runTask(task.taskId, f.parent, signal()))?.task.status, 'blocked')
  assert.ok(f.childGuards[0]!({ agent: f.child, name: 'grep', signal: signal() } as never))
  assert.equal(f.childGuards[0]!({ agent: f.child, name: 'read', signal: signal() } as never), undefined)
})

test('提供者主动返回 aborted 映射为取消而不是失败', async t => {
  const f = fixture(t)
  f.setStart(async () => ({ ...f.run, result: Promise.resolve({ output: [], stopReason: 'aborted' }) }))
  const task = f.team.submitTask({ goal: '宿主取消' })
  assert.equal((await f.team.runTask(task.taskId, f.parent, signal()))?.task.status, 'cancelled')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'cancelled')
})

test('任务版本在运行期间变化时报告不覆盖，也不遗留 running', async t => {
  const f = fixture(t)
  const result = deferred<SubagentResult>()
  f.setStart(async () => ({ ...f.run, result: result.promise }))
  const task = f.team.submitTask({ goal: '版本竞争' })
  const pending = f.team.runTask(task.taskId, f.parent, signal())
  const running = f.team.getTask(task.taskId)!
  f.store.updateTask(task.taskId, running.revision, { deadlineAt: Date.now() + 5000 })
  result.resolve(completed)
  assert.equal((await pending)?.task.status, 'unknown')
  assert.equal(f.team.listRuns(task.taskId)[0]?.state, 'unknown')
})

test('释放失败保留门禁和额度并记 unknown，退出仅重试释放', async t => {
  const f = fixture(t)
  let attempts = 0
  f.setStart(async () => ({ ...f.run, async dispose() { attempts += 1; if (attempts === 1) throw new Error('释放未完成') } }))
  const task = f.team.submitTask({ goal: '释放失败' })
  assert.equal((await f.team.runTask(task.taskId, f.parent, signal()))?.task.status, 'unknown')
  assert.equal(f.team.runningCount(), 1)
  assert.equal(f.startupGuards.length, 1)
  await f.team.dispose()
  assert.equal(f.team.runningCount(), 0)
  assert.equal(f.startupGuards.length, 0)
  assert.equal(f.requests.length, 1)
})

test('默认配置不设累计预算：未指定预算的任务直接启动；显式非零预算如实拒启，原因写明宿主没有累计硬上限', async t => {
  const defaults = Config({} as never)
  assert.equal(defaults.defaultBudgetTokens, 0, '用户 2026-10-17 选择不设累计预算')
  // 仍然生效的只有单次输出上限（宿主沿用父会话）、墙钟超时与并发上限。
  assert.equal(defaults.taskTimeoutMs, 1_200_000, '默认 20 分钟：GUI/网页任务 10 分钟容易做到一半被取消')
  assert.equal(defaults.maxConcurrentInference, 2)
  assert.equal(defaults.maxConcurrentSideEffect, 1)
  const f = fixture(t, { defaultBudgetTokens: defaults.defaultBudgetTokens })
  const started = await f.team.runTask(f.team.submitTask({ goal: '默认预算' }).taskId, f.parent, signal())
  assert.equal(f.requests.length, 1)
  assert.equal(started?.task.budgetTokens, 0)
  assert.equal(started?.task.status, 'done')
  assert.equal(f.requests[0]?.request.agentOptions, undefined, '不覆盖子代理的单次输出上限，沿用父会话')
  const refused = await f.team.runTask(f.team.submitTask({ goal: '显式预算', budgetTokens: 5000 }).taskId, f.parent, signal())
  assert.equal(refused?.task.status, 'blocked')
  assert.equal(refused?.stopReason, 'budget-unsupported')
  assert.match(refused?.diagnostic ?? '', /宿主没有累计硬上限/)
  assert.equal(f.requests.length, 1, '非零预算的任务没有启动')
})

test('只读子代理能用宿主自身层的 structured_output 交回报告，restrict 名单里不出现子代理本地工具', async t => {
  const f = fixture(t)
  let checked = false
  f.setStart(async request => {
    const execution = (name: string) => {
      const events = [{ type: 'subagent/descriptor', data: { label: request.label } }]
      return { name, agent: { session: { header: { parentSession: 'parent' }, events, snapshotEvents: () => events } } }
    }
    assert.equal(f.startupGuards[0]!(execution('structured_output') as never), undefined)
    checked = true
    return f.run
  })
  const outcome = await f.team.runTask(f.team.submitTask({ goal: '交回结构化结论' }).taskId, f.parent, signal())
  assert.equal(checked, true, '启动替身内的断言必须实际执行完毕')
  assert.equal(outcome?.task.status, 'done')
  assert.equal(f.childGuards[0]!({ agent: f.child, name: 'structured_output', signal: signal() } as never), undefined)
  assert.ok(f.requests[0]?.request.outputSchema)
})

test('专家查询、事件、领取和取消都隔离同团队同成员的普通任务', async t => {
  const f = fixture(t)
  const expert = f.team.submitTask({ goal: '旧任务没有运行域元数据' })
  const companion = { ...expert, taskId: 'companion-task', goal: '同库普通任务' }
  f.store.insertTask(companion)
  f.store.saveCompanionMeta({ taskId: companion.taskId, runtimeScope: 'companion', principalId: 'owner', deviceId: 'device',
    parentTaskId: null, kind: 'agent', inputRef: 'input', blocker: null })
  f.store.insertRun({ runId: 'companion-run', taskId: companion.taskId, assistantId: companion.ownerId, childSessionId: null,
    messageId: null, state: 'succeeded', stopReason: 'completed', outputDigest: null, startedAt: 1, endedAt: 2 })
  for (let index = 0; index < 205; index += 1) {
    f.store.appendEvent('task/updated', { index }, { taskId: companion.taskId })
  }
  const last = f.store.appendEvent('task/updated', { taskId: expert.taskId }, { taskId: expert.taskId })
  assert.equal(f.store.getTaskRuntimeScope(expert.taskId), 'team')
  assert.equal(f.team.getTask(companion.taskId), null)
  assert.deepEqual(f.team.listTasks().map(task => task.taskId), [expert.taskId])
  assert.deepEqual(f.team.listTasks({ teamId: 'test', status: 'created' }).map(task => task.taskId), [expert.taskId])
  assert.deepEqual(f.team.listRuns(companion.taskId), [])
  assert.deepEqual(f.team.eventsSince(0, 2).map(event => event.seq), [1, last])
  assert.equal(await f.team.runTask(companion.taskId, f.parent, signal()), null)
  assert.equal(await f.team.cancelTask(companion.taskId), null)
  assert.equal(await f.team.cancelWithReceipt(companion.taskId), null)
  assert.throws(() => f.team.submitTask({ goal: '不允许跨运行域依赖', dependsOn: [companion.taskId] }))
  assert.deepEqual((await f.team.runReady(f.parent, signal())).map(outcome => outcome.task.taskId), [expert.taskId])
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.store.getTask(companion.taskId), companion)
  assert.equal(f.store.listRuns(companion.taskId)[0]?.state, 'succeeded')
})

test('重复释放共用进行中的 Promise，失败向上传递且能明确重试，不重新启动任务', async t => {
  const f = fixture(t)
  const release = deferred<void>()
  let attempts = 0
  f.setStart(async () => ({ ...f.run, async dispose() {
    attempts += 1
    if (attempts === 1) throw new Error('首次收尾释放失败')
    if (attempts === 2) { await release.promise; throw new Error('退出释放失败') }
  } }))
  const task = f.team.submitTask({ goal: '释放重试' })
  await f.team.runTask(task.taskId, f.parent, signal())
  const first = f.team.dispose()
  const second = f.team.dispose()
  assert.equal(first, second)
  assert.throws(() => f.team.submitTask({ goal: '释放中不能提交' }), /已经停止/)
  await assert.rejects(f.team.runTask(task.taskId, f.parent, signal()), /已经停止/)
  await assert.rejects(f.team.runReady(f.parent, signal()), /已经停止/)
  assert.throws(() => f.team.help.openTask({ projectDir: 'unused', goal: '释放中不能开帮助任务' }), /已经停止/)
  release.resolve()
  await assert.rejects(first, AggregateError)
  assert.equal(attempts, 2)
  assert.equal(f.team.runningCount(), 1)
  assert.equal(f.startupGuards.length, 1)
  const retry = f.team.dispose()
  assert.notEqual(retry, first)
  assert.equal(f.team.dispose(), retry)
  await retry
  assert.equal(attempts, 3)
  assert.equal(f.team.runningCount(), 0)
  assert.equal(f.startupGuards.length, 0)
  assert.equal(f.store.getTask(task.taskId)?.status, 'unknown')
  assert.equal(f.requests.length, 1)
  assert.equal(f.store.eventsSince(0).filter(event => event.type === 'run/ended').length, 1)
  assert.equal(f.team.dispose(), retry)
})
