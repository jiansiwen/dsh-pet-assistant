import type { PresentationQaSpoken } from '../shared/presentation-qa.ts'

interface TextRange { readonly start: number; readonly end: number }
export interface QaPosition { readonly receipt: PresentationQaSpoken; readonly range: TextRange }

// 仅忽略朗读会清掉的强调标记与空白；不猜测 TTS 改写后的句子。
const quietMarkup = (text: string): string => text.replace(/\s+|\*\*|__/gu, '')

/** 用实际播出的文本作锚；重复的句子只在能沿已确认的相邻句序继续时定位。 */
export function locateQaPosition(answer: string, receipt: PresentationQaSpoken, previous: QaPosition | null): QaPosition | null {
  const spoken = quietMarkup(receipt.text)
  if (!spoken || !Number.isSafeInteger(receipt.index) || receipt.index < 0) return null
  // 问答朗读略过引用块；标记不能误落到和口语恰好相同的引用。用空格保留原文偏移。
  const readable = answer.replace(/^[ \t]*>[^\r\n]*/gmu, line => ' '.repeat(line.length))
  const prior = previous?.receipt.turnId === receipt.turnId
    && quietMarkup(readable.slice(previous.range.start, previous.range.end)) === quietMarkup(previous.receipt.text) ? previous : null
  if (prior && receipt.index < prior.receipt.index) return null
  if (prior && receipt.index === prior.receipt.index && receipt.text === prior.receipt.text) return prior
  const first = prior && receipt.index > prior.receipt.index ? prior.range.end : 0
  const offsets: number[] = []
  const searchable = readable.slice(first).replace(/\s+|\*\*|__|([\s\S])/g, (_match, letter: string | undefined, at: number) => {
    if (letter === undefined) return ''
    offsets.push(first + at)
    return letter
  })
  const start = searchable.indexOf(spoken)
  if (start === -1) return null
  // ponytail: 不重跑流式清洗与分句。原文匹配不唯一或还有变体时，界面另显真实朗读句。
  const adjacent = prior ? receipt.index === prior.receipt.index + 1 : receipt.index === 0
  if (searchable.indexOf(spoken, start + 1) !== -1 && (!adjacent || start !== 0)) return null
  return { receipt, range: { start: offsets[start], end: offsets[start + spoken.length - 1] + 1 } }
}
