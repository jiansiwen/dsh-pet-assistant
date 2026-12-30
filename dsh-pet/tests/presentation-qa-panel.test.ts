import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import type { PresentationQaInvoke } from '../src/shared/presentation-qa.ts'

const source = new URL('../src/renderer/PresentationQa.tsx', import.meta.url)
const compiled = ts.transpileModule(readFileSync(source, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
} }).outputText
const require = createRequire(source)
const hooks = { useLayoutEffect: () => {}, useRef: (value: unknown) => ({ current: value }),
  useState: (value: unknown) => [value, () => {}] }
const module = { exports: {} as typeof import('../src/renderer/PresentationQa.tsx') }
new Function('require', 'module', 'exports', 'document', compiled)((name: string) => {
  if (name === 'react') return hooks
  if (name.endsWith('.css')) return {}
  return require(name)
}, module, module.exports, { activeElement: null })
const { PresentationQaButton, PresentationQaPanel, presentationQaView } = module.exports

function button(node: ReactNode): ReactElement<{ onClick(): void }> | undefined {
  if (Array.isArray(node)) return node.map(button).find(Boolean)
  if (!isValidElement<{ onClick(): void; children?: ReactNode }>(node)) return undefined
  return node.type === 'button' ? node : button(node.props.children)
}

test('主进程收起问答后保留右侧恢复入口；恢复不使用工具栏的暂停提问动作', () => {
  const calls: unknown[][] = []
  const invoke: PresentationQaInvoke = async (...args) => { calls.push(args); return { ok: true } }
  const qa = { sessionId: 'talk', visible: true, answer: '刚才的回答' }
  const session = { token: 'doc', qa }
  const hidden = presentationQaView(session, { type: 'qa', token: 'doc', state: { ...qa, visible: false } }, invoke)!
  const shown = presentationQaView(session, null, invoke)!

  const collapsed = PresentationQaPanel({ view: hidden })
  const html = renderToStaticMarkup(collapsed)
  assert.match(html, /class="pqa-trigger pqa-rail".*aria-label="展开问答"/u)
  assert.doesNotMatch(html, /刚才的回答|继续讲解/u)
  const rail = collapsed.props.children[1] as ReactElement<Parameters<typeof PresentationQaButton>[0]>
  assert.equal(rail.type, PresentationQaButton)
  button(PresentationQaButton(rail.props))!.props.onClick()

  const expanded = renderToStaticMarkup(PresentationQaPanel({ view: shown }))
  assert.match(expanded, /class="pqa-panel".*刚才的回答/u)
  assert.doesNotMatch(expanded, /pqa-rail/u)
  button(PresentationQaButton({ view: shown }))!.props.onClick()
  assert.deepEqual(calls, [['doc', 'expand', 'talk', undefined], ['doc', 'show', 'talk', undefined]])
})
