import { useLayoutEffect, useRef, useState } from 'react'
import {
  MAX_PRESENTATION_QUESTION,
  type PresentationQa,
  type PresentationQaAction,
  type PresentationQaCommand,
  type PresentationQaInvoke,
} from '../shared/presentation-qa.ts'
import { locateQaPosition, type QaPosition } from './presentation-qa-position.ts'
import './presentation-qa.css'

interface QaView {
  readonly key: string
  readonly token: string
  readonly qa: PresentationQa
  readonly invoke: PresentationQaInvoke
}

/** 命令可能先于会话读取返回；有当前令牌的推送时，它覆盖启动快照。 */
export function presentationQaView(
  session: { readonly token: string | null; readonly qa?: PresentationQa | null } | null,
  update: PresentationQaCommand | null,
  invoke: PresentationQaInvoke,
): QaView | null {
  const token = session?.token
  const qa = token && update?.token === token ? update.state : session?.qa
  return token && qa ? { key: `${token}:${qa.sessionId}`, token, qa, invoke } : null
}

const TRIGGER_ID = 'presentation-qa-trigger'
const RAIL_ID = 'presentation-qa-expand'
const PANEL_ID = 'presentation-qa'
const INPUT_ID = 'presentation-qa-input'

async function requestQa(view: QaView, action: PresentationQaAction, text?: string): Promise<string> {
  try {
    const result = await view.invoke(view.token, action, view.qa.sessionId, text)
    return result.ok ? '' : result.error || '问答操作没能完成，请重试。'
  } catch { return '问答连接中断，请重试。' }
}

export function PresentationQaButton({ view, rail = false }: { view: QaView; rail?: boolean }) {
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const openedFromRail = useRef(false)
  useLayoutEffect(() => {
    if (!view.qa.visible || !openedFromRail.current) return
    openedFromRail.current = false
    // 箭头被展开的侧栏替换；只在它刚才拿着焦点、用户没切走时接到输入框。
    if (document.hasFocus() && document.activeElement === document.body) {
      document.getElementById(INPUT_ID)?.focus({ preventScroll: true })
    }
  }, [view.qa.visible])

  if (rail && view.qa.visible) return null
  const id = rail ? RAIL_ID : TRIGGER_ID
  const open = async (): Promise<void> => {
    if (opening) return
    openedFromRail.current = rail && document.activeElement?.id === RAIL_ID
    setOpening(true)
    const failure = await requestQa(view, rail ? 'expand' : 'show')
    if (failure) openedFromRail.current = false
    else if (!rail && view.qa.visible && document.activeElement?.id === id) {
      document.getElementById(INPUT_ID)?.focus({ preventScroll: true })
    }
    setError(failure)
    setOpening(false)
  }
  return <div className={`pqa-trigger${rail ? ' pqa-rail' : ''}`}>
    <button type="button" className="pqa-btn" id={id} aria-expanded={view.qa.visible}
      aria-label={rail ? '展开问答' : undefined} title={rail ? '展开问答' : undefined}
      aria-controls={view.qa.visible ? PANEL_ID : undefined} aria-disabled={opening || undefined} onClick={() => void open()}>{rail ? '‹' : '提问'}</button>
    {error && <span className="pqa-trigger-error" role="alert" title={error}>{error}</span>}
  </div>
}

const TOOL_STATUS: Partial<Record<string, string>> = {
  preparing: '准备调用', pending: '等待执行', running: '执行中', completed: '已完成', error: '执行失败',
  aborted: '已停止', interrupted: '已中断', blocked: '已拦截', 'no-result': '未取得结果', 'max-tokens': '达到输出上限',
}

function QaTranscript({ qa }: { qa: PresentationQa }) {
  const answer = qa.answer ?? ''
  const spoken = qa.readAloud && qa.spoken?.turnId === qa.turnId ? qa.spoken : undefined
  const scrollRef = useRef<HTMLDivElement>(null)
  const markRef = useRef<HTMLElement>(null)
  const lastPosition = useRef<QaPosition | null>(null)
  const expectedScrollTop = useRef(0)
  const [follow, setFollow] = useState(true)
  const position = spoken ? locateQaPosition(answer, spoken, lastPosition.current) : null
  const range = position?.range

  useLayoutEffect(() => { if (position) lastPosition.current = position }, [position])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const mark = markRef.current
    if (!follow || !scroll || !mark) return
    const viewport = scroll.getBoundingClientRect()
    const sentence = mark.getBoundingClientRect()
    if (sentence.top < viewport.top + 16 || sentence.bottom > viewport.bottom - 16) {
      scroll.scrollTop += sentence.top - viewport.top - scroll.clientHeight / 4
    }
    expectedScrollTop.current = scroll.scrollTop
  }, [follow, spoken?.index, range?.start, range?.end])

  return <>
    {spoken && <div className="pqa-playback pqa-playback-row">
      <strong>{qa.playing ? '正在朗读' : '朗读位置：'}第 {spoken.index + 1} 句</strong>
      {!range && <span>{spoken.text}</span>}
      {range && !follow && <button type="button" className="pqa-btn" onClick={() => {
        setFollow(true)
        scrollRef.current?.focus({ preventScroll: true })
      }}>跟到朗读处</button>}
    </div>}
    <div className="pqa-scroll" ref={scrollRef} tabIndex={0} role="region" aria-label="问答正文" onScroll={event => {
      const top = event.currentTarget.scrollTop
      // 程序定位不改变跟随状态；用户滚动则留在他正在看的地方。
      if (Math.abs(top - expectedScrollTop.current) >= 1) setFollow(false)
      expectedScrollTop.current = top
    }}>
      <article>
        {qa.question && <div className="pqa-question"><h3>问题</h3><p>{qa.question}</p></div>}
        {qa.process?.filter(entry => entry.kind !== 'text').map(entry => <details className="pqa-process" key={entry.id}>
          <summary>{entry.kind === 'think' ? '思考' : entry.name || '工具调用'}
            {entry.kind === 'tool' && entry.status && <span className="pqa-process-status">{
              Object.hasOwn(TOOL_STATUS, entry.status) ? TOOL_STATUS[entry.status] : entry.status
            }</span>}
          </summary>
          {entry.text && <pre>{entry.text}</pre>}
          {entry.result && <pre>{entry.result}</pre>}
        </details>)}
        {answer && <div className="pqa-response">
          <h3>回答</h3>
          <p>{range ? <>{answer.slice(0, range.start)}<mark ref={markRef}>{answer.slice(range.start, range.end)}</mark>{answer.slice(range.end)}</> : answer}</p>
        </div>}
        {qa.pending && <p className="pqa-note" role="status">正在回答…</p>}
        {qa.speechFailed && <p className="pqa-note" role="status">语音播放失败，回答仍可在这里阅读。</p>}
        {!qa.question && !answer && !qa.pending && <p className="pqa-note">输入问题，向本场讲解人提问。</p>}
      </article>
    </div>
  </>
}

export function PresentationQaPanel({ view }: { view: QaView }) {
  const { qa } = view
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    if (qa.visible && document.activeElement?.id === TRIGGER_ID) inputRef.current?.focus({ preventScroll: true })
  }, [qa.visible])

  const send = async (): Promise<void> => {
    if (sending || leaving || qa.pending || !input.trim()) return
    setSending(true)
    setError('')
    const sent = input
    const failure = await requestQa(view, 'send', sent)
    if (failure) setError(failure)
    else {
      setInput(draft => draft === sent ? '' : draft)
      if (!document.getElementById(PANEL_ID) && document.hasFocus() && document.activeElement === document.body) {
        document.getElementById(TRIGGER_ID)?.focus({ preventScroll: true })
      }
    }
    setSending(false)
  }
  const leave = async (action: 'dismiss' | 'resume'): Promise<void> => {
    if (leaving) return
    setLeaving(true)
    const failure = await requestQa(view, action)
    setError(failure)
    setLeaving(false)
    if (!failure && document.hasFocus() && (document.activeElement === document.body
      || document.getElementById(PANEL_ID)?.contains(document.activeElement))) {
      document.getElementById(TRIGGER_ID)?.focus({ preventScroll: true })
    }
  }

  return <>
    {qa.visible && <section className="pqa-panel" id={PANEL_ID} aria-label="演讲问答">
      <header className="pqa-header pqa-actions">
        <h2>演讲问答</h2>
        <button type="button" className="pqa-btn" disabled={leaving} onClick={() => void leave('dismiss')}>关闭问答</button>
        <button type="button" className="pqa-btn pqa-primary" disabled={leaving} onClick={() => void leave('resume')}>继续讲解</button>
      </header>
      <QaTranscript key={qa.turnId ?? ''} qa={qa} />
      <div className="pqa-footer">
        {error && <p className="pqa-error" role="alert">{error}</p>}
        <form className="pqa-compose" onSubmit={event => { event.preventDefault(); void send() }}>
          <textarea id={INPUT_ID} ref={inputRef} aria-label="向讲解人提问" value={input}
            maxLength={MAX_PRESENTATION_QUESTION} rows={2} placeholder="输入问题，Enter 发送" onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault()
                void send()
              }
            }} />
          <button type="submit" className="pqa-btn pqa-primary" disabled={sending || leaving || qa.pending || !input.trim()}>发送</button>
        </form>
      </div>
    </section>}
    <PresentationQaButton view={view} rail />
  </>
}
