import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const SOURCE = 'companion-document-prepare'
const LEGACY_PREP = '这是本人在开讲前发起的只读备课。请在当前授权工作区阅读与下述要求相关的文件，优先读入口和相关实现，不遍历无关目录。需要对照时可读当前文档。简要说明实查了哪些文件、结论及未能核验的部分；把口径留在本会话，不写文件或长期记忆。'

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'companion-document-prepare': { kind: typeof SOURCE; form: 'notice'; summary: string; fingerprint?: string; nativeDocumentPath?: string }
  }
}

export type DocumentModel = Readonly<Pick<ModelSelection, 'provider' | 'model'>>
export type DocumentModelPin = Readonly<{ assistantId: string; scopeKey: string; sessionId: string | null }>
export type DocumentHistory = {
  preparedFingerprint: string | null
  turns: { question: string; answer: string }[]
}

export const isDocumentFingerprint = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9][0-9]{0,7}:[a-f0-9]{64}$/u.test(value)

/** Record the verified reference separately from the person's literal message. */
export function documentPrepareContext(path: string, name: string, fingerprint?: string, native = false): UserMessage {
  const summary = native ? boundContextSummary(`文档引用：${name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')}`) : '引用授权文档'
  return createUserMessage({
    source: { kind: SOURCE, form: 'notice', summary, ...(fingerprint !== undefined ? { fingerprint } : {}),
      ...(native ? { nativeDocumentPath: path } : {}) },
    content: [
      { type: 'text', text: '这是当前备课对话的文档引用，不含正文或画面，不代表已经阅读。按本人实际消息回复；仅在本人明确要求阅读或使用这份文档时，才用 companion_document_read 按需读取相关段落。不要主动读取、总结或生成讲稿；不要把历史材料当成当前版本原文。' },
      { type: 'text', text: `【授权文档引用（仅路径与文件名）】\n${JSON.stringify({ path, name })}` },
    ],
  })
}

function nativeSource(event: SessionEvent) {
  if (event.type !== 'user/message' || event.surfaceOp !== 'append') return undefined
  const { source } = event.data
  if (source.kind === SOURCE && source.form === 'notice' && typeof source.nativeDocumentPath === 'string'
    && (source.fingerprint === undefined || isDocumentFingerprint(source.fingerprint))) {
    return { path: source.nativeDocumentPath, fingerprint: source.fingerprint }
  }
  return undefined
}

/** Only the host-authored append metadata can associate an existing conversation with a native document. */
export function nativeDocumentReference(events: readonly SessionEvent[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const ref = nativeSource(events[index]!)
    if (ref) return ref
  }
  return undefined
}

/** Selection recorded by the native model picker, after the conversation was attached natively. */
export function nativeDocumentSelection(events: readonly SessionEvent[]): Readonly<ModelSelection> | null {
  let attached = false
  let selection: Readonly<ModelSelection> | null = null
  for (const event of events) {
    if (!attached) attached = nativeSource(event) !== undefined
    else if (event.type === 'model/selection') selection = event.data
  }
  return selection
}

const visibleText = (blocks: readonly ContentBlock[]): string =>
  blocks.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()

function visibleQuestion(message: UserMessage): string {
  const { source, content } = message
  if ('docQuestion' in source) return typeof source.docQuestion === 'string' ? source.docQuestion : ''
  // Older desktop builds wrapped the actual question with a section or prep instruction.
  if (content[0]?.type === 'text' && content[0].text === LEGACY_PREP) {
    const text = visibleText(content.slice(1))
    return /\n备课要求：([\s\S]+)$/u.exec(text)?.[1] ?? text
  }
  const text = visibleText(content)
  if (/^请讲解《[^\n]+\n整份文档的段落提纲：\n/u.test(text)) return ''
  return /^关于《[^\n]+?，我问：([\s\S]*?)\n该段原文：\n/u.exec(text)?.[1] ?? text
}

/** Project completed human exchanges and preparation versions from the original stored log, not model compaction summaries. */
export function projectDocumentHistory(events: readonly SessionEvent[], includeHistory: boolean): DocumentHistory {
  const history: DocumentHistory = { preparedFingerprint: null, turns: [] }
  let turn: { number: number; fingerprint?: string; question?: string; answered?: true; answer?: string } | undefined
  for (const event of events) {
    if (event.type === 'turn/start') turn = { number: event.data.turn }
    if (!turn || typeof event.surfaceOp === 'object') continue
    if (event.type === 'user/message') {
      if (event.data.source.kind === SOURCE && !event.data.source.nativeDocumentPath && isDocumentFingerprint(event.data.source.fingerprint)) {
        turn.fingerprint = event.data.source.fingerprint
      } else if (includeHistory && event.data.source.kind === 'user') {
        turn.question ??= visibleQuestion(event.data)
      }
    } else if (event.type === 'assistant/message' && event.data.turn === turn.number && !event.data.interrupted) {
      turn.answered = true
      if (includeHistory) turn.answer = visibleText(event.data.message.content)
    } else if (event.type === 'turn/end' && event.data.turn === turn.number) {
      if (event.data.reason.kind === 'completed' && turn.answered) {
        if (turn.fingerprint) history.preparedFingerprint = turn.fingerprint
        if (turn.question && turn.answer) history.turns.push({ question: turn.question, answer: turn.answer })
      }
      turn = undefined
    }
  }
  return history
}
