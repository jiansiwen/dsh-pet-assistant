import type { VoiceTurn, VoiceTurnCompletion } from './session-types.ts'

export const CONTINUOUS_VOICE_LIMIT_MS = 5 * 60_000
export const CONTINUOUS_VOICE_MAX_ROUNDS = 10
/**
 * 回复播完后继续听多久。
 *
 * 用户的口径是"AI 回复完成之后持续监听"：一句话说完常常要想想下一句，
 * 一停就关麦克风会让人每次都得重新喊名字。10 秒够把话接上，又不会
 * 在用户已经走开时一直开着麦克风。静默到达这个时长即结束整场连续对话。
 */
export const CONTINUOUS_IDLE_TIMEOUT_MS = 10_000
/** 口令暂停后等用户开口；说话和转写不占静默等待的时限。 */
export const DOC_QUESTION_WINDOW_MS = 6_000

export class DocQuestionWindow {
  readonly sessionId: string | null
  readonly autoResume: boolean
  timer = 0
  private deadline: number | null = null
  private inFlight = false
  private readonly waitMs: number
  constructor(sessionId: string | null, autoResume: boolean, waitMs = DOC_QUESTION_WINDOW_MS) {
    this.sessionId = sessionId
    this.autoResume = autoResume
    this.waitMs = waitMs
  }

  waitForSpeech(now: number): number | null {
    if (this.inFlight) return null
    this.deadline ??= now + this.waitMs
    return Math.max(0, this.deadline - now)
  }

  startedSpeech(): void { this.inFlight = true }
  settledSpeech(): void { this.inFlight = false }
}

export type VoicePhase = 'stopped' | 'waiting' | 'recording' | 'generating' | 'playing'
export const isVoiceStop = (text: string): boolean => /^(先这样|结束对话|停止对话)[。！!，,\s]*$/u.test(text.trim())

/**
 * 讲解中直接提问的"像话"判据：去掉空白、标点与符号后至少三个字。
 *
 * 讲解里不要求先说"停一下"（主进程返回 direct），但回声、咳嗽、键盘声，以及
 * **被截断的口令尾巴**（例如"停一下"只识别出"一下"）经常只有一两个字；
 * 这类结果既不该停讲解，也不该变成一条用户消息送给模型。
 */
export const plausibleDirectQuestion = (text: string): boolean =>
  text.replace(/[\s\p{P}\p{S}]/gu, '').length >= 3

export const isNextSectionCommand = (text: string): boolean => /^(?:下一个|下一段)[，,。.！!？?、\s]*$/u.test(text.trim())
const DOC_CLOSE = '关闭(?:这个|这份|当前)?(?:文档|阅读窗口|PPT)'
const DOC_END = new RegExp(`^(?:(?:结束(?:讲解|演讲)?|停止演讲|下台|退场)(?:[，,、\\s]*(?:并|然后|再)?[，,、\\s]*${DOC_CLOSE})?|${DOC_CLOSE})[，,。.！!、\\s]*$`, 'iu')
export const isDocEndCommand = (text: string): boolean => DOC_END.test(text.trim().replace(/^(?:(?:嗯+|好[的]?|请|帮我|麻烦)[，,。.、\s]*)+/u, ''))

/** 已明确开了提问窗，也不把纯陈述（如旁人的闲聊）直接交给讲解人。 */
export function looksLikeDocQuestion(text: string): boolean {
  return plausibleDirectQuestion(text) && (/[？?]|为什么|怎么|如何|什么|谁|哪|多少|是否|是不是|能不能|能否|啥/u.test(text)
    || /[吗么呢][。！!\s]*$/u.test(text) || /(?:重讲|再讲|说一遍|讲一遍|举(?:个|一?个)?例子)/u.test(text)
    || /^(?:再)?(?:请问|请教|请|麻烦|说说|讲讲|解释|介绍|展开)/u.test(text.trim()))
}

/**
 * 口令式打断：只有明确说了「停一下 / 等等 / 等一下 / 打断一下」这类词才打断朗读。
 *
 * 为什么需要它：外放时麦克风会收到助理自己的声音（回声消除之后仍可能残留），若把任何声音
 * 都当插话，朗读会不停被自己的回声打断——用户看到的就是"说一半自己停了"。口令是用户
 * 最小、可验证的意图。
 *
 * 返回去掉口令后的剩余内容：用户可能一口气说「停一下，这一段是什么意思」。
 */
const INTERRUPT_PREFIX = /^(?:请?停一下|先停一下|停一停|停停|停下来|暂停一下|稍等一下|等一等|等一下|打断一下|别说了|先别说|安静一下|(?:先停|暂停|稍等|等等|等会(?:儿)?|打断)(?=$|[，,。.！!？?、：:\s]))[，,。.！!？?、：:\s]*/u
const INTERRUPT_EXACT = /^(?:停|安静|别吵)[嘛啊呀吧。！!？?，,\s]*$/u
/**
 * 口令前的客套/口头语：`稍微等一下`、`请你停一下`、`麻烦先停一下` 都是同一个意思。
 * 只在"后面紧跟口令"时剥掉（最多剥一次），真提问里出现"停一下"不会被劫持。
 */
const INTERRUPT_FILLER = /^(?:(?:嗯+|额+|那个|就是|麻烦|请您?|我说|我想|我要|你|我(?:们)?|先|稍微|要不|帮我|能不能|可以)[，,。.！!？?、\s]*)+/u

export interface InterruptPhrase {
  readonly matched: boolean
  /** 去掉口令后的剩余内容（可能为空：只说了一句"停一下"，那就停下再听）。 */
  readonly rest: string
}

function matchInterrupt(trimmed: string): InterruptPhrase | null {
  if (INTERRUPT_EXACT.test(trimmed)) return { matched: true, rest: '' }
  const match = INTERRUPT_PREFIX.exec(trimmed)
  if (match === null) return null
  return { matched: true, rest: trimmed.slice(match[0].length).trim() }
}

export function parseInterruptPhrase(text: string): InterruptPhrase {
  const trimmed = text.trim()
  const direct = matchInterrupt(trimmed)
  if (direct !== null) return direct
  const stripped = trimmed.replace(INTERRUPT_FILLER, '')
  if (stripped !== trimmed) {
    const polite = matchInterrupt(stripped)
    if (polite !== null) return polite
  }
  return { matched: false, rest: trimmed }
}

/**
 * 休息口令：「休息一下 / 休息一会儿」。进入无限期休息（不听提问），只认整句"继续"恢复。
 *
 * 必须带"一下/一会儿/片刻"这类时长词：光一个"休息"在讨论里太常见（"我们休息讨论一下"），
 * 带上时长词才是明确的"停下来歇着"指令，与提问暂停（停一下）分开。
 */
const REST_PHRASE = /^(?:请|麻烦|大家|我们|你们|先)?休息(?:一下|一会(?:儿)?|片刻)[，,。.！!？?、\s]*$/u
const isRestPhrase = (text: string): boolean => REST_PHRASE.test(text) || REST_PHRASE.test(text.replace(INTERRUPT_FILLER, ''))

/**
 * "举手"式开头：请问、我问一下、我有个问题、不好意思，或者直接喊名字。
 *
 * 现场的人不会按口令说话，但真要提问时几乎都会先打个招呼。只认开头，旁人的闲聊、
 * 没有招呼的半句话仍然不打断讲解。
 */
const HAND_GREETING = /^(?:(?:不好意思|打扰(?:一下)?|抱歉|你好|您好|嗯+|那个|哎)[，,。.！!？?、\s]*)+/u
const HAND_RAISE = /^(?:请问(?:一下)?|(?:我)?(?:想)?(?:请教|问)(?:一下|一?个问题|下)|(?:我)?(?:这边|这里)?(?:还)?有(?:一)?个(?:小)?(?:问题|疑问)(?:想问)?(?:一下)?)(?!他|她|它|你|老|那边)[，,。.！!？?、：:\s]*/u

/** 举手开头之后的内容；不是举手返回 null。空串表示只打了招呼，问题还在后面。 */
export function handRaise(text: string, names: readonly string[] = [], addressedOnly = false): string | null {
  const trimmed = text.trim()
  const greeted = trimmed.replace(HAND_GREETING, '')
  for (const name of names) {
    if (name.length < 2 || !greeted.startsWith(name)) continue
    // 名字后面要停顿或接着说正事；"小潘同学功能介绍"是在念标题，不是喊人。
    const rest = greeted.slice(name.length)
    if (rest === '' || rest === '同学' || /^(?:同学)?[，,。.！!？?、：:\s]/u.test(rest) || HAND_RAISE.test(rest)) {
      return rest.replace(/^(?:同学)?(?:[，,。.！!？?、：:\s]+|$)/u, '').replace(HAND_RAISE, '').trim()
    }
  }
  if (addressedOnly) return null
  const match = HAND_RAISE.exec(greeted)
  return match === null ? null : greeted.slice(match[0].length).trim()
}

/** 讲解插话可以直接提问；单独的停止口令需要接着听问题；休息口令进入无限期休息。 */
export function planInterruptInput(text: string, direct: boolean, names: readonly string[] = [], inPresentation = false):
  { action: 'ignore' | 'direct' | 'listen' | 'rest' } | { action: 'send'; text: string } {
  const trimmed = text.trim()
  if (isRestPhrase(trimmed)) return { action: 'rest' }
  const phrase = parseInterruptPhrase(text)
  if (!phrase.matched) {
    // "不好意思，停一下"：招呼后面跟的是口令，按口令走。
    const greeted = trimmed.replace(HAND_GREETING, '')
    if (greeted !== trimmed && parseInterruptPhrase(greeted).matched) return planInterruptInput(greeted, direct, names, inPresentation)
    const addressed = handRaise(text, names, true)
    // 「读者，停一下」是口令，不是一个叫「停一下」的问题；「读者，休息一下」同理。
    if (addressed && (parseInterruptPhrase(addressed).matched || isRestPhrase(addressed))) {
      return planInterruptInput(addressed, direct, [], inPresentation)
    }
    const raised = addressed ?? handRaise(text)
    if (raised !== null) {
      if (inPresentation && addressed === null && raised !== '' && !looksLikeDocQuestion(raised)) return { action: 'ignore' }
      return plausibleDirectQuestion(raised) ? { action: 'send', text: raised } : { action: 'listen' }
    }
    return { action: direct && !inPresentation ? 'direct' : 'ignore' }
  }
  if (inPresentation && phrase.rest && !looksLikeDocQuestion(phrase.rest)) return { action: 'ignore' }
  return phrase.rest ? { action: 'send', text: phrase.rest } : { action: 'listen' }
}

/** 两次转写的正文必须对得上，才用流式结句找回精修漏掉的开头；不同译文不拼接。 */
function matchesMissingHead(short: string, full: string): boolean {
  const tail = normForEcho(short)
  const whole = normForEcho(full)
  return tail.length >= 4 && whole.length - tail.length <= 12 && whole.endsWith(tail)
}

export function preferDocQuestionTranscript(refined: string, streamed: string): string {
  return !refined.trim() || (looksLikeDocQuestion(streamed) && normForEcho(refined) !== normForEcho(streamed)
    && matchesMissingHead(refined, streamed)) ? streamed : refined
}

/** 精修可能漏掉独立口令、或漏掉口令与问题的前几个字。只用同段音频的识别输出补救。 */
export function preferInterruptTranscript(refined: string, streamed: string, names?: readonly string[]): string {
  if (!refined.trim()) return streamed
  if (isDocEndCommand(refined) || isDocEndCommand(streamed)) return isDocEndCommand(refined) ? refined : streamed
  if (names) {
    const a = planInterruptInput(refined, false, names, true)
    const b = planInterruptInput(streamed, false, names, true)
    if (b.action === 'send' && (a.action === 'ignore' || a.action === 'send')
      && matchesMissingHead(a.action === 'send' ? a.text : refined, b.text)) return streamed
  }
  if (planInterruptInput(refined, false).action !== 'ignore') return refined
  const mode = planInterruptInput(streamed, false).action
  return mode === 'listen' || mode === 'rest' ? streamed : refined
}

/** 独立固定词已在流式结句里确认时，不必为它再等整段精修；带正文或只有噪声的先正常精修。 */
export function isStandaloneInterrupt(text: string, names: readonly string[] = []): boolean {
  const addressed = handRaise(text, names, true) ?? text
  const parsed = parseInterruptPhrase(addressed.trim().replace(HAND_GREETING, ''))
  return parsed.matched && parsed.rest === ''
}

const normForEcho = (text: string): string => text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

/**
 * 这句口令是不是"念稿回声"：外放时麦克风把助理正在念的正文录了回来。
 *
 * 文档里恰好有"停一下"，念到那里时麦克风识别出"停一下"，会被当成真口令误停。
 * 单独口令要查口令核心；带提问时查完整内容，不能因为稿子里恰好也有「停一下」丢掉新问题。
 */
export function isNarrationEcho(text: string, narration: string, names: readonly string[] = []): boolean {
  const narr = normForEcho(narration)
  if (narr.length === 0) return false
  const trimmed = text.trim()
  if (isDocEndCommand(trimmed) && narr.includes(normForEcho(trimmed))) return true
  if (isRestPhrase(trimmed)) return narr.includes(normForEcho(trimmed.replace(INTERRUPT_FILLER, '')))
  // 稿子里写着"请问……"或角色的名字：整句都在稿子里才是回声，真人问的话对不上。
  if (handRaise(trimmed, names) !== null && narr.includes(normForEcho(trimmed))) return true
  const direct = matchInterrupt(trimmed)
  const stripped = trimmed.replace(INTERRUPT_FILLER, '')
  const phrase = direct ?? (stripped !== trimmed ? matchInterrupt(stripped) : null)
  if (phrase === null) return false
  const source = direct !== null ? trimmed : stripped
  const core = normForEcho(source)
  // 「停」不能因为正文提到「停车」「停止」就被吃掉；只有念的整句本身也是这个词才算回声。
  if (core.length === 1) return narr === core
  return core.length > 0 && narr.includes(core)
}

/** 只管理本地语音生命周期；不拥有模型或共享会话的取消权。 */
export class VoiceConversation {
  phase: VoicePhase = 'stopped'
  generation = 0
  bindingId = ''
  rounds = 0
  deadline = 0
  /** 连续静默到这一刻就结束整场对话；0 = 还没开始计时。 */
  idleDeadline = 0
  private turn: VoiceTurn | null = null
  private resultOk = false
  private played = false

  get active(): boolean { return this.phase !== 'stopped' }

  start(bindingId: string, voiceConversation: boolean, continuousVoice: boolean, now = Date.now()): boolean {
    if (this.active || !bindingId || !voiceConversation || !continuousVoice) return false
    this.generation++
    this.bindingId = bindingId
    this.rounds = 0
    this.deadline = now + CONTINUOUS_VOICE_LIMIT_MS
    this.phase = 'waiting'
    this.awaiting(now)
    return true
  }

  /**
   * 重新开始等用户开口：静默窗从这一刻起算。
   *
   * 开麦前调用（回复播完续听、外放插话接管）。放在这里而不是写在 `start()` 里，
   * 是因为麦克风真正打开的时刻可能比状态推进晚几百毫秒，静默窗必须按"开始听"计。
   */
  awaiting(now = Date.now()): void {
    if (!this.active) return
    this.idleDeadline = now + CONTINUOUS_IDLE_TIMEOUT_MS
  }

  valid(generation: number, bindingId: string, now = Date.now()): boolean {
    if (!this.active || this.generation !== generation || this.bindingId !== bindingId) return false
    if (now >= this.deadline) return false
    // 静默窗只在"等用户开口"时成立：生成与播放期间用户本来就不出声，拿它判有效
    // 会让稍长一点的回答播完当场就不算数（现场现象：说一句语音输入就关掉了）。
    return this.phase !== 'waiting' || now < this.idleDeadline
  }

  record(generation: number, bindingId: string, now = Date.now()): boolean {
    if (!this.valid(generation, bindingId, now) || this.phase !== 'waiting') return false
    this.phase = 'recording'
    return true
  }

  submit(now = Date.now()): VoiceTurn | null {
    if (!this.valid(this.generation, this.bindingId, now) || this.phase !== 'recording') return null
    this.rounds++
    this.turn = { bindingId: this.bindingId, generation: this.generation, roundId: `${this.generation}:${this.rounds}` }
    this.resultOk = false
    this.played = false
    this.phase = 'generating'
    return this.turn
  }

  private matches(turn: VoiceTurn, now: number): boolean {
    return this.valid(turn.generation, turn.bindingId, now) && this.turn?.roundId === turn.roundId
  }

  result(turn: VoiceTurn, ok: boolean, now = Date.now()): boolean {
    if (!this.matches(turn, now)) return false
    if (!ok) { this.stop(); return false }
    this.resultOk = true
    this.phase = 'playing'
    return this.advance(now)
  }

  complete(event: VoiceTurnCompletion, now = Date.now()): boolean {
    if (!this.matches(event, now)) return false
    if (event.outcome !== 'played') { this.stop(); return false }
    this.played = true
    return this.advance(now)
  }

  /**
   * 朗读结束（界面从"正在出声"变成"不出声"）。
   *
   * 与 {@link complete} 等价，但驱动源是播放状态而不是回执：回执可能迟到或丢失，
   * 而用户听到的"它说完了"就是这一刻。两处都调用是幂等的 —— 先到的那次推进，
   * 后到的那次因为 turn 已清空而什么都不做。
   */
  finishPlaying(now = Date.now()): boolean {
    if (this.phase !== 'playing') return false
    this.played = true
    return this.advance(now)
  }

  private advance(now: number): boolean {
    if (!this.resultOk || !this.played) return false
    this.turn = null
    if (this.rounds >= CONTINUOUS_VOICE_MAX_ROUNDS || now >= this.deadline) { this.stop(); return false }
    // 静默计时从"回复说完"这一刻重新起算：用户接着问就继续，静默满 10 秒才收摊。
    this.awaiting(now)
    this.phase = 'waiting'
    return true
  }

  stop(): void {
    // 必须先失效代号，调用方之后才停麦克风和播报。
    this.generation++
    this.phase = 'stopped'
    this.turn = null
    this.idleDeadline = 0
  }

  /**
   * 外放插话（M1-05）：用户在回答生成 / 播放期间开口了。本轮作废（之后到达的 result / complete
   * 因为对不上 roundId 一律被忽略），直接回到"等着听"，让调用方马上按续听开麦 —— 插话本身就是下一轮。
   * 代号不变：这仍是同一场连续对话，上限与墙钟截止照旧。只在 generating / playing 时成立。
   */
  interruptForBargeIn(now = Date.now()): boolean {
    if (!this.valid(this.generation, this.bindingId, now)) return false
    if (this.phase !== 'generating' && this.phase !== 'playing') return false
    this.turn = null
    this.phase = 'waiting'
    return true
  }
}
