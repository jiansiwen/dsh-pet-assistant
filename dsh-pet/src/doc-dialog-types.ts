export type DocModel = Readonly<{ provider: string; model: string }>

/** 正式讲解沿用的备课会话与状态，不包含对话历史。 */
export interface DocDialogState {
  readonly ok: true
  readonly sessionId: string | null
  readonly scopeKey: string
  readonly assistantId: string | null
  readonly prepared: boolean
  readonly preparedFingerprint: string | null
  readonly modelOverride?: DocModel | null
  readonly effectiveModel?: DocModel | null
}

export type DocDialogResult = DocDialogState | { readonly ok: false; readonly error: string }
