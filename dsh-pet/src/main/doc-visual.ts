/**
 * 讲解里"不能照念"的东西：图片、画出来的图示、代码、公式。
 *
 * 照念正文、把这些单独拎出来，是这一层唯一的职责：
 * - 解析器（Markdown / PPT / Word / PDF）只负责认出它们，记进 `OutlineSection.visuals`；
 * - 备课（doc-scripts.ts）给它们写口语讲稿；
 * - `docSpeechPlan` 决定这一段最终念什么、停多久。
 *
 * 纯逻辑，不碰磁盘与 electron。
 */

export type VisualKind = 'image' | 'diagram' | 'code' | 'formula'

export interface SectionVisual {
  readonly kind: VisualKind
  /** 图注或替代文字。 */
  readonly caption?: string
  /** 代码、公式、mermaid 的原文；备课时给模型看，绝不照念。 */
  readonly source?: string
  /** 图片在哪：Markdown 是文档里写的相对路径，Office 是压缩包内的条目名。 */
  readonly asset?: string
  /**
   * 整页用形状画出来的图（PPT）。字都在正文里，看不了图时照念正文即可，不必说"我跳过"；
   * 有讲稿时用讲稿替换正文，免得把框里的字挨个报一遍。
   */
  readonly layout?: true
}

/** 写好的讲稿，以及它讲到了哪几类内容。没讲到的那几类仍按"我跳过"处理。 */
export interface VisualScript {
  readonly text: string
  readonly covers: readonly VisualKind[]
}

/** none = 没有讲稿（模型看不了图、生成失败）；pending = 正在写。 */
export type VisualState =
  | { readonly state: 'ready'; readonly script: VisualScript }
  | { readonly state: 'pending' }
  | { readonly state: 'none' }

export const NO_SCRIPT: VisualState = { state: 'none' }

const KIND_LABEL: Record<VisualKind, string> = { image: '图片', diagram: '图示', code: '代码', formula: '公式' }

function labelsOf(visuals: readonly SectionVisual[]): string {
  return [...new Set(visuals.map(visual => KIND_LABEL[visual.kind]))].join('和')
}

/** 没有讲稿时的原话：说明跳过了什么，请大家自己看。 */
export function skipLine(visuals: readonly SectionVisual[]): string {
  // 含图片时不说"需要的话你问我"：走到这里多半是模型看不了图，问了也答不上。
  const canAsk = visuals.every(visual => visual.kind !== 'image')
  return `这段是${labelsOf(visuals)}，我跳过，请大家看屏幕自行看一下${canAsk ? '，需要的话你问我' : ''}。`
}

/** 讲稿还在写：先把目光带过去，不说"跳过"。 */
export function pendingLine(visuals: readonly SectionVisual[]): string {
  const first = visuals[0]
  const what = first.kind === 'code' ? '这段代码' : first.kind === 'formula' ? '这个公式' : '这张图'
  const caption = first.caption?.trim()
  return `大家先看一下${what}${caption ? `，${caption.replace(/[。.！!？?]+$/u, '')}` : ''}。`
}

const CJK = /[\u3400-\u9fff]/u
const KEYWORD = /^(?:import|export|const|let|var|function|class|def|public|private|protected|static|return|if|else|for|while|switch|try|catch|throw|await|async|package|using|SELECT|INSERT|UPDATE|DELETE|CREATE)\b.*[(){};=*]/u
const OPERATOR = /=>|===|!==|&&|\|\||<\/\w+>/u
const BRACES = /^[{}()[\];,\s]+$/u

function isStrongCode(line: string): boolean {
  const bare = line.trim()
  if (bare === '' || /^https?:/iu.test(bare)) return false
  // 字符串与注释里可以有中文，判据只看剩下的代码骨架。
  const bones = bare.replace(/(["'`])(?:\\.|(?!\1).)*\1/gu, '""').replace(/\/\/.*$|\/\*.*?\*\//u, '').trim()
  if (bones === '' || CJK.test(bones)) return false
  return KEYWORD.test(bones) || OPERATOR.test(bones) || /[\w)\]"]\s*[;{]$/u.test(bones) && /[=(.]/u.test(bones)
}

/**
 * 把代码行从正文里分出来。
 *
 * PPT / Word / PDF 没有代码围栏，只能看长相；宁可漏判也不误判 —— 误判会让一句正经话不被念出来。
 * 单独成行的括号只有挨着代码时才算代码。
 */
export function splitCode(text: string): { readonly prose: string; readonly code: string } {
  const lines = text.split('\n')
  const code = lines.map(isStrongCode)
  if (!code.includes(true)) return { prose: text, code: '' }
  const loose = (index: number): boolean => lines[index] !== undefined && lines[index].trim() !== '' && BRACES.test(lines[index])
  for (let index = 1; index < lines.length; index++) if (code[index - 1] && loose(index)) code[index] = true
  for (let index = lines.length - 2; index >= 0; index--) if (code[index + 1] && loose(index)) code[index] = true
  return {
    prose: lines.filter((_, index) => !code[index]).join('\n').trim(),
    code: lines.filter((_, index) => code[index]).join('\n').trim(),
  }
}

/** 正文里的公式：块级整段拿掉；行内只有字母数字的去掉 `$` 照念，复杂的说"这个公式"。 */
export function splitFormula(text: string): { readonly prose: string; readonly formula: string } {
  const found: string[] = []
  const prose = text
    .replace(/\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]/gu, (_whole, dollars?: string, brackets?: string) => {
      found.push((dollars ?? brackets ?? '').trim())
      return ' '
    })
    .replace(/\$(?!\d)([^$\n]+)\$/gu, (_whole, body: string) => {
      if (/^[\w\s]+$/u.test(body)) return body
      found.push(body.trim())
      return '这个公式'
    })
  return { prose: prose.split('\n').map(line => line.trim()).filter(Boolean).join('\n'), formula: found.join('\n') }
}

/** 封面上的图是装饰，不值得停下来讲；字很少的第一页就当封面。 */
export function isCover(index: number, total: number, text: string): boolean {
  return index === 0 && total > 1 && text.length < 150
}
