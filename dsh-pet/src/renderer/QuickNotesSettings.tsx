/**
 * 设置页「随手记」：用户自己的本机记事本（标题 + 自由正文 + 标签）。
 *
 * 面板手写不经过任何模型；数据加密保存在本机，对话里让助理记/查的是同一份。
 * 删除按钮两段式（再点一次才真删），防手滑。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'

interface NoteRow { id: string; title: string; body: string; tags: string[]; createdAt: number; updatedAt: number }

function displayTitle(note: NoteRow): string {
  if (note.title.trim() !== '') return note.title.trim()
  const line = note.body.split(/\r?\n/u).map(item => item.trim()).find(item => item !== '') ?? ''
  return [...line].slice(0, 40).join('') || '未命名'
}

function parseTags(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(/[,，、;；\s]+/u)) {
    const tag = raw.trim()
    if (tag !== '' && !out.includes(tag)) out.push(tag)
  }
  return out
}

function formatTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function QuickNotesSettings({ showToast }: { showToast: (text: string) => void }) {
  const [notes, setNotes] = useState<NoteRow[] | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string | null; title: string; tags: string; body: string } | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await window.petApi.notesState()
      if (result.ok) { setNotes(result.notes ?? []); setProblem('') }
      else setProblem(result.message ?? '随手记暂时读不到')
    } catch { setProblem('随手记暂时读不到，请稍后刷新') }
  }, [])
  useEffect(() => { void load() }, [load])

  const tags = useMemo(() => {
    const out: string[] = []
    for (const note of notes ?? []) for (const item of note.tags) if (!out.includes(item)) out.push(item)
    return out
  }, [notes])

  const visible = useMemo(() => {
    if (notes === null) return []
    const terms = query.normalize('NFKC').toLowerCase().split(/\s+/u).filter(term => term !== '')
    return notes.filter(note => {
      if (tag !== null && !note.tags.includes(tag)) return false
      if (terms.length === 0) return true
      const hay = `${note.title}\n${note.body}\n${note.tags.join(' ')}`.normalize('NFKC').toLowerCase()
      return terms.every(term => hay.includes(term))
    })
  }, [notes, query, tag])

  const openCreate = (): void => {
    setConfirming(null); setProblem('')
    setEditing(editing !== null && editing.id === null ? null : { id: null, title: '', tags: '', body: '' })
  }
  const openEdit = (note: NoteRow): void => {
    setConfirming(null); setProblem('')
    setEditing({ id: note.id, title: note.title, tags: note.tags.join(' '), body: note.body })
  }

  const save = async (): Promise<void> => {
    if (editing === null) return
    if (editing.title.trim() === '' && editing.body.trim() === '') { setProblem('标题和正文至少要填一个。'); return }
    setBusy(true); setProblem('')
    try {
      const result = await window.petApi.notesSave({
        ...(editing.id === null ? {} : { id: editing.id }),
        title: editing.title, body: editing.body, tags: parseTags(editing.tags),
      })
      if (!result.ok) { setProblem(result.message ?? '没有保存成功'); return }
      setNotes(result.notes ?? [])
      showToast(editing.id === null ? '已记入随手记' : '随手记已修改')
      setEditing(null)
    } catch { setProblem('没有保存成功，请稍后重试') } finally { setBusy(false) }
  }

  const remove = async (note: NoteRow): Promise<void> => {
    setBusy(true); setProblem('')
    try {
      const result = await window.petApi.notesDelete(note.id)
      if (!result.ok) { setProblem(result.message ?? '没有删除成功'); return }
      setNotes(result.notes ?? [])
      setConfirming(null)
      showToast('随手记已删除')
    } catch { setProblem('没有删除成功，请稍后重试') } finally { setBusy(false) }
  }

  const copy = async (note: NoteRow): Promise<void> => {
    try {
      await navigator.clipboard.writeText(note.body)
      showToast(`已复制「${displayTitle(note)}」的正文`)
    } catch { showToast('复制失败：没有剪贴板权限') }
  }

  return <section className="management-section" aria-label="随手记">
    <h3>随手记</h3>
    <p className="management-hint">
      你自己的本机记事本：网站、账号密码、工作流程、生活琐事都可以记。内容加密保存在本机，不进入助理记忆；
      面板里手写的不经过大模型，对话里让助理记的会自动起标题和标签，也能随时帮你查。
    </p>
    {problem !== '' && <p className="assistant-settings-error" role="alert">{problem}</p>}
    <div className="management-voice">
      <input aria-label="搜索随手记" placeholder="搜索标题、正文或标签" value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" className="management-button primary" disabled={busy} onClick={openCreate}>{editing?.id === null ? '收起新建' : '新建'}</button>
      <button type="button" className="management-button" disabled={busy} onClick={() => void load()}>刷新</button>
    </div>
    {tags.length > 0 && <div className="management-voice" role="group" aria-label="按标签筛选">
      <button type="button" className={`management-button${tag === null ? ' primary' : ''}`} onClick={() => setTag(null)}>全部</button>
      {tags.map(item => <button key={item} type="button" className={`management-button${tag === item ? ' primary' : ''}`}
        onClick={() => setTag(tag === item ? null : item)}>{item}</button>)}
    </div>}
    {editing !== null && <div className="management-section" aria-label="编辑随手记">
      <div className="management-voice">
        <input aria-label="标题" placeholder="标题（可留空）" value={editing.title} maxLength={200} disabled={busy}
          onChange={event => setEditing({ ...editing, title: event.target.value })} />
        <input aria-label="标签" placeholder="标签，空格或逗号分隔" value={editing.tags} disabled={busy}
          onChange={event => setEditing({ ...editing, tags: event.target.value })} />
      </div>
      <textarea aria-label="正文" placeholder="正文：想记的内容都可以，多行也行" rows={6} value={editing.body} disabled={busy}
        style={{ width: '100%' }} onChange={event => setEditing({ ...editing, body: event.target.value })} />
      <div>
        <button type="button" className="management-button primary" disabled={busy} onClick={() => void save()}>保存</button>
        <button type="button" className="management-button" disabled={busy} onClick={() => setEditing(null)}>取消</button>
      </div>
    </div>}
    {notes === null && <p className="management-hint">正在读取随手记…</p>}
    {notes !== null && notes.length === 0 && <p className="management-hint">还没有随手记。点「新建」记一条，或者在对话里对助理说“帮我记一下…”。</p>}
    {notes !== null && notes.length > 0 && visible.length === 0 && <p className="management-hint">没有匹配的随手记，换个关键词或清掉筛选再试。</p>}
    {visible.length > 0 && <ul className="management-checklist" aria-label="随手记列表">
      {visible.map(note => <li key={note.id} style={{ alignItems: 'flex-start' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <strong>{displayTitle(note)}</strong>
          {note.tags.length > 0 && <span style={{ marginLeft: 8 }}>{note.tags.join('、')}</span>}
          <span className="management-hint" style={{ marginLeft: 8 }}>{formatTime(note.updatedAt)}</span>
          <p className="management-hint" style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0', maxHeight: 160, overflow: 'auto' }}>
            {note.body || '（无正文）'}
          </p>
        </div>
        <span>
          <button type="button" className="management-button" disabled={busy} onClick={() => void copy(note)}>复制</button>
          <button type="button" className="management-button" disabled={busy} onClick={() => openEdit(note)}>编辑</button>
          <button type="button" className="management-button" disabled={busy}
            onClick={() => { if (confirming === note.id) void remove(note); else { setConfirming(note.id); setProblem('') } }}>
            {confirming === note.id ? '确认删除' : '删除'}
          </button>
        </span>
      </li>)}
    </ul>}
  </section>
}
