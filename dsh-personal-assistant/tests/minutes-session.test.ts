/**
 * DSH 纪要专用会话：只读门禁、文件路径进首轮消息、取最终回复全文、改稿沿用同会话。
 * 用真实 SDK 的 tools/restrict 与 scope，代理驱动是替身。
 */
import { execTestTool } from './support/tool-root.ts'
import { installTestToolRoot } from './support/tool-root.ts'
import { installPromptProjectionStub } from './support/prompt-host.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentFactory, type CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { MinutesSessionService } from '../src/minutes-session.ts'

const require = createRequire(import.meta.url)
const sdkRequire = createRequire(require.resolve('@deepseek-ai/dsh-agent'))
const { createScope } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-scope')).href)
const { default: SystemPrompt } = await import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-system-prompt')).href)

interface Driver {
  agent: Agent
  inputs: UserMessage[]
  reply: string
  disposeCalls: number
  fire(): void
}

async function harness() {
  const root = new Context()
  installPromptProjectionStub(root)
  const plugins = [root.plugin(SystemPrompt, {}), root.plugin(ToolRuntime), root.plugin(AgentRegistry)]
  for (const plugin of plugins) await plugin
  installTestToolRoot(root)
  for (const name of ['read', 'glob', 'grep', 'bash', 'write']) {
    root.tools.register(defineTool({
      name, description: '测试工具', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      execute: async () => '回执',
    }))
  }
  root.provide('agentPresets', {
    defaultId: '测试预设',
    mount: async (ctx: Context) => {
      for (const name of ['read', 'glob', 'grep']) {
        ctx.tools.register(defineTool({
          name, description: '预设只读工具', parameters: {},
          output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
          execute: async () => '预设回执',
        }))
      }
    },
  })
  const drivers: Driver[] = []
  const make = async (_ctx: Context, options: CreateAgentOptions) => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = []
    let resolveIdle!: () => void
    let idle = new Promise<void>(resolve => { resolveIdle = resolve })
    const driver: Driver = {
      inputs: [], reply: '# 会议纪要：测试\n\n## 摘要\n\n具体结论。', disposeCalls: 0,
      fire: () => {
        events.push({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: driver.reply }] } } })
        resolveIdle()
      },
      agent: null as unknown as Agent,
    }
    const agent = {
      id: String(options.sessionId),
      session: { header: { id: String(options.sessionId) }, snapshotEvents: () => events },
      inbox: { nextTurn: [], nextStep: [] },
      status: 'idle',
      followup: (message: UserMessage) => {
        driver.inputs.push(message)
        idle = new Promise<void>(resolve => { resolveIdle = resolve })
        setTimeout(() => driver.fire(), 0)
      },
      whenIdle: () => idle,
      cancel: () => {},
    } as unknown as Agent
    const scope = createScope(inner, agent)
    Object.assign(agent, { ctx: scope.ctx })
    driver.agent = agent
    await options.setup?.(scope.ctx, agent)
    drivers.push(driver)
    return {
      agent,
      dispose: async () => { driver.disposeCalls++ },
    }
  }
  root.agents.setFactory({ createAgent: make, resume: make } as AgentFactory)
  let inner!: Context
  const owner = root.plugin(Object.assign((ctx: Context) => { inner = ctx }, { inject: ['agents', 'tools'] }))
  await owner
  const service = new MinutesSessionService({ ctx: inner, defaultModel: () => ({ provider: 'p', model: 'm' }), cwd: () => 'D:/ws' })
  return {
    root, drivers, service,
    async dispose() {
      await service.dispose()
      await owner.dispose()
      for (const plugin of plugins.reverse()) await plugin.dispose()
    },
  }
}

test('生成：专用会话只读门禁、首轮带文件路径、取最终回复全文', async () => {
  const h = await harness()
  try {
    const out = await h.service.generate({ meetingName: '测试会', transcriptPath: 'D:/ws/transcript-r1.md', revision: 1 }, new AbortController().signal)
    assert.match(out.sessionId, /^minutes-/)
    assert.equal(out.reply, '# 会议纪要：测试\n\n## 摘要\n\n具体结论。')
    const driver = h.drivers[0]
    assert.equal(driver.inputs.length, 1)
    const text = driver.inputs[0].content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    assert.match(text, /D:\/ws\/transcript-r1\.md/)
    assert.match(text, /自主分段读取/)
    const tool = (name: string) => execTestTool(h.root.tools, { name, arguments: {}, callId: `c-${name}`, agent: driver.agent, signal: new AbortController().signal })
    assert.equal((await tool('bash')).isError, true, '副作用工具被门禁拦住')
    assert.equal((await tool('write')).isError, true)
    assert.equal((await tool('read')).isError, false, '只读三件套可用')
  } finally { await h.dispose() }
})

test('改稿沿用同一条会话；会话不在时如实报错', async () => {
  const h = await harness()
  try {
    const out = await h.service.generate({ meetingName: '测试会', transcriptPath: 'D:/t.md', revision: 1 }, new AbortController().signal)
    const driver = h.drivers[0]
    driver.reply = '# 会议纪要：测试\n\n## 摘要\n\n改后的结论。'
    const revised = await h.service.revise(out.sessionId, '摘要再具体一点', new AbortController().signal)
    assert.equal(revised.reply, driver.reply)
    assert.equal(driver.inputs.length, 2, '改稿是同一会话的新一轮')
    assert.match(driver.inputs[1].content.filter(block => block.type === 'text').map(block => block.text).join('\n'), /摘要再具体一点/)
    await assert.rejects(() => h.service.revise('minutes-不存在', '改', new AbortController().signal), /重新生成/)
  } finally { await h.dispose() }
})

test('模型没给正文：如实失败并释放会话，不留半成品绑定', async () => {
  const h = await harness()
  try {
    const failing = h.service.generate({ meetingName: '测试会', transcriptPath: 'D:/t.md', revision: 1 }, new AbortController().signal)
    await new Promise(resolve => setImmediate(resolve))
    const driver = h.drivers[0]
    driver.reply = '   '
    await assert.rejects(() => failing, /没有返回纪要正文/)
    assert.equal(driver.disposeCalls, 1, '失败的会话立即释放')
  } finally { await h.dispose() }
})