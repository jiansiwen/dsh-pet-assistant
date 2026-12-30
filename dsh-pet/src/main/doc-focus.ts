/**
 * 讲到哪句，亮幻灯片上的哪一块。
 *
 * 位置来自 PPT 文件本身（每块文字、每张图片的坐标），不让模型猜：指错地方比不指更糟。
 * 对不上就返回 null，画面上什么都不框。
 */

/** 左、上、宽、高，按整页的比例（0–1）。 */
export type FocusBox = readonly [x: number, y: number, width: number, height: number]
export interface FocusRegion {
  /** 这一块上的字；图片为空串。 */
  readonly text: string
  readonly box: FocusBox
}

/** 框得太大就等于没框。 */
const MAX_AREA = 0.6
/** 句子只念了某块文字的一部分时，至少要连着对上这么多字。 */
const MIN_OVERLAP = 6

const normalize = (text: string): string => text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

function longestShared(a: string, b: string): number {
  let best = 0
  let previous = new Uint16Array(b.length + 1)
  for (let i = 1; i <= a.length; i++) {
    const row = new Uint16Array(b.length + 1)
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue
      row[j] = previous[j - 1]! + 1
      best = Math.max(best, row[j]!)
    }
    previous = row
  }
  return best
}

function union(boxes: readonly FocusBox[]): FocusBox | null {
  if (boxes.length === 0) return null
  if (boxes.length === 1) return boxes[0]![2] * boxes[0]![3] > MAX_AREA ? null : boxes[0]!
  const x = Math.min(...boxes.map(box => box[0]))
  const y = Math.min(...boxes.map(box => box[1]))
  const box: FocusBox = [x, y, Math.max(...boxes.map(item => item[0] + item[2])) - x, Math.max(...boxes.map(item => item[1] + item[3])) - y]
  return box[2] * box[3] > MAX_AREA ? null : box
}

/** `script` 是这一段的图片讲稿：讲稿里没提到页面文字的句子，讲的就是图片本身。 */
export function focusBox(sentence: string, regions: readonly FocusRegion[], script = ''): FocusBox | null {
  // 念稿时序号并进了后一句（"1，真实痛点"），画面上它们是两块。
  const said = normalize(sentence.replace(/^\d{1,2}[，,]/u, ''))
  if (said === '') return null
  const texts = regions.map(region => ({ box: region.box, text: normalize(region.text) })).filter(region => /\D/u.test(region.text))
  // 整句就在某一块里：只框那一块，取字最少的（"声纹验证"是小标题，不是提到它的那段话）。
  const holders = texts.filter(({ text }) => said.length >= 3 ? text.includes(said) : text === said)
  if (holders.length > 0) return holders.reduce((best, item) => item.text.length < best.text.length ? item : best).box
  // 整块文字都被念到了：合并的短句、讲稿里点到的名字，可能一次提到好几块。
  const whole = texts.filter(({ text }) => text.length >= 3 ? said.includes(text) : text.length === 2 && said.startsWith(text))
  const scored = texts.map(region => ({ ...region, shared: longestShared(said, region.text) }))
  const best = scored.reduce<(typeof scored)[number] | null>((top, item) => top === null || item.shared > top.shared ? item : top, null)
  const partial = best !== null && best.shared >= Math.max(MIN_OVERLAP, Math.min(said.length, best.text.length) / 2) ? best : null
  const found = partial !== null && !whole.some(item => item.text === partial.text) ? [...whole, partial] : whole
  if (found.length > 0) return union(found.map(item => item.box)) ?? partial?.box ?? found[0]!.box

  const pictures = regions.filter(region => region.text === '').map(region => region.box)
  if (/^(?:这段是图片|大家先看一下这张图)/u.test(sentence)) return union(pictures)
  return pictures.length === 1 && normalize(script).includes(said) ? pictures[0]! : null
}
