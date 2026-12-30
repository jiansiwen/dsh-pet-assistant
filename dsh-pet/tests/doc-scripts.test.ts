import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { DocScripts, type DocScriptsDeps, type ScriptDoc, type ScriptImage } from '../src/main/doc-scripts.ts'
import type { OutlineSection } from '../src/main/document.ts'

const directory = mkdtempSync(path.join(tmpdir(), 'dsh-doc-scripts-'))
after(() => rmSync(directory, { recursive: true, force: true }))
let files = 0
const IMAGE: ScriptImage = { mediaType: 'image/jpeg', data: 'AAAA' }

function section(index: number, visuals?: OutlineSection['visuals'], heading = `第${index}节`): OutlineSection {
  return { index, heading, level: 1, text: `正文${index}`, hasCode: false, ...(visuals ? { visuals } : {}) }
}
function docOf(...sections: OutlineSection[]): ScriptDoc {
  return { path: 'D:/a.pptx', name: 'a.pptx', fingerprint: 'fp', outline: { title: 'a', sections, charCount: 0, estMinutes: 1, truncated: false } }
}
type Body = { heading: string; images: unknown[]; visuals: Array<{ kind: string }>; replaces: boolean }
function setup(reply: (body: Body) => unknown, file = path.join(directory, `${files++}.json`), images: DocScriptsDeps['images'] = async () => [IMAGE]) {
  const bodies: Body[] = []
  const scripts = new DocScripts({ file, images, changed() {}, request: async body => { bodies.push(body as unknown as Body); return reply(body as unknown as Body) } })
  return { scripts, bodies, file }
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
const ok = (body: Body): unknown => ({ ok: true, text: `讲${body.heading}`, covers: body.visuals.map(visual => visual.kind) })

test('只给有图或代码的段写稿，从当前段往后排，写完存盘，重开不再写', async () => {
  const doc = docOf(section(0, [{ kind: 'image' }]), section(1), section(2, [{ kind: 'code', source: 'x()' }]))
  const first = setup(ok)
  first.scripts.prepare(doc, 1)
  assert.equal(first.scripts.state('fp', doc.outline.sections[0]!).state, 'pending')
  await settle()
  assert.deepEqual(first.bodies.map(body => body.heading), ['第2节', '第0节'])
  assert.deepEqual(first.bodies.map(body => body.images.length), [0, 1], '只有代码的段不取画面')
  assert.equal(first.scripts.view('fp', doc.outline.sections[1]!), undefined)

  const second = setup(ok, first.file)
  second.scripts.prepare(doc)
  await settle()
  assert.equal(second.bodies.length, 0)
  assert.equal(second.scripts.view('fp', doc.outline.sections[0]!)!.text, '讲第0节')
})

test('同一时间最多写两段', async () => {
  let active = 0
  let peak = 0
  const doc = docOf(...[0, 1, 2, 3, 4].map(index => section(index, [{ kind: 'image' }])))
  const { scripts, bodies } = setup(async body => { peak = Math.max(peak, ++active); await new Promise(resolve => setImmediate(resolve)); active--; return ok(body) })
  scripts.prepare(doc)
  await settle()
  assert.equal(bodies.length, 5)
  assert.equal(peak, 2)
})

test('模型看不了图：退回"我跳过"，不存盘；换了模型再备就能写', async () => {
  const doc = docOf(...[0, 1, 2, 3].map(index => section(index, [{ kind: 'image' }])))
  let canSee = false
  const { scripts, bodies, file } = setup(body => canSee ? ok(body) : { ok: false, code: 'IMAGE_UNSUPPORTED' })
  scripts.prepare(doc)
  await settle()
  assert.equal(scripts.state('fp', doc.outline.sections[0]!).state, 'none')
  assert.equal(scripts.view('fp', doc.outline.sections[3]!)!.state, 'unsupported')
  assert.equal(bodies.length, 2, '知道看不了图之后不再白跑')
  assert.throws(() => readFileSync(file), /ENOENT/)
  scripts.finish('fp')
  canSee = true
  scripts.prepare(doc)
  await settle()
  assert.equal(scripts.state('fp', doc.outline.sections[3]!).state, 'ready')
})

test('图没看成、只讲了代码的稿子能用，但不存盘', async () => {
  const doc = docOf(section(0, [{ kind: 'image' }, { kind: 'code', source: 'x()' }]))
  const { scripts, file } = setup(() => ({ ok: true, text: '讲代码', covers: ['code'], imageUnsupported: true }))
  scripts.prepare(doc)
  await settle()
  assert.deepEqual(scripts.state('fp', doc.outline.sections[0]!), { state: 'ready', script: { text: '讲代码', covers: ['code'] } })
  assert.throws(() => readFileSync(file), /ENOENT/)
})

test('用户改稿优先：等回复时改的不会被模型覆盖，重开仍是用户的稿', async () => {
  const doc = docOf(section(0, [{ kind: 'image' }]))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { scripts, file } = setup(async body => { await gate; return ok(body) })
  scripts.prepare(doc)
  scripts.edit('fp', doc.outline.sections[0]!, ' 我自己写的 ')
  release()
  await settle()
  assert.deepEqual(scripts.view('fp', doc.outline.sections[0]!), { state: 'ready', text: '我自己写的', edited: true })
  const reopened = setup(ok, file)
  reopened.scripts.prepare(doc)
  await settle()
  assert.equal(reopened.bodies.length, 0)
  assert.equal(reopened.scripts.view('fp', doc.outline.sections[0]!)!.edited, true)
})

test('接口没回应算失败，下次备课会重试；标题对不上的旧稿不用；坏文件当没备过', async () => {
  const doc = docOf(section(0, [{ kind: 'image' }]))
  let alive = false
  const { scripts, file } = setup(body => alive ? ok(body) : null)
  scripts.prepare(doc)
  await settle()
  assert.equal(scripts.view('fp', doc.outline.sections[0]!)!.state, 'failed')
  alive = true
  scripts.prepare(doc)
  await settle()
  assert.equal(scripts.view('fp', doc.outline.sections[0]!)!.state, 'ready')
  assert.equal(setup(ok, file).scripts.view('fp', section(0, [{ kind: 'image' }], '改了标题'))!.state, 'idle')
  writeFileSync(file, '{坏')
  assert.equal(setup(ok, file).scripts.view('fp', doc.outline.sections[0]!)!.state, 'idle')
})

test('PDF 讲到一半才报上来的图：补写一份，并计入这一段', async () => {
  const doc = docOf(section(0), section(1))
  const { scripts, bodies } = setup(ok)
  scripts.prepare(doc)
  scripts.addFigure('fp', 1, IMAGE)
  scripts.addFigure('fp', 1, IMAGE)
  await settle()
  assert.equal(bodies.length, 1)
  assert.deepEqual(scripts.section('fp', doc.outline.sections[1]!).visuals, [{ kind: 'image' }])
  assert.equal(scripts.state('fp', doc.outline.sections[1]!).state, 'ready')
  assert.equal(scripts.figure('fp', 1), IMAGE)
})

test('讲解结束后没轮到的不再写；马上重开，还没写完的那两段不重复请求', async () => {
  const doc = docOf(...[0, 1, 2, 3].map(index => section(index, [{ kind: 'image' }])))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { scripts, bodies } = setup(async body => { await gate; return ok(body) })
  scripts.prepare(doc)
  await settle()
  scripts.finish('fp')
  assert.equal(scripts.view('fp', doc.outline.sections[3]!)!.state, 'idle')
  scripts.prepare(doc)
  release()
  await settle()
  assert.deepEqual(bodies.map(body => body.heading).sort(), ['第0节', '第1节', '第2节', '第3节'])
})
