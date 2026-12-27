/**
 * 设置中心「日程」完整详情页：筛选 + 增删改查。
 *
 * 数据挂 store 的 schedules 切片；重复规则推算、下次提醒、乐观锁（revision）
 * 全在主进程，这里只做表单与展示。删除两段式（再点一次才真删），防手滑。
 */

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import type { ScheduleItem, ScheduleRepeat } from '../../shared/life-types.ts'
import { getLifeStore } from './useLifeStore.js'

type Filter = 'today' | 'upcoming' | 'all'

const REPEATS: { id: ScheduleRepeat; label: string }[] = [
  { id: 'none', label: '不重复' },
  { id: 'daily', label: '每天' },
  { id: 'workdays', label: '工作日' },
  { id: 'weekly', label: '每周' },
  { id: 'monthly', label: '每月' },
]

const REMIND_OPTIONS: { value: string; label: string; minutes: number | null }[] = [
  { value: 'off', label: '不提醒', minutes: null },
  { value: '0', label: '准点', minutes: 0 },
  { value: '5', label: '提前 5 分钟', minutes: 5 },
  { value: '10', label: '提前 10 分钟', minutes: 10 },
  { value: '15', label: '提前 15 分钟', minutes: 15 },
  { value: '30', label: '提前 30 分钟', minutes: 30 },
  { value: '60', label: '提前 1 小时', minutes: 60 },
  { value: '120', label: '提前 2 小时', minutes: 120 },
  { value: '1440', label: '提前 1 天', minutes: 1440 },
]

interface Draft {
  id: string | null
  revision: number
  title: string
  notes: string
  allDay: boolean
  start: string
  end: string
  repeat: ScheduleRepeat
  remind: string
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function localInputValue(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function localDateValue(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function dateKeyOf(at: number): string {
  return localDateValue(at)
}

function displayTime(item: ScheduleItem): string {
  const start = new Date(item.startAt)
  const date = `${start.getMonth() + 1}月${start.getDate()}日`
  if (item.allDay) return `${date} 全天`
  const from = `${date} ${pad(start.getHours())}:${pad(start.getMinutes())}`
  if (item.endAt === null) return from
  const end = new Date(item.endAt)
  return `${from} – ${pad(end.getHours())}:${pad(end.getMinutes())}`
}

function emptyDraft(): Draft {
  const start = Date.now() + 60 * 60 * 1000
  return { id: null, revision: 0, title: '', notes: '', allDay: false, start: localInputValue(start), end: '', repeat: 'none', remind: '10' }
}

function draftOf(item: ScheduleItem): Draft {
  return {
    id: item.id,
    revision: item.revision,
    title: item.title,
    notes: item.notes,
    allDay: item.allDay,
    start: item.allDay ? localDateValue(item.startAt) : localInputValue(item.startAt),
    end: item.endAt === null ? '' : item.allDay ? localDateValue(item.endAt) : localInputValue(item.endAt),
    repeat: item.repeat,
    remind: item.remindBeforeMin === null ? 'off' : String(item.remindBeforeMin),
  }
}

export default function ScheduleView({ showToast, initialFilter }: { showToast: (text: string) => void; initialFilter?: 'all' | null }) {
  const store = getLifeStore()
  const schedules = useSyncExternalStore(store.subscribeSchedules, store.getSchedules)
  // 右键快捷栏直达看全量；其余入口默认「即将到来」。
  const [filter, setFilter] = useState<Filter>(initialFilter ?? 'upcoming')
  const [day, setDay] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const visible = useMemo(() => {
    const items = schedules ?? []
    const todayKey = dateKeyOf(Date.now())
    const dayStart = new Date(`${todayKey}T00:00`).getTime()
    let list: ScheduleItem[]
    if (day) list = items.filter(item => dateKeyOf(item.startAt) === day || (item.repeat !== 'none' && item.completedAt === null))
    else if (filter === 'today') list = items.filter(item => dateKeyOf(item.startAt) === todayKey || (item.repeat !== 'none' && item.completedAt === null))
    else if (filter === 'upcoming') list = items.filter(item => item.completedAt === null && Math.max(item.startAt, item.nextFireAt ?? 0) >= dayStart)
    else list = [...items]
    return list.sort((a, b) => filter === 'all' && !day ? b.startAt - a.startAt : a.startAt - b.startAt)
  }, [schedules, filter, day])

  const save = useCallback(async () => {
    if (!draft || busy) return
    const title = draft.title.trim()
    if (!title) { showToast('先给日程起个标题'); return }
    const startAt = new Date(draft.allDay ? `${draft.start}T00:00` : draft.start).getTime()
    if (!Number.isFinite(startAt)) { showToast('开始时间格式不对'); return }
    const endAt = draft.end ? new Date(draft.allDay ? `${draft.end}T23:59` : draft.end).getTime() : null
    if (endAt !== null && (!Number.isFinite(endAt) || endAt < startAt)) { showToast('结束时间不能早于开始时间'); return }
    setBusy(true)
    const result = await store.dispatch({
      type: 'schedule.upsert',
      input: {
        ...(draft.id !== null ? { id: draft.id, revision: draft.revision } : {}),
        title,
        notes: draft.notes,
        allDay: draft.allDay,
        startAt,
        endAt,
        repeat: draft.repeat,
        remindBeforeMin: REMIND_OPTIONS.find(option => option.value === draft.remind)?.minutes ?? null,
      },
    })
    setBusy(false)
    if (result.ok) setDraft(null)
    else {
      showToast(result.code === 'STALE_REVISION' ? '日程已被其他端修改，已刷新最新内容' : result.error)
      if (result.code === 'STALE_REVISION') setDraft(null)
    }
  }, [draft, busy, store, showToast])

  const remove = useCallback(async (id: string) => {
    if (confirming !== id) { setConfirming(id); return }
    setConfirming(null)
    setBusy(true)
    const result = await store.dispatch({ type: 'schedule.delete', id })
    setBusy(false)
    if (!result.ok) showToast(result.error)
  }, [confirming, store, showToast])

  const toggleDone = useCallback(async (item: ScheduleItem) => {
    const result = await store.dispatch({ type: 'schedule.toggleDone', id: item.id, done: item.completedAt === null })
    if (!result.ok) showToast(result.error)
  }, [store, showToast])

  if (!schedules) return <div className="life-page-loading">日程加载中…</div>
  return (
    <div className="life-page life-schedule">
      <div className="life-schedule-toolbar">
        <div className="life-mode-row">
          {([['today', '今日'], ['upcoming', '即将到来'], ['all', '全部']] as const).map(([id, label]) => (
            <button key={id} type="button" className={`life-subnav-btn${filter === id && !day ? ' is-active' : ''}`} onClick={() => { setFilter(id); setDay('') }}>{label}</button>
          ))}
        </div>
        <div className="life-day-filter">
          <input type="date" value={day} onChange={event => setDay(event.target.value)} aria-label="按日筛选" />
          {day && <button type="button" onClick={() => setDay('')}>清除</button>}
        </div>
        <button type="button" className="life-save-btn" onClick={() => setDraft(emptyDraft())}>新建日程</button>
      </div>
      {draft && (
        <section className="life-card life-schedule-form" role="dialog" aria-label={draft.id ? '编辑日程' : '新建日程'}>
          <label className="life-field">标题<input autoFocus value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
          <label className="life-switch"><input type="checkbox" checked={draft.allDay} onChange={event => setDraft({ ...draft, allDay: event.target.checked, start: draft.start.slice(0, 10), end: draft.end.slice(0, 10) })} />全天</label>
          <div className="life-time-range">
            <label className="life-field">开始<input type={draft.allDay ? 'date' : 'datetime-local'} value={draft.start} onChange={event => setDraft({ ...draft, start: event.target.value })} /></label>
            <label className="life-field">结束（可空）<input type={draft.allDay ? 'date' : 'datetime-local'} value={draft.end} onChange={event => setDraft({ ...draft, end: event.target.value })} /></label>
          </div>
          <div className="life-time-range">
            <label className="life-field">重复
              <select value={draft.repeat} onChange={event => setDraft({ ...draft, repeat: event.target.value as ScheduleRepeat })}>
                {REPEATS.map(repeat => <option key={repeat.id} value={repeat.id}>{repeat.label}</option>)}
              </select>
            </label>
            <label className="life-field">提醒
              <select value={draft.remind} onChange={event => setDraft({ ...draft, remind: event.target.value })}>
                {REMIND_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
          </div>
          <label className="life-field">备注<textarea rows={2} value={draft.notes} onChange={event => setDraft({ ...draft, notes: event.target.value })} /></label>
          <div className="life-popover-actions">
            <button type="button" className="life-popover-cancel" onClick={() => setDraft(null)}>取消</button>
            <button type="button" className="life-save-btn" disabled={busy} onClick={() => void save()}>保存</button>
          </div>
        </section>
      )}
      {visible.length === 0 && !draft && <div className="life-empty">这里空空的，点「新建日程」记一条吧。</div>}
      <ul className="life-schedule-list">
        {visible.map(item => (
          <li key={item.id} className={`life-schedule-item${item.completedAt !== null ? ' is-done' : ''}`}>
            <label className="life-schedule-check">
              <input type="checkbox" checked={item.completedAt !== null} onChange={() => void toggleDone(item)} aria-label={`完成 ${item.title}`} />
            </label>
            <div className="life-schedule-main">
              <div className="life-schedule-title">
                {item.title}
                {item.repeat !== 'none' && <span className="life-chip">{REPEATS.find(repeat => repeat.id === item.repeat)?.label}</span>}
              </div>
              <div className="life-schedule-time">{displayTime(item)}</div>
              {item.nextFireAt !== null && item.completedAt === null && (
                <div className="life-schedule-next">下次提醒 {new Date(item.nextFireAt).toLocaleString()}</div>
              )}
              {item.notes && <div className="life-schedule-notes">{item.notes}</div>}
            </div>
            <div className="life-schedule-actions">
              <button type="button" onClick={() => setDraft(draftOf(item))}>编辑</button>
              <button type="button" className={confirming === item.id ? 'life-danger' : ''} disabled={busy} onClick={() => void remove(item.id)}>
                {confirming === item.id ? '再点一次确认删除' : '删除'}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}