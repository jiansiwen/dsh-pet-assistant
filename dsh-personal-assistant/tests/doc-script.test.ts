import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanScript, docScriptSchema, writeDocScript } from '../src/doc-script.ts'

const image = { mediaType: 'image/jpeg' as const, data: Buffer.alloc(64, 7).toString('base64') }
const model = { provider: '服务商甲', model: '模型甲' }

function host(modalities: string[], answer = '{"text":"看左边，桌宠管听和说。"}', finish = 'stop') {
  const requests: Array<Record<string, any>> = []
  const saved: unknown[] = []
  const services: Record<string, unknown> = {
    llm: { prepareCall: async (config: Record<string, unknown>) => ({ config, inputModalities: modalities,
      stream: async function* (request: Record<string, any>) {
        requests.push(request)
        yield { type: 'text-delta', index: 0, text: answer }
        yield { type: 'finish', reason: { kind: finish } }
      } }) },
    attachments: { saveImage: async (input: unknown) => { saved.push(input); return { attachmentId: `图${saved.length}` } } },
  }
  return { ctx: { get: (name: string) => services[name] } as never, requests, saved }
}
const input = (patch: Record<string, unknown> = {}) =>
  docScriptSchema.parse({ name: '介绍.pptx', heading: '总体架构', text: '页面文字', visuals: [{ kind: 'image' }], images: [image], ...patch })

test('模型能看图：图随请求发出，讲稿去掉外壳返回', async () => {
  const h = host(['text', 'image'])
  const result = await writeDocScript(h.ctx, model, input())
  assert.deepEqual(result, { ok: true, text: '看左边，桌宠管听和说。', covers: ['image'], imageUnsupported: false })
  assert.equal(h.saved.length, 1)
  const content = h.requests[0]!.messages[0].content
  assert.deepEqual(content[1], { type: 'image', attachment: { attachmentId: '图1' } })
  assert.match(content[0].text, /总体架构/)
  assert.deepEqual(h.requests[0]!.tools, [])
})

test('模型不支持图片：不保存、不调用，如实返回 IMAGE_UNSUPPORTED', async () => {
  const h = host(['text'])
  const result = await writeDocScript(h.ctx, model, input())
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.code, 'IMAGE_UNSUPPORTED')
  assert.equal(h.requests.length, 0, '看不了图就不能让模型凭标题猜')
  assert.equal(h.saved.length, 0)
})

test('同一页有图又有代码、模型看不了图：代码照样讲，图如实标成没讲', async () => {
  const h = host(['text'])
  const result = await writeDocScript(h.ctx, model, input({ visuals: [{ kind: 'image' }, { kind: 'code', source: 'if (!ok) throw e' }] }))
  assert.deepEqual(result, { ok: true, text: '看左边，桌宠管听和说。', covers: ['code'], imageUnsupported: true })
  const content = h.requests[0]!.messages[0].content
  assert.equal(content.length, 1, '不发图片')
  assert.doesNotMatch(content[0].text, /要讲的：.*图片/)
})

test('能看图但没拿到画面：不调用模型，不算模型不支持', async () => {
  const h = host(['text', 'image'])
  const result = await writeDocScript(h.ctx, model, input({ images: [] }))
  assert.equal(result.ok === false && result.code, 'FAILED')
  assert.equal(h.requests.length, 0)
})

test('回复不是约定格式、被截断、没有模型时都不当成讲稿', async () => {
  for (const h of [host(['text', 'image'], '我看不清'), host(['text', 'image'], '{"text":"半句"}', 'max-tokens')]) {
    const result = await writeDocScript(h.ctx, model, input())
    assert.equal(result.ok === false && result.code, 'FAILED')
  }
  const none = await writeDocScript(host(['text']).ctx, null, input())
  assert.equal(none.ok === false && none.code, 'UNAVAILABLE')
})

test('装饰图返回空讲稿；过长讲稿停在句末', async () => {
  const result = await writeDocScript(host(['text', 'image'], '{"text":""}').ctx, model, input())
  assert.equal(result.ok && result.text, '')
  assert.equal(cleanScript('**看这里**\n就一条线。'), '看这里 就一条线。')
  const long = cleanScript('这是一句话。'.repeat(100))
  assert.ok(long.length <= 400 && long.endsWith('。'))
})
