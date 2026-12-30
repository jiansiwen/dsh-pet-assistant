import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import JSZip from 'jszip'
import { parseOfficeDocument, readOfficeImage } from '../src/main/doc-office.ts'
import { canOutline, DocumentLibrary, type DocFileSystem } from '../src/main/document.ts'

async function zip(files: Record<string, string>): Promise<Uint8Array> {
  const archive = new JSZip()
  for (const [name, content] of Object.entries(files)) archive.file(name, content)
  return new Uint8Array(await archive.generateAsync({ type: 'nodebuffer' }))
}
function paragraph(text: string, style?: string): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`
}
function slide(...paragraphs: string[]): string {
  return `<p:sld><p:cSld><p:spTree>${paragraphs.map(text => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`).join('')}</p:spTree></p:cSld></p:sld>`
}

test('docx 按 Word 标题层级切段，保留正文与实体', async () => {
  const bytes = await zip({ 'word/document.xml': `<w:document><w:body>${
    paragraph('项目计划', 'Heading1') + paragraph('这里是一段 &amp; 正文') + paragraph('范围', 'Heading2') + paragraph('第二段')
  }</w:body></w:document>` })
  const parsed = await parseOfficeDocument('项目计划.docx', bytes)
  assert.equal(parsed.kind, 'outline')
  if (parsed.kind !== 'outline') return
  assert.equal(parsed.outline.title, '项目计划')
  assert.deepEqual(parsed.outline.sections.map(section => section.heading), ['项目计划', '范围'])
  assert.match(parsed.outline.sections[0]!.text, /一段 & 正文/)
  assert.match(parsed.outline.sections[1]!.text, /第二段/)
  assert.equal(canOutline('项目计划.docx'), true)
})

test('pptx 按幻灯片页序切段，页码从 1 开始，长序号不按字符串排', async () => {
  const bytes = await zip({ 'ppt/slides/slide2.xml': slide('第二页标题', '第二页正文'),
    'ppt/slides/slide10.xml': slide('第十页标题'), 'ppt/slides/slide1.xml': slide('第一页标题', '第一页正文') })
  const parsed = await parseOfficeDocument('方案.pptx', bytes)
  assert.equal(parsed.kind, 'outline')
  if (parsed.kind !== 'outline') return
  assert.deepEqual(parsed.outline.sections.map(section => section.pageNumber), [1, 2, 10])
  assert.deepEqual(parsed.outline.sections.map(section => section.heading), ['第一页标题', '第二页标题', '第十页标题'])
  assert.match(parsed.outline.sections[0]!.text, /第一页正文/)
  assert.equal(canOutline('方案.pptx'), true)
})

test('DocumentLibrary 走授权二进制通道解析 docx，不把它当文本读', async () => {
  const bytes = await zip({ 'word/document.xml': `<w:document><w:body>${paragraph('方案', 'Heading1') + paragraph('正文')}</w:body></w:document>` })
  const root = path.resolve('D:/tmp/dsh-doc-office-root')
  const target = path.join(root, '方案.docx')
  let textReads = 0
  const fileSystem: DocFileSystem = {
    async list() { return [] },
    async stat(value) { return value === target ? { path: target, name: '方案.docx', size: bytes.length, mtimeMs: 1 } : null },
    async realpath(value) { return value },
    async read() { textReads++; return '' },
    async readBytes() { return bytes },
    async fingerprint() { return 'fingerprint-docx' },
    async openWithAssociatedApp() {},
  }
  const library = new DocumentLibrary(fileSystem, () => [root])
  const opened = await library.open(target)
  assert.equal(opened.kind, 'opened')
  if (opened.kind !== 'opened') return
  assert.equal(opened.doc.parsed.kind, 'outline')
  if (opened.doc.parsed.kind !== 'outline') return
  assert.equal(opened.doc.parsed.outline.title, '方案')
  assert.equal(textReads, 0, 'docx 不应该走 UTF-8 文本读取')
})

test('损坏容器、旧版二进制格式与缺少正文都给可读结果', async () => {
  await assert.rejects(parseOfficeDocument('坏.docx', new Uint8Array([1, 2, 3])), /ZIP|损坏|加密/)
  const legacy = await parseOfficeDocument('旧.doc', new Uint8Array([1]))
  assert.equal(legacy.kind, 'unsupported')
  const empty = await parseOfficeDocument('空.docx', await zip({ 'word/document.xml': '<w:document><w:body></w:body></w:document>' }))
  assert.equal(empty.kind, 'empty')
})

// ── 放映顺序、备注、阅读顺序、图片与代码 ─────────────────────────────

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const rels = (...items: Array<[string, string, string]>): string =>
  `<Relationships>${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`
const at = (x: number, y: number, w: number, h: number): string => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`
interface ShapeOptions { ph?: string; color?: string; fill?: string }
function shape(text: string, box: [number, number, number, number], { ph, color, fill }: ShapeOptions = {}): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="1" name="x"/><p:cNvSpPr/><p:nvPr>${ph ? `<p:ph type="${ph}"/>` : ''}</p:nvPr></p:nvSpPr><p:spPr>${at(...box)}${fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>'}</p:spPr><p:txBody>${
    text.split('\n').filter(Boolean).map(line => `<a:p><a:r><a:rPr sz="1800">${color ? `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` : ''}</a:rPr><a:t>${line}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`
}
const picture = (id: string, box: [number, number, number, number]): string =>
  `<p:pic><p:nvPicPr><p:cNvPr id="2" name="p"/></p:nvPicPr><p:blipFill><a:blip r:embed="${id}"/></p:blipFill><p:spPr>${at(...box)}</p:spPr></p:pic>`
const arrow = (box: [number, number, number, number]): string =>
  `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="c"/></p:nvCxnSpPr><p:spPr>${at(...box)}<a:ln><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp>`
const page = (...shapes: string[]): string => `<p:sld><p:cSld><p:spTree>${shapes.join('')}</p:spTree></p:cSld></p:sld>`
/** 前面垫一页封面：封面上的图按装饰处理，不适合拿来考。 */
async function secondPage(xml: string, extra: Record<string, string> = {}) {
  const parsed = await parseOfficeDocument('a.pptx', await zip({ 'ppt/slides/slide1.xml': slide('封面'), 'ppt/slides/slide2.xml': xml, ...extra }))
  assert.equal(parsed.kind, 'outline')
  return (parsed as Extract<typeof parsed, { kind: 'outline' }>).outline.sections[1]!
}

test('pptx 按放映顺序讲，不按文件编号', async () => {
  const parsed = await parseOfficeDocument('a.pptx', await zip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rels(['r1', 'slide', 'slides/slide1.xml'], ['r2', 'slide', 'slides/slide2.xml']),
    'ppt/slides/slide1.xml': slide('后讲'), 'ppt/slides/slide2.xml': slide('先讲'),
  }))
  assert.equal(parsed.kind, 'outline')
  if (parsed.kind === 'outline') assert.deepEqual(parsed.outline.sections.map(section => [section.heading, section.pageNumber]), [['先讲', 1], ['后讲', 2]])
})

test('写了演讲者备注就念备注，页面上的图不再另讲；备注页的页码不念', async () => {
  const section = await secondPage(page(shape('标题', [0, 0, 9e6, 9e5], { ph: 'title' }), picture('r9', [1e6, 2e6, 8e6, 4e6])), {
    'ppt/slides/_rels/slide2.xml.rels': rels(['n1', 'notesSlide', '../notesSlides/notesSlide1.xml'], ['r9', 'image', '../media/image1.png']),
    'ppt/notesSlides/notesSlide1.xml': page(shape('大家好，这页讲背景。', [0, 0, 9, 9], { ph: 'body' }), shape('2', [0, 0, 9, 9], { ph: 'sldNum' })),
  })
  assert.equal(section.spoken, '大家好，这页讲背景。')
  assert.equal(section.visuals, undefined)
})

test('三栏卡片按栏念：标题跟着自己的正文，不是三个标题连着念', async () => {
  const card = (column: number): [number, number] => [5e5 + column * 4e6, 3e6]
  const section = await secondPage(page(shape('三个优势', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title' }),
    ...['快', '准', '省'].map((text, column) => shape(text, [card(column)[0], 2e6, 3e6, 5e5])),
    ...['秒级响应', '先查再答', '本机运行'].map((text, column) => shape(text, [card(column)[0], 2.7e6, 3e6, 2e6]))))
  assert.equal(section.text, '快\n秒级响应\n准\n先查再答\n省\n本机运行')
  assert.equal(section.spoken, '三个优势。\n快。\n秒级响应。\n准。\n先查再答。\n省。\n本机运行。')
})

test('白底上的白字残留不念；深色底整页白字照念', async () => {
  const title = shape('标题', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title', color: '222222' })
  const light = await secondPage(page(title, shape('正文', [5e5, 2e6, 5e6, 5e5], { color: '333333' }), shape('模板残留', [5e5, 4e6, 5e6, 5e5], { color: 'FFFFFF' })))
  assert.equal(light.text, '正文')
  const dark = await secondPage(page(shape('标题', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title', color: 'FFFFFF' }), shape('正文', [5e5, 2e6, 5e6, 5e5], { color: 'FFFFFF' })))
  assert.equal(dark.text, '正文')
  const button = await secondPage(page(title, shape('正文', [5e5, 2e6, 5e6, 5e5], { color: '333333' }), shape('按钮', [5e5, 4e6, 5e6, 5e5], { color: 'FFFFFF', fill: '1155CC' })))
  assert.match(button.text, /按钮/)
})

test('大图算图片并记下条目名；小图标和整页底图不算；连线图算整页图示', async () => {
  const link = { 'ppt/slides/_rels/slide2.xml.rels': rels(['r9', 'image', '../media/image1.png']) }
  const title = shape('标题', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title' })
  assert.deepEqual((await secondPage(page(title, picture('r9', [1e6, 2e6, 8e6, 4e6])), link)).visuals, [{ kind: 'image', asset: 'ppt/media/image1.png' }])
  assert.equal((await secondPage(page(title, picture('r9', [1e6, 2e6, 5e5, 5e5])), link)).visuals, undefined)
  assert.equal((await secondPage(page(picture('r9', [0, 0, 12192000, 6858000]), title), link)).visuals, undefined)
  const flow = await secondPage(page(title, shape('采集', [1e6, 3e6, 2e6, 1e6]), arrow([3e6, 3.5e6, 1e6, 0]), shape('分析', [4e6, 3e6, 2e6, 1e6]), arrow([6e6, 3.5e6, 1e6, 0]), shape('日报', [7e6, 3e6, 2e6, 1e6])))
  assert.deepEqual(flow.visuals, [{ kind: 'diagram', layout: true }])
  assert.equal(flow.text, '采集\n分析\n日报')
})

test('幻灯片上的代码不念，留给备课；序号并进后一句，网址不逐字念', async () => {
  const section = await secondPage(page(shape('接口', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title' }),
    shape('01\n先登录\n文档在 https://a.com/x', [5e5, 1.5e6, 5e6, 1e6]), shape('const token = await login(name);', [5e5, 4e6, 5e6, 1e6])))
  assert.equal(section.hasCode, true)
  assert.equal(section.visuals?.[0]?.source, 'const token = await login(name);')
  assert.equal(section.spoken, '接口。\n1，先登录。\n文档在 屏幕上的地址。')
})

test('内嵌图片只能取媒体目录里的条目', async () => {
  const bytes = await zip({ 'ppt/media/image1.png': 'PNG', 'ppt/presentation.xml': '<x/>' })
  assert.equal(Buffer.from((await readOfficeImage(bytes, 'ppt/media/image1.png'))!).toString(), 'PNG')
  assert.equal(await readOfficeImage(bytes, 'ppt/presentation.xml'), null)
  assert.equal(await readOfficeImage(bytes, 'ppt/media/../presentation.xml'), null)
})

test('选择题只念选中的：涂深的方框算打勾，没选的不当事实讲', async () => {
  const run = (text: string, dark = false): string => `<a:r><a:rPr>${dark ? '<a:highlight><a:srgbClr val="000080"/></a:highlight>' : ''}</a:rPr><a:t>${text}</a:t></a:r>`
  const box = (y: number, runs: string): string => shape('占位', [5e5, y, 9e6, 4e5]).replace(/<a:p>[\s\S]*<\/a:p>/u, `<a:p>${runs}</a:p>`)
  const title = shape('项目速览', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title' })
  const ticked = await secondPage(page(title, box(2e6, run('□ 原型未完成　') + run('□', true) + run(' 部分功能可用　□ 已上线')), box(3e6, run('上线时间：__2026年11月__　') + run('□', true) + run(' 存量项目　□ 新项目'))))
  assert.match(ticked.text, /□ 原型未完成　☑ 部分功能可用/, '给模型看的原文保留选没选')
  assert.equal(ticked.spoken, '项目速览。\n部分功能可用。\n上线时间：2026年11月，存量项目。')
  const blank = await secondPage(page(title, box(2e6, run('□ 原型未完成　□ 已上线'))))
  assert.equal(blank.spoken, '项目速览。')
  const bullets = await secondPage(page(title, box(2e6, run('□ 第一点')), box(3e6, run('□ 第二点'))))
  assert.equal(bullets.spoken, '项目速览。\n第一点。\n第二点。')
})

test('英文眉题不念，缩写照念；斜杠和间隔点念成停顿', async () => {
  const section = await secondPage(page(shape('能力', [5e5, 3e5, 1.1e7, 8e5], { ph: 'title' }), shape('VOICE OUTPUT\n桌面 / 企业微信通知\nSQL', [5e5, 2e6, 9e6, 2e6])))
  assert.equal(section.spoken, '能力。\n桌面、企业微信通知。\nSQL。')
})

test('幻灯片带上每块的位置：组合里的坐标换算到整页，小图标和看不见的字不带', async () => {
  const grouped = `<p:grpSp><p:nvGrpSpPr/><p:grpSpPr><a:xfrm><a:off x="6096000" y="3429000"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>${shape('组里的字', [0, 0, 500, 500])}</p:grpSp>`
  const section = await secondPage(page(shape('标题', [0, 0, 6096000, 685800], { ph: 'title', color: '222222' }), grouped,
    shape('正文', [0, 1e6, 3e6, 5e5], { color: '333333' }), shape('残留', [0, 2e6, 3e6, 5e5], { color: 'FFFFFF' }), picture('r9', [0, 3e6, 3e5, 3e5])))
  assert.deepEqual(section.regions?.map(region => region.text), ['标题', '组里的字', '正文'])
  assert.deepEqual(section.regions![0]!.box, [0, 0, 0.5, 0.1])
  assert.deepEqual(section.regions![1]!.box, [0.5, 0.5, 0.25, 0.25])
})
