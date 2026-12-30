/**
 * Office 2007+ 文档（docx / pptx）的本地结构提取。
 *
 * 只读 ZIP 容器里的 XML，不执行宏、不打开 Office、不访问网络。旧版二进制 .doc/.ppt
 * 不在支持范围；加密文档或损坏容器返回可读错误。
 */
import JSZip from 'jszip'
import type { OutlineSection, ParseResult } from './document.ts'
import type { FocusRegion } from './doc-focus.ts'
import { isCover, splitCode, type SectionVisual } from './doc-visual.ts'

const MAX_OFFICE_CHARS = 200_000
const MAX_VISUAL_SOURCE = 6000

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

function stemOf(name: string): string {
  const extension = extensionOf(name)
  return extension === '' ? name : name.slice(0, name.length - extension.length)
}

function decodeXml(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_whole, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()]
    const code = entity[1]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _whole
  })
}

function headingLevel(style: string | null): number {
  if (!style) return 0
  if (/^title$/i.test(style)) return 1
  const named = /^heading\s*([1-6])$/i.exec(style)
  if (named) return Number(named[1])
  const numeric = /^([1-6])$/.exec(style)
  return numeric ? Number(numeric[1]) : 0
}

interface Draft {
  heading: string | null
  level: number
  text: string
  prepText?: string
  pageNumber?: number
  spoken?: string
  visuals?: readonly SectionVisual[]
  regions?: readonly FocusRegion[]
}

function buildOutline(title: string, sections: readonly Draft[]): ParseResult {
  const result: OutlineSection[] = []
  let charCount = 0
  let truncated = false
  for (const section of sections) {
    let text = section.text.trim()
    if (!text && section.heading === null && !section.visuals?.length) continue
    if (charCount + text.length > MAX_OFFICE_CHARS) {
      text = text.slice(0, Math.max(0, MAX_OFFICE_CHARS - charCount))
      truncated = true
    }
    charCount += text.length
    result.push({ index: result.length, heading: section.heading, level: section.level, text,
      hasCode: section.visuals?.some(visual => visual.kind === 'code') === true,
      ...(section.pageNumber !== undefined ? { pageNumber: section.pageNumber } : {}),
      ...(section.spoken !== undefined && !truncated ? { spoken: section.spoken } : {}),
      ...(section.prepText !== undefined && !truncated ? { prepText: section.prepText } : {}),
      ...(section.visuals?.length ? { visuals: section.visuals } : {}),
      ...(section.regions?.length ? { regions: section.regions } : {}) })
    if (truncated) break
  }
  if (result.length === 0) return { kind: 'empty' }
  return { kind: 'outline', outline: { title, sections: result, charCount,
    estMinutes: Math.max(1, Math.ceil(charCount / 320)), truncated } }
}

/** 部件的关系表：关系号 → 压缩包内路径。外链目标不要。 */
async function relations(zip: JSZip, part: string): Promise<Map<string, { target: string; type: string }>> {
  const slash = part.lastIndexOf('/')
  const folder = part.slice(0, slash)
  const xml = await zip.file(`${folder}/_rels/${part.slice(slash + 1)}.rels`)?.async('string') ?? ''
  const found = new Map<string, { target: string; type: string }>()
  for (const [tag] of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const attribute = (name: string): string => decodeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? '')
    if (attribute('TargetMode') === 'External') continue
    const raw = attribute('Target')
    const parts: string[] = []
    for (const piece of (raw.startsWith('/') ? raw.slice(1) : `${folder}/${raw}`).split('/')) {
      if (piece === '..') parts.pop()
      else if (piece !== '.' && piece !== '') parts.push(piece)
    }
    found.set(attribute('Id'), { target: parts.join('/'), type: attribute('Type').split('/').at(-1) ?? '' })
  }
  return found
}

// ── Word ────────────────────────────────────────────────────────────────

/** 小图标不算图：至少 1.5 英寸宽、1 英寸高（914400 EMU = 1 英寸）。 */
function isLargePicture(drawing: string): boolean {
  const extent = /<wp:extent\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(drawing)
  return extent === null || (Number(extent[1]) >= 1_371_600 && Number(extent[2]) >= 914_400)
}

async function docxOutline(fileName: string, zip: JSZip, xml: string): Promise<ParseResult> {
  const rels = await relations(zip, 'word/document.xml')
  const sections: Draft[] = []
  let current: { heading: string | null; level: number; text: string[]; visuals: SectionVisual[] } = { heading: null, level: 0, text: [], visuals: [] }
  const flush = (): void => {
    const text = current.text.join('\n').trim()
    if (!text && current.heading === null && current.visuals.length === 0) return
    const { prose, code } = splitCode(text)
    const visuals: SectionVisual[] = [...current.visuals, ...(code ? [{ kind: 'code' as const, source: code.slice(0, MAX_VISUAL_SOURCE) }] : [])]
    sections.push({ heading: current.heading, level: current.level, text, visuals, ...(code ? { spoken: prose } : {}) })
  }
  for (const paragraph of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const inner = paragraph[1]
    const style = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(inner)?.[1] ?? null
    const texts = [...inner.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(match => decodeXml(match[1]))
    const hasBreak = /<w:br\b/.test(inner)
    const text = `${texts.join('')}${hasBreak ? '\n' : ''}`.trim()
    const level = headingLevel(style)
    if (level > 0) {
      flush()
      current = { heading: text || null, level, text: [], visuals: [] }
    } else if (text) {
      current.text.push(text)
    }
    for (const [drawing] of inner.matchAll(/<w:drawing\b[\s\S]*?<\/w:drawing>/g)) {
      const asset = rels.get(/<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(drawing)?.[1] ?? '')?.target
      if (asset && isLargePicture(drawing)) current.visuals.push({ kind: 'image', asset })
    }
  }
  flush()
  const firstTitle = sections.find(section => section.level === 1)?.heading ?? null
  return buildOutline(firstTitle ?? stemOf(fileName), sections)
}

// ── PowerPoint ──────────────────────────────────────────────────────────

interface Box { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
interface Shape {
  readonly tag: string
  readonly xml: string
  readonly box: Box | null
  readonly lines: readonly string[]
}
interface Frame { readonly sx: number; readonly sy: number; readonly dx: number; readonly dy: number }

const right = (box: Box): number => box.x + box.w
const bottom = (box: Box): number => box.y + box.h
const inside = (inner: Box, outer: Box): boolean =>
  inner.x >= outer.x && inner.y >= outer.y && right(inner) <= right(outer) && bottom(inner) <= bottom(outer)

function paragraphsOf(xml: string): string[] {
  return [...xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)]
    // 很多人用"把空方框涂成深色"当打勾，文字里还是空方框；换成打了勾的，讲和答才不会弄反。
    .map(paragraph => paragraph[1].replace(/(<a:highlight>(?:(?!<\/a:r>)[\s\S])*?<a:t>)[□☐](\s*<\/a:t>)/g, '$1☑$2'))
    .map(inner => [...inner.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(match => decodeXml(match[1])).join('').trim())
    .filter(Boolean)
}

/** 表格一行念成一句，格子之间用逗号。 */
function linesOf(tag: string, xml: string): string[] {
  if (tag !== 'graphicFrame') return paragraphsOf(xml)
  return [...xml.matchAll(/<a:tr\b[\s\S]*?<\/a:tr>/g)]
    .map(([row]) => [...row.matchAll(/<a:tc\b[\s\S]*?<\/a:tc>/g)].map(([cell]) => paragraphsOf(cell).join(' ')).filter(Boolean).join('，'))
    .filter(Boolean)
}

function boxOf(xml: string, frame: Frame): Box | null {
  const found = /<(?:a|p):xfrm\b[^>]*>\s*<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>\s*<a:ext\s+cx="(\d+)"\s+cy="(\d+)"/.exec(xml)
  if (found === null) return null
  const [x, y, w, h] = found.slice(1).map(Number)
  return { x: x * frame.sx + frame.dx, y: y * frame.sy + frame.dy, w: w * frame.sx, h: h * frame.sy }
}

/** 顺着叠放次序列出一页上的形状，组合里的坐标换算到整页。 */
function shapesOf(xml: string): Shape[] {
  const shapes: Shape[] = []
  const frames: Frame[] = [{ sx: 1, sy: 1, dx: 0, dy: 0 }]
  for (const token of xml.matchAll(/<p:grpSp>\s*([\s\S]*?<p:grpSpPr\b(?:[^>]*\/>|[\s\S]*?<\/p:grpSpPr>))|<\/p:grpSp>|<p:(sp|pic|cxnSp|graphicFrame)\b[^>]*>[\s\S]*?<\/p:\2>/g)) {
    const frame = frames.at(-1)!
    if (token[0] === '</p:grpSp>') { if (frames.length > 1) frames.pop(); continue }
    if (token[2] === undefined) {
      const outer = boxOf(token[1], frame)
      const child = /<a:chOff\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>\s*<a:chExt\s+cx="(\d+)"\s+cy="(\d+)"/.exec(token[1])?.slice(1).map(Number)
      const sx = outer && child?.[2] ? outer.w / child[2] : frame.sx
      const sy = outer && child?.[3] ? outer.h / child[3] : frame.sy
      frames.push(outer && child ? { sx, sy, dx: outer.x - child[0] * sx, dy: outer.y - child[1] * sy } : frame)
      continue
    }
    if (/<p:cNvPr\b[^>]*\bhidden="(?:1|true)"/.test(token[0]) || /<p:ph\b[^>]*type="(?:sldNum|dt|ftr)"/.test(token[0])) continue
    shapes.push({ tag: token[2], xml: token[0], box: boxOf(token[0], frame), lines: linesOf(token[2], token[0]) })
  }
  return shapes
}

interface Cut { readonly gap: number; readonly at: number }

/** 沿一个方向投影，列出所有空隙；`at` 是空隙之后那一侧的起点。 */
function gapsOf(shapes: readonly Shape[], from: (box: Box) => number, to: (box: Box) => number): Cut[] {
  const sorted = [...shapes].sort((a, b) => from(a.box!) - from(b.box!))
  const gaps: Cut[] = []
  let edge = to(sorted[0].box!)
  for (const shape of sorted.slice(1)) {
    const start = from(shape.box!)
    if (start > edge) gaps.push({ gap: start - edge, at: start })
    edge = Math.max(edge, to(shape.box!))
  }
  return gaps
}
const widest = (gaps: readonly Cut[]): Cut => gaps.reduce((best, item) => item.gap > best.gap ? item : best, { gap: 0, at: 0 })
const rowGaps = (shapes: readonly Shape[]): Cut[] => gapsOf(shapes, box => box.y, bottom)
const columnGaps = (shapes: readonly Shape[]): Cut[] => gapsOf(shapes, box => box.x, right)

/**
 * 按人看幻灯片的顺序排文字。
 *
 * XML 里是叠放次序：三栏卡片常常是三个标题连着、再三段正文连着，照念就是乱的。
 * 做法是反复沿最宽的空隙切开：横着的空隙先上后下，竖着的空隙先左后右。
 */
function readingOrder(shapes: readonly Shape[]): readonly Shape[] {
  if (shapes.length < 2 || shapes.some(shape => shape.box === null)) return shapes
  const rows = rowGaps(shapes)
  // 上下两排若是同一组卡片的标题和正文（合起来仍有差不多宽的竖缝，且两排都跨在缝两边），不能从中间横切。
  const splitsCards = (row: Cut, index: number): boolean => {
    const top = index === 0 ? -Infinity : rows[index - 1].at
    const end = rows[index + 1]?.at ?? Infinity
    const above = shapes.filter(shape => shape.box!.y >= top && shape.box!.y < row.at)
    const below = shapes.filter(shape => shape.box!.y >= row.at && shape.box!.y < end)
    const both = (list: readonly Shape[], at: number): boolean => list.some(shape => shape.box!.x < at) && list.some(shape => shape.box!.x >= at)
    return columnGaps([...above, ...below]).some(column => column.gap >= row.gap * 0.6 && both(above, column.at) && both(below, column.at))
  }
  const vertical = widest(rows.filter((row, index) => !splitsCards(row, index)))
  const horizontal = widest(columnGaps(shapes))
  if (vertical.gap === 0 && horizontal.gap === 0) {
    const middle = (shape: Shape): number => shape.box!.y + shape.box!.h / 2
    const line = Math.min(...shapes.map(shape => shape.box!.h)) / 2
    return [...shapes].sort((a, b) => Math.abs(middle(a) - middle(b)) > line ? middle(a) - middle(b) : a.box!.x - b.box!.x)
  }
  const byRow = vertical.gap >= horizontal.gap
  const start = (shape: Shape): number => byRow ? shape.box!.y : shape.box!.x
  const at = byRow ? vertical.at : horizontal.at
  return [...readingOrder(shapes.filter(shape => start(shape) < at)), ...readingOrder(shapes.filter(shape => start(shape) >= at))]
}

const fontSize = (shape: Shape): number => Math.max(0, ...[...shape.xml.matchAll(/\bsz="(\d+)"/g)].map(match => Number(match[1])))

/** 标题：标题占位符优先；没有就取上半页字号最大的那一块；都看不出来才用第一块。 */
function titleOf(shapes: readonly Shape[], height: number): Shape | undefined {
  const marked = shapes.find(shape => /<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(shape.xml))
  if (marked) return marked
  const upper = shapes.filter(shape => shape.box !== null && shape.box.y < height * 0.45 && fontSize(shape) > 0)
  return upper.reduce<Shape | undefined>((best, shape) => best === undefined || fontSize(shape) > fontSize(best) ? shape : best, undefined) ?? shapes[0]
}

/** 选择题只念选中的；一行里几个框全空就都不念，否则没选的会被当成事实讲出去。单个空框多半是项目符号。 */
function chosenOptions(line: string, pageHasTick: boolean): string {
  const [lead, ...options] = line.split(/(?=[□☐☑■])/u)
  if (!/[□☐☑■]/u.test(line) || (!pageHasTick && line.match(/[□☐]/gu)?.length === 1)) return line
  const first = /^[□☐☑■]/u.test(lead) ? [lead, ...options] : options
  const chosen = first.filter(option => /^[☑■]/u.test(option)).map(option => option.trim())
  return [first === options ? lead.trim() : '', chosen.join('，')].filter(Boolean).join('，')
}

/** 幻灯片上的短语没有标点，念出来会连成一片；补上停顿，去掉项目符号和念不了的网址。 */
function spokenLines(lines: readonly string[]): string {
  const pageHasTick = lines.some(line => line.includes('☑'))
  return lines
    // 全大写英文的眉题（MODULE 01 · OVERVIEW、VOICE OUTPUT）是版式，不是要讲的话；四个字母以内的多半是缩写，照念。
    .filter(line => !(line.includes('·') ? /^[A-Z0-9 ·&\-/]+$/u : /^[A-Z][A-Z ]{4,}$/u).test(line))
    .map(line => chosenOptions(line, pageHasTick))
    .map(line => line.replace(/https?:\/\/[^\s\u3400-\u9fff]+/giu, '屏幕上的地址').replace(/^[·•▪●\-\s]+/u, '').replace(/[〔〕□■☐☑]|_{2,}/gu, '')
      .replace(/\s+\/\s+/gu, '、').replace(/\s+·\s+/gu, '，').replace(/([，、。：；])\s+/gu, '$1').trim())
    .filter(Boolean)
    // 单独成行的序号并到后一句："1"、"真实痛点" 念成"1，真实痛点"。
    .reduce<string[]>((merged, line) => {
      const previous = merged.at(-1)
      if (previous !== undefined && /^0?\d{1,2}$/u.test(previous)) merged[merged.length - 1] = `${Number(previous)}，${line}`
      else merged.push(line)
      return merged
    }, [])
    .map(line => /[。！？!?；;：:，,、…]["”』」]?$/u.test(line) ? line : `${line}。`)
    .join('\n')
}

/**
 * 观众看不见的字：压在图片底下的，以及垫底色块被删掉后剩下的白字（模板残留常见）。
 *
 * 白字只在页面多数文字不是"无底白字"时才算看不见 —— 深色底的幻灯片整页都是白字。
 */
function visibleTexts(shapes: readonly Shape[]): Shape[] {
  /** 形状自己的底色；null = 没有底。拿不准颜色的（渐变、主题色、图片）给空串，一律当看得见。 */
  const fillOf = (shape: Shape): string | null => {
    if (shape.tag === 'cxnSp') return null
    if (shape.tag !== 'sp') return ''
    const properties = (/<p:spPr\b[\s\S]*?<\/p:spPr>/.exec(shape.xml)?.[0] ?? '').replace(/<a:ln\b[\s\S]*?<\/a:ln>/g, '')
    if (/<a:noFill\b/.test(properties)) return null
    if (/<a:(?:grad|blip|patt)Fill\b/.test(properties)) return ''
    if (/<a:solidFill\b/.test(properties)) return /<a:srgbClr val="(\w{6})"/.exec(properties)?.[1] ?? ''
    return /<p:style>/.test(shape.xml) ? '' : null
  }
  const nearWhite = (fill: string | null): boolean => fill === null
    || (fill !== '' && [0, 2, 4].every(start => Number.parseInt(fill.slice(start, start + 2), 16) >= 0xe8))
  const texts = shapes.map((shape, order) => ({ shape, order })).filter(({ shape, order }) => shape.lines.length > 0
    && !(shape.box && shapes.slice(order + 1).some(cover => cover.tag === 'pic' && cover.box !== null && inside(shape.box!, cover.box))))
  const bareWhite = ({ shape, order }: { shape: Shape; order: number }): boolean => {
    const colors = [...shape.xml.matchAll(/<a:rPr\b[\s\S]*?(?:<\/a:rPr>|\/>)/g)].map(([run]) => /<a:srgbClr val="(\w{6})"/.exec(run)?.[1]?.toUpperCase())
    if (!shape.box || !nearWhite(fillOf(shape)) || colors.length === 0 || colors.some(color => color !== 'FFFFFF')) return false
    const center: Box = { x: shape.box.x + shape.box.w / 2, y: shape.box.y + shape.box.h / 2, w: 0, h: 0 }
    const under = shapes.slice(0, order).reverse().find(item => item.box !== null && fillOf(item) !== null && inside(center, item.box))
    return under === undefined || nearWhite(fillOf(under))
  }
  const hidden = texts.filter(bareWhite)
  return texts.filter(item => hidden.length * 2 >= texts.length || !hidden.includes(item)).map(item => item.shape)
}

interface Slide { readonly pageNumber: number; readonly xml: string; readonly notes: string; readonly assetOf: (id: string) => string | undefined }

/** 能在画面上框出来的块：看得见的文字，加上够大的图。 */
function regionsOf(texts: readonly Shape[], pictures: readonly Shape[], size: { width: number; height: number }): FocusRegion[] {
  return [...texts.map(shape => ({ shape, text: shape.lines.join('\n') })), ...pictures.map(shape => ({ shape, text: '' }))].flatMap(({ shape, text }) => {
    if (shape.box === null) return []
    const x = Math.max(0, shape.box.x / size.width), y = Math.max(0, shape.box.y / size.height)
    const width = Math.min(1, right(shape.box) / size.width) - x, height = Math.min(1, bottom(shape.box) / size.height) - y
    return width > 0 && height > 0 ? [{ text, box: [x, y, width, height] as const }] : []
  })
}

function slideSection(slide: Slide, size: { width: number; height: number }, index: number, total: number): Draft {
  const shapes = shapesOf(slide.xml)
  const area = size.width * size.height
  const pictures = shapes.filter(shape => shape.tag === 'pic' && shape.box !== null)
  const texts = visibleTexts(shapes)
  const title = titleOf(texts, size.height)
  const ordered = readingOrder(texts.filter(shape => shape !== title))
  // 少数生成器把段落直接放在画布上，没有形状可排：退回按出现次序。
  const loose = shapes.length === 0 ? paragraphsOf(slide.xml) : []
  const heading = (title?.lines.join(' ') ?? loose[0] ?? `第 ${slide.pageNumber} 页`).slice(0, 200)
  const lines = shapes.length === 0 ? loose.slice(1) : ordered.flatMap(shape => shape.lines)
  const text = lines.join('\n')
  const prepText = [...(title?.lines ?? loose.slice(0, 1)), ...lines, ...(slide.notes ? [`讲者备注：${slide.notes}`] : [])].join('\n')
  // 太小是图标，铺满整页是底图。
  const figures = pictures.filter(picture => {
    const share = picture.box!.w * picture.box!.h / area
    return share >= 0.04 && share <= 0.9
  })
  const regions = regionsOf(texts, figures, size)
  // 演讲者自己写了备注，那就是他要说的话：照念，页面上的图和代码都不再另讲。
  if (slide.notes) return { heading, level: 1, text, prepText, pageNumber: slide.pageNumber, spoken: slide.notes, regions }

  const { prose, code } = splitCode(text)
  const visuals: SectionVisual[] = []
  if (!isCover(index, total, text)) {
    for (const picture of figures) {
      const asset = slide.assetOf(/<a:blip\b[^>]*\br:embed="([^"]+)"/.exec(picture.xml)?.[1] ?? '')
      visuals.push({ kind: 'image', ...(asset ? { asset } : {}) })
    }
    const connectors = shapes.filter(shape => shape.tag === 'cxnSp' && shape.box !== null)
    const arrows = connectors.filter(shape => /<a:(?:head|tail)End\b[^>]*type="(?!none")\w+"/.test(shape.xml))
    const short = connectors.filter(shape => shape.box!.w < size.width / 2 && shape.box!.h < size.height / 2)
    if (arrows.length >= 2 || short.length >= 4) visuals.push({ kind: 'diagram', layout: true })
  }
  if (code) visuals.push({ kind: 'code', source: code.slice(0, MAX_VISUAL_SOURCE) })
  const spoken = spokenLines([...(title || loose.length > 0 ? [heading] : []), ...prose.split('\n')])
  return { heading, level: 1, text, prepText, pageNumber: slide.pageNumber, spoken, visuals, regions }
}

function slideNumber(name: string): number | null {
  const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name)
  return match ? Number(match[1]) : null
}

/** 放映顺序在 presentation.xml 里，和文件名编号不一定一致；读不到才按编号。 */
async function slideParts(zip: JSZip): Promise<Array<{ name: string; pageNumber: number }>> {
  const xml = await zip.file('ppt/presentation.xml')?.async('string') ?? ''
  const rels = await relations(zip, 'ppt/presentation.xml')
  const listed = [...xml.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)].map(match => rels.get(match[1])?.target ?? '')
  if (listed.length > 0 && listed.every(name => zip.file(name))) return listed.map((name, index) => ({ name, pageNumber: index + 1 }))
  return Object.keys(zip.files)
    .map(name => ({ name, pageNumber: slideNumber(name) }))
    .filter((item): item is { name: string; pageNumber: number } => item.pageNumber !== null)
    .sort((a, b) => a.pageNumber - b.pageNumber)
}

async function pptxOutline(fileName: string, zip: JSZip): Promise<ParseResult> {
  const parts = await slideParts(zip)
  if (parts.length === 0) throw new Error('pptx 里没有找到幻灯片，可能不是 PowerPoint 文档或已加密')
  const declared = /<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/.exec(await zip.file('ppt/presentation.xml')?.async('string') ?? '')
  const size = { width: Number(declared?.[1] ?? 12_192_000), height: Number(declared?.[2] ?? 6_858_000) }
  const sections: Draft[] = []
  for (const [index, part] of parts.entries()) {
    const rels = await relations(zip, part.name)
    const notesPart = [...rels.values()].find(item => item.type === 'notesSlide')?.target
    const notesXml = notesPart ? await zip.file(notesPart)?.async('string') ?? '' : ''
    // 备注页里还有页眉日期和页码，只认正文占位符。
    const notes = shapesOf(notesXml).filter(shape => /<p:ph\b[^>]*type="body"/.test(shape.xml)).flatMap(shape => shape.lines).join('\n').trim()
    sections.push(slideSection({ pageNumber: part.pageNumber, xml: await zip.file(part.name)!.async('string'), notes,
      assetOf: id => rels.get(id)?.target }, size, index, parts.length))
  }
  return buildOutline(stemOf(fileName), sections)
}

async function openZip(bytes: Uint8Array): Promise<JSZip> {
  try { return await JSZip.loadAsync(bytes) } catch { throw new Error('Office 文件不是有效的 ZIP 容器，可能已损坏或加密') }
}

export async function parseOfficeDocument(fileName: string, bytes: Uint8Array): Promise<ParseResult> {
  const extension = extensionOf(fileName)
  if (extension !== '.docx' && extension !== '.pptx') {
    return { kind: 'unsupported', reason: '只支持 Office 2007+ 的 .docx / .pptx；旧版 .doc / .ppt 需另存为新格式' }
  }
  const zip = await openZip(bytes)
  if (extension === '.pptx') return pptxOutline(fileName, zip)
  const file = zip.file('word/document.xml')
  if (!file) throw new Error('docx 里找不到 word/document.xml，可能不是 Word 文档或已加密')
  return docxOutline(fileName, zip, await file.async('string'))
}

/** 取出文档内嵌的一张图片；条目名来自本文件的解析结果。 */
export async function readOfficeImage(bytes: Uint8Array, asset: string): Promise<Uint8Array | null> {
  if (!/^(?:ppt|word)\/media\/[^/]+$/u.test(asset)) return null
  return await (await openZip(bytes)).file(asset)?.async('uint8array') ?? null
}
