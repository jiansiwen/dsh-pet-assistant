/**
 * 设置中心「备忘录」完整详情页：防抖搜索 + 筛选 + 增删改查。
 *
 * 快照里的 memos 是全量（含归档），搜索与筛选全部本地完成，不再打 IPC。
 * 删除两段式（再点一次才真删）；编辑带 revision，冲突时回读切片。
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { MemoItem } from '../../shared/life-types.ts'
import { getLifeStore } from './useLifeStore.js'

type Filter = 'all' | 'pinned' | 'todo' | 'archived'

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'pinned', label: '置顶' },
  { id: 'todo', label: '待办' },
  { id: 'archived', label: '已归档' },
]

interface Draft {
  id: string | null
  revision: number
  title: string
  content: string
  pinned: boolean
  remindAt: string
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function localInputValue(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function displayTitle(memo: MemoItem): string {
  if (memo.title.trim() !== '') return memo.title.trim()
  const line = memo.content.split(/\r?\n/u).map(item => item.trim()).find(item => item !== '') ?? ''
  return [...line].slice(0, 40).join('') || '未命名'
}

function emptyDraft(): Draft {
  return { id: null, revision: 0, title: '', content: '', pinned: false, remindAt: '' }
}

function draftOf(memo: MemoItem): Draft {
  return {
    id: memo.id,
    revision: memo.revision,
    title: memo.title,
    content: memo.content,
    pinned: memo.pinned,
    remindAt: memo.remindAt === null ? '' : localInputValue(memo.remindAt),
  }
}

export default function MemoView({ showToast }: { showToast: (text: string) => void }) {
  const store = getLifeStore()
  const memos = useSyncExternalStore(store.subscribeMemos, store.getMemos)
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // 150ms 防抖：输入即时回显，过滤延迟触发。
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim().toLowerCase()), 150)
    return () => window.clearTimeout(timer)
  }, [query])

  const visible = useMemo(() => {
    let list = (memos ?? []).filter(memo => {
      if (filter === 'archived') return memo.archivedAt !== null
      if (memo.archivedAt !== null) return false
      if (filter === 'pinned') return memo.pinned
      if (filter === 'todo') return memo.completedAt === null
      return true
    })
    if (debounced) list = list.filter(memo => memo.title.toLowerCase().includes(debounced) || memo.content.toLowerCase().includes(debounced))
    return [...list].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
  }, [memos, filter, debounced])

  const save = useCallback(async () => {
    if (!draft || busy) return
    const content = draft.content.trim()
    if (!content) { showToast('正文不能为空'); return }
    const remindAt = draft.remindAt ? new Date(draft.remindAt).getTime() : null
    if (remindAt !== null && !Number.isFinite(remindAt)) { showToast('提醒时间格式不对'); return }
    setBusy(true)
    const result = await store.dispatch({
      type: 'memo.upsert',
      input: {
        ...(draft.id !== null ? { id: draft.id, revision: draft.revision } : {}),
        title: draft.title.trim(),
        content,
        pinned: draft.pinned,
        remindAt,
      },
    })
    setBusy(false)
    if (result.ok) setDraft(null)
    else {
      showToast(result.code === 'STALE_REVISION' ? '备忘已被其他端修改，已刷新最新内容' : result.error)
      if (result.code === 'STALE_REVISION') setDraft(null)
    }
  }, [draft, busy, store, showToast])

  const act = useCallback(async (action: Parameters<typeof store.dispatch>[0]) => {
    const result = await store.dispatch(action)
    if (!result.ok) showToast(result.error)
  }, [store, showToast])

  const remove = useCallback(async (id: string) => {
    if (confirming !== id) { setConfirming(id); return }
    setConfirming(null)
    setBusy(true)
    await act({ type: 'memo.delete', id })
    setBusy(false)
  }, [confirming, act])

  if (!memos) return <div className="life-page-loading">备忘录加载中…</div>
  return (
    <div className="life-page life-memo">
      <div className="life-schedule-toolbar">
        <div className="life-mode-row">
          {FILTERS.map(item => (
            <button key={item.id} type="button" className={`life-subnav-btn${filter === item.id ? ' is-active' : ''}`} onClick={() => setFilter(item.id)}>{item.label}</button>
          ))}
        </div>
        <input className="life-memo-search" type="search" placeholder="搜索标题或正文" value={query} onChange={event => setQuery(event.target.value)} aria-label="搜索备忘" />
        <button type="button" className="life-save-btn" onClick={() => setDraft(emptyDraft())}>新建备忘</button>
      </div>
      {draft && (
        <section className="life-card life-schedule-form" role="dialog" aria-label={draft.id ? '编辑备忘' : '新建备忘'}>
          <label className="life-field">标题（可空）<input value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
          <label className="life-field">正文<textarea autoFocus rows={4} value={draft.content} onChange={event => setDraft({ ...draft, content: event.target.value })} /></label>
          <label className="life-switch"><input type="checkbox" checked={draft.pinned} onChange={event => setDraft({ ...draft, pinned: event.target.checked })} />置顶</label>
          <div className="life-time-range">
            <label className="life-field">提醒时间（可选）<input type="datetime-local" value={draft.remindAt} onChange={event => setDraft({ ...draft, remindAt: event.target.value })} /></label>
            {draft.remindAt && <button type="button" onClick={() => setDraft({ ...draft, remindAt: '' })}>清除提醒</button>}
          </div>
          <div className="life-popover-actions">
            <button type="button" className="life-popover-cancel" onClick={() => setDraft(null)}>取消</button>
            <button type="button" className="life-save-btn" disabled={busy} onClick={() => void save()}>保存</button>
          </div>
        </section>
      )}
      {visible.length === 0 && !draft && <div className="life-empty">{debounced ? '没有匹配的备忘。' : '这里空空的，点「新建备忘」记一条吧。'}</div>}
      <ul className="life-memo-list">
        {visible.map(memo => (
          <li key={memo.id} className={`life-memo-item${memo.pinned ? ' is-pinned' : ''}${memo.completedAt !== null ? ' is-done' : ''}`}>
            <div className="life-memo-main">
              <div className="life-memo-title">
                {memo.pinned && <span className="life-memo-pin" aria-label="已置顶">📌</span>}
                {displayTitle(memo)}
              </div>
              <div className="life-memo-content">{memo.content}</div>
              {memo.remindAt !== null && <div className="life-schedule-next">提醒 {new Date(memo.remindAt).toLocaleString()}</div>}
            </div>
            <div className="life-memo-actions">
              <button type="button" onClick={() => void act({ type: 'memo.togglePin', id: memo.id, pinned: !memo.pinned })}>{memo.pinned ? '取消置顶' : '置顶'}</button>
              <button type="button" onClick={() => void act({ type: 'memo.toggleDone', id: memo.id, done: memo.completedAt === null })}>{memo.completedAt === null ? '完成' : '恢复待办'}</button>
              <button type="button" onClick={() => void act({ type: 'memo.toggleArchive', id: memo.id, archived: memo.archivedAt === null })}>{memo.archivedAt === null ? '归档' : '取消归档'}</button>
              <button type="button" onClick={() => setDraft(draftOf(memo))}>编辑</button>
              <button type="button" className={confirming === memo.id ? 'life-danger' : ''} disabled={busy} onClick={() => void remove(memo.id)}>
                {confirming === memo.id ? '再点一次确认删除' : '删除'}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}