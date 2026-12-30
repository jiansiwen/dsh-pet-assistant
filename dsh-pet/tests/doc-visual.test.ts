import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildOutline, docSpeechPlan, DOC_PENDING_HOLD_MS, DOC_SCRIPT_HOLD_MS, DOC_SKIP_HOLD_MS, type OutlineSection } from '../src/main/document.ts'
import { isCover, splitCode, splitFormula } from '../src/main/doc-visual.ts'

function sectionOf(markdown: string): OutlineSection {
  const parsed = buildOutline('a.md', markdown)
  assert.equal(parsed.kind, 'outline')
  return (parsed as Extract<typeof parsed, { kind: 'outline' }>).outline.sections[0]!
}
const IMAGE = '## 架构\n\n系统分三层。\n\n![总体架构](img/arch.png)\n'

test('看不了图：正文照念，图片用原来那句"我跳过"，停 10 秒，并记为没讲', () => {
  const plan = docSpeechPlan(sectionOf(IMAGE), 'source')
  assert.equal(plan.text, '系统分三层。\n这段是图片，我跳过，请大家看屏幕自行看一下。')
  assert.equal(plan.holdMs, DOC_SKIP_HOLD_MS)
  assert.equal(plan.skipped, true)
})

test('讲稿写好了：正文后面接讲稿，不再说跳过', () => {
  const plan = docSpeechPlan(sectionOf(IMAGE), 'source', { state: 'ready', script: { text: '左边是入口。', covers: ['image'] } })
  assert.equal(plan.text, '系统分三层。\n左边是入口。')
  assert.equal(plan.holdMs, DOC_SCRIPT_HOLD_MS)
  assert.equal(plan.skipped, false)
})

test('讲稿还在写：带一句"先看一下"，只停 3 秒，不说跳过', () => {
  const plan = docSpeechPlan(sectionOf(IMAGE), 'source', { state: 'pending' })
  assert.equal(plan.text, '系统分三层。\n大家先看一下这张图，总体架构。')
  assert.equal(plan.holdMs, DOC_PENDING_HOLD_MS)
})

test('讲稿只讲到代码：代码照讲稿讲，图片仍请大家自己看', () => {
  const section = sectionOf(`${IMAGE}\n\`\`\`ts\nconst x = 1\n\`\`\`\n`)
  assert.deepEqual(section.visuals?.map(visual => visual.kind), ['image', 'code'])
  const plan = docSpeechPlan(section, 'source', { state: 'ready', script: { text: '这段代码定义了一个数。', covers: ['code'] } })
  assert.match(plan.text, /这段代码定义了一个数。\n这段是图片，我跳过/)
  assert.equal(plan.skipped, true)
  assert.doesNotMatch(plan.text, /const x/)
})

test('整页图示：有讲稿就替换框里的字；没有就照念框里的字，不说跳过', () => {
  const section: OutlineSection = { index: 1, heading: '流程', level: 1, text: '采集\n分析', hasCode: false, spoken: '流程。\n采集。\n分析。', visuals: [{ kind: 'diagram', layout: true }] }
  assert.equal(docSpeechPlan(section, 'source', { state: 'ready', script: { text: '数据从左流到右。', covers: ['diagram'] } }).text, '数据从左流到右。')
  const plain = docSpeechPlan(section, 'source')
  assert.equal(plain.text, section.spoken)
  assert.equal(plain.holdMs, 0)
  assert.equal(plain.skipped, false)
})

test('用户把讲稿清空：这里不讲，也不说跳过', () => {
  const plan = docSpeechPlan(sectionOf(IMAGE), 'source', { state: 'ready', script: { text: '', covers: ['image'] } })
  assert.equal(plan.text, '系统分三层。')
  assert.equal(plan.holdMs, 0)
})

test('AI 讲解没看过图和代码，不能算整段讲完', () => {
  assert.equal(docSpeechPlan(sectionOf(IMAGE), 'ai').skipped, true)
  assert.equal(docSpeechPlan(sectionOf('## 正文\n\n只有字。\n'), 'ai').skipped, false)
})

test('mermaid 认成图示并留下原文给备课；漏写结尾围栏也不丢', () => {
  const [visual] = sectionOf('## 流程\n\n```mermaid\ngraph TD\nA-->B\n').visuals!
  assert.equal(visual!.kind, 'diagram')
  assert.match(visual!.source!, /A-->B/)
})

test('代码按长相分出来，中文句子和网址不误判', () => {
  const { prose, code } = splitCode('这里先取数据\nconst rows = await query(sql);\nif (rows.length === 0) {\n  return null;\n}\n再把结果写回去；')
  assert.equal(prose, '这里先取数据\n再把结果写回去；')
  assert.match(code, /const rows/)
  assert.match(code, /\n\}$/, '紧跟代码的括号跟着代码走')
  for (const text of ['https://a.com/b?c=1;', '支持 import 和 export 两种方式', '成本 = 人力 + 机器', 'Spring Boot 3.2']) assert.equal(splitCode(text).code, '', text)
})

test('公式：简单的照念，复杂的说"这个公式"，金额不动', () => {
  assert.deepEqual(splitFormula('当 $x$ 变大时 $\\frac{a}{b}$ 变小'), { prose: '当 x 变大时 这个公式 变小', formula: '\\frac{a}{b}' })
  assert.equal(splitFormula('成本 $50，收入 $80').formula, '')
})

test('封面只认字很少的第一页；整份只有一页时不算封面', () => {
  assert.equal(isCover(0, 10, '标题'), true)
  assert.equal(isCover(1, 10, '标题'), false)
  assert.equal(isCover(0, 1, '标题'), false)
})
