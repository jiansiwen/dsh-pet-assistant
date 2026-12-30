import type { SessionEntry } from '../session-types.ts'

export interface PresentationQaSpoken {
  readonly turnId: string
  /** 真实播放开始回执的句序，从 0 起。 */
  readonly index: number
  readonly text: string
}

/** null 表示窗口没有关联演讲；visible=false 时保留工具栏提问入口。 */
export interface PresentationQa {
  readonly sessionId: string
  readonly visible: boolean
  readonly turnId?: string
  readonly question?: string
  readonly answer?: string
  readonly process?: readonly SessionEntry[]
  readonly pending?: boolean
  readonly readAloud?: boolean
  /** 当前句确实在播放；已播过的句锚仍可留在 spoken。 */
  readonly playing?: boolean
  readonly spoken?: PresentationQaSpoken
  readonly speechFailed?: boolean
}

export type PresentationQaAction = 'show' | 'expand' | 'dismiss' | 'resume' | 'send'
export type PresentationQaResult = { readonly ok: boolean; readonly error?: string }
export type PresentationQaActionHandler = (action: PresentationQaAction, sessionId: string, text?: string) =>
  PresentationQaResult | Promise<PresentationQaResult>
export type PresentationQaInvoke = (token: string, action: PresentationQaAction, sessionId: string, text?: string) =>
  Promise<PresentationQaResult>
export type PresentationQaCommand = { readonly type: 'qa'; readonly token: string; readonly state: PresentationQa | null }

export const MAX_PRESENTATION_QUESTION = 8_000

/** 调用者先核验窗口、主框架与阅读令牌；这里再核演讲会话和固定操作。 */
export function dispatchPresentationQa(
  handler: PresentationQaActionHandler | undefined,
  qa: PresentationQa | null,
  action: unknown,
  sessionId: unknown,
  text: unknown,
): PresentationQaResult | Promise<PresentationQaResult> {
  if (!handler || !qa || typeof sessionId !== 'string' || sessionId !== qa.sessionId) {
    return { ok: false, error: '这场讲解已经结束或切换' }
  }
  if (action === 'send') {
    if (!qa.visible) return { ok: false, error: '请先打开问答' }
    if (typeof text !== 'string' || text.length > MAX_PRESENTATION_QUESTION || !text.trim()) {
      return { ok: false, error: '请输入 1–8000 字的问题' }
    }
    return handler(action, sessionId, text.trim())
  }
  if (text === undefined && (action === 'show' || action === 'expand' || action === 'dismiss' || action === 'resume')) return handler(action, sessionId)
  return { ok: false, error: '无效的问答操作' }
}
