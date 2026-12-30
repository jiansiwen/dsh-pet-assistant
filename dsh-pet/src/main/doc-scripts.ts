/**
 * 讲解备课：把每一处图片、图示、代码的口语讲稿提前写好，开讲时直接念。
 *
 * - 从当前段往后排，边讲边写；还没写好就讲到了，由 `docSpeechPlan` 说一句"先看一下"带过。
 * - 写好的、用户改过的都按"文档内容摘要 + 段号 + 标题"存盘，文档没变就不重写。
 * - 模型看不了图是**当时**的事实，不存盘：换了能看图的模型，下次开讲自动重写。
 *
 * 取画面、发请求全部注入，这里不碰 electron。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Outline, OutlineSection } from './document.ts'
import { NO_SCRIPT, type SectionVisual, type VisualKind, type VisualScript, type VisualState } from './doc-visual.ts'

export interface ScriptImage { readonly mediaType: 'image/jpeg' | 'image/png'; readonly data: string }

export interface ScriptDoc {
  readonly path: string
  readonly name: string
  readonly fingerprint: string
  readonly outline: Outline
  readonly assistantId?: string
}

/** 面板上给人看的状态。idle = 还没备过。 */
export type ScriptStatus = 'idle' | 'pending' | 'ready' | 'unsupported' | 'failed'
export interface ScriptView { readonly state: ScriptStatus; readonly text: string; readonly edited: boolean }

interface Saved { readonly heading: string; readonly text: string; readonly covers: readonly VisualKind[]; readonly edited?: true }
interface Entry { status: ScriptStatus; saved?: Saved }
interface Run { readonly doc: ScriptDoc; readonly queue: number[]; active: number; blind: boolean }

const KINDS: readonly VisualKind[] = ['image', 'diagram', 'code', 'formula']
const MAX_DOCS = 30
const CONCURRENCY = 2
const MAX_SCRIPT_CHARS = 1000

export interface DocScriptsDeps {
  readonly file: string
  /** 调备课接口；网络失败返回 null。 */
  request(body: Record<string, unknown>): Promise<unknown>
  /** 这一段要给模型看的画面；拿不到返回空数组。 */
  images(doc: ScriptDoc, section: OutlineSection): Promise<readonly ScriptImage[]>
  changed(fingerprint: string): void
  log?(message: string): void
}

function savedOf(value: unknown): Saved | null {
  if (value === null || typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  if (typeof item.heading !== 'string' || typeof item.text !== 'string' || !Array.isArray(item.covers)) return null
  return { heading: item.heading, text: item.text.slice(0, MAX_SCRIPT_CHARS), covers: KINDS.filter(kind => (item.covers as unknown[]).includes(kind)),
    ...(item.edited === true ? { edited: true as const } : {}) }
}

export class DocScripts {
  private readonly deps: DocScriptsDeps
  private readonly entries = new Map<string, Map<number, Entry>>()
  /** 开讲之后才发现的图（PDF 由阅读视图逐页回报）。 */
  private readonly found = new Map<string, Map<number, ScriptImage>>()
  private readonly runs = new Map<string, Run>()
  private stored: Record<string, { at: number; scripts: Record<string, unknown> }> = {}

  constructor(deps: DocScriptsDeps) {
    this.deps = deps
    try {
      const raw = JSON.parse(readFileSync(deps.file, 'utf8')) as { docs?: unknown }
      if (raw.docs !== null && typeof raw.docs === 'object') this.stored = raw.docs as typeof this.stored
    } catch { /* 第一次用，或文件坏了：当作没备过 */ }
  }

  /** 补上开讲后才发现的图，得到这一段真正要处理的内容。 */
  section(fingerprint: string, section: OutlineSection): OutlineSection {
    if (!this.found.get(fingerprint)?.has(section.index)) return section
    return { ...section, visuals: [...section.visuals ?? [], { kind: 'image' }] }
  }

  state(fingerprint: string, section: OutlineSection): VisualState {
    const entry = this.entry(fingerprint, section)
    if (entry.saved) return { state: 'ready', script: { text: entry.saved.text, covers: entry.saved.covers } satisfies VisualScript }
    return entry.status === 'pending' ? { state: 'pending' } : NO_SCRIPT
  }

  view(fingerprint: string, raw: OutlineSection): ScriptView | undefined {
    if (!this.section(fingerprint, raw).visuals?.length) return undefined
    const entry = this.entry(fingerprint, raw)
    return { state: entry.status, text: entry.saved?.text ?? '', edited: entry.saved?.edited === true }
  }

  /** 从 `from` 段起备课。写好的跳过；上次失败或看不了图的重试一遍（模型可能已经换了）。 */
  prepare(doc: ScriptDoc, from = 0): void {
    const running = this.runs.get(doc.fingerprint)
    if (running && (running.active > 0 || running.queue.length > 0)) return
    const order = [...doc.outline.sections.slice(from), ...doc.outline.sections.slice(0, from)]
    const queue = order.filter(section => this.section(doc.fingerprint, section).visuals?.length
      // pending 的是上一场还没写完的，等它回来就行。
      && !this.entry(doc.fingerprint, section).saved && this.entry(doc.fingerprint, section).status !== 'pending').map(section => section.index)
    for (const index of queue) this.entry(doc.fingerprint, doc.outline.sections[index]).status = 'pending'
    // 没有要写的也留着这一轮：PDF 的图稍后才报上来。
    this.runs.set(doc.fingerprint, { doc, queue, active: 0, blind: false })
    this.deps.changed(doc.fingerprint)
    this.pump(doc.fingerprint)
  }

  /** 讲解结束：正在写的让它写完存下，没轮到的不再写。 */
  finish(fingerprint: string): void {
    const run = this.runs.get(fingerprint)
    if (!run) return
    for (const index of run.queue.splice(0)) this.entry(fingerprint, run.doc.outline.sections[index]).status = 'idle'
    this.runs.delete(fingerprint)
  }

  /** 阅读视图画出这一页时发现有图。 */
  addFigure(fingerprint: string, index: number, image: ScriptImage): void {
    const pages = this.found.get(fingerprint) ?? new Map<number, ScriptImage>()
    if (pages.has(index)) return
    pages.set(index, image)
    this.found.set(fingerprint, pages)
    const run = this.runs.get(fingerprint)
    const section = run?.doc.outline.sections[index]
    if (!run || !section) return
    const entry = this.entry(fingerprint, section)
    // 之前只写了代码的那份不含图，重写一份完整的；用户改过的不动。
    if (entry.saved?.edited || entry.saved?.covers.includes('image')) return
    entry.saved = undefined
    entry.status = 'pending'
    if (!run.queue.includes(index)) run.queue.push(index)
    this.deps.changed(fingerprint)
    this.pump(fingerprint)
  }

  figure(fingerprint: string, index: number): ScriptImage | undefined {
    return this.found.get(fingerprint)?.get(index)
  }

  /** 用户改稿。改过的以用户为准，之后不再自动重写；清空则表示这里不讲。 */
  edit(fingerprint: string, raw: OutlineSection, text: string): void {
    const section = this.section(fingerprint, raw)
    const entry = this.entry(fingerprint, raw)
    entry.saved = { heading: raw.heading ?? '', text: text.trim().slice(0, MAX_SCRIPT_CHARS), covers: [...new Set((section.visuals ?? []).map(visual => visual.kind))], edited: true }
    entry.status = 'ready'
    this.persist(fingerprint, raw.index, entry.saved)
    this.deps.changed(fingerprint)
  }

  private entry(fingerprint: string, section: OutlineSection): Entry {
    const doc = this.entries.get(fingerprint) ?? new Map<number, Entry>()
    this.entries.set(fingerprint, doc)
    let entry = doc.get(section.index)
    if (!entry) {
      const saved = savedOf(this.stored[fingerprint]?.scripts?.[String(section.index)])
      // 解析规则变了会让段号错位：标题对不上就不用旧稿。
      entry = saved !== null && saved.heading === (section.heading ?? '') ? { status: 'ready', saved } : { status: 'idle' }
      doc.set(section.index, entry)
    }
    return entry
  }

  private pump(fingerprint: string): void {
    const run = this.runs.get(fingerprint)
    while (run && run.active < CONCURRENCY && run.queue.length > 0) {
      const index = run.queue.shift()!
      run.active += 1
      void this.write(run, index).finally(() => { run.active -= 1; this.pump(fingerprint) })
    }
  }

  private async write(run: Run, index: number): Promise<void> {
    const { doc } = run
    const raw = doc.outline.sections[index]
    const section = this.section(doc.fingerprint, raw)
    const visuals = section.visuals ?? []
    const entry = this.entry(doc.fingerprint, raw)
    try {
      const needsImage = visuals.some(visual => !visual.source)
      // 已经知道这个模型看不了图：只有图的页不再白跑一次。
      if (run.blind && visuals.every(visual => !visual.source)) { entry.status = 'unsupported'; return }
      const images = needsImage && !run.blind ? await this.deps.images(doc, section) : []
      const replaces = visuals.some(visual => visual.layout)
      const reply = await this.deps.request({
        ...(doc.assistantId ? { assistantId: doc.assistantId } : {}), name: doc.name.slice(0, 300), heading: (raw.heading ?? '').slice(0, 300),
        text: raw.text.slice(0, 6000), next: (doc.outline.sections[index + 1]?.heading ?? '').slice(0, 300), replaces,
        visuals: visuals.slice(0, 12).map((visual: SectionVisual) => ({ kind: visual.kind,
          ...(visual.caption ? { caption: visual.caption.slice(0, 300) } : {}), ...(visual.source ? { source: visual.source.slice(0, 6000) } : {}) })),
        images: images.slice(0, 3),
      }) as Record<string, unknown> | null
      // 等回复的时候用户自己写了：以用户的为准。
      if (entry.saved?.edited) return
      if (reply?.ok === true && typeof reply.text === 'string' && Array.isArray(reply.covers)) {
        const saved: Saved = { heading: raw.heading ?? '', text: reply.text.slice(0, MAX_SCRIPT_CHARS), covers: KINDS.filter(kind => (reply.covers as unknown[]).includes(kind)) }
        if (reply.imageUnsupported === true) run.blind = true
        entry.saved = saved
        entry.status = 'ready'
        // 只讲了代码、图没看成的稿子不存盘：换了能看图的模型要能重写。
        if (reply.imageUnsupported !== true) this.persist(doc.fingerprint, index, saved)
        return
      }
      if (reply?.code === 'IMAGE_UNSUPPORTED') { run.blind = true; entry.status = 'unsupported'; return }
      entry.status = 'failed'
      this.deps.log?.(`第 ${index + 1} 段讲稿没写成：${String(reply?.error ?? '接口没有回应')}`)
    } catch (error) {
      if (!entry.saved) entry.status = 'failed'
      this.deps.log?.(`第 ${index + 1} 段讲稿没写成：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.deps.changed(doc.fingerprint)
    }
  }

  private persist(fingerprint: string, index: number, saved: Saved): void {
    const doc = this.stored[fingerprint] ?? { at: 0, scripts: {} }
    this.stored[fingerprint] = { at: Date.now(), scripts: { ...doc.scripts, [String(index)]: saved } }
    const kept = Object.entries(this.stored).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_DOCS)
    this.stored = Object.fromEntries(kept)
    try {
      mkdirSync(path.dirname(this.deps.file), { recursive: true })
      const temporary = `${this.deps.file}.tmp`
      writeFileSync(temporary, JSON.stringify({ version: 1, docs: this.stored }), 'utf8')
      renameSync(temporary, this.deps.file)
    } catch (error) {
      this.deps.log?.(`讲稿没能存盘：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
