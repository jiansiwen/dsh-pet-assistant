/**
 * 设置中心「下班倒计时」完整详情页：左侧多主题预览轮播 + 右侧草稿制设置。
 *
 * 倒计时卡片是 memo 叶子，内部独享秒级共享时钟 —— 每秒只重渲染这张卡，
 * 页面其余部分与 App / 舞台全程不动。投影用共享纯函数本地算（31 项测试守着），
 * 配置非法只降级成提示，绝不崩页。
 *
 * 设置走草稿制：所有编辑先落本地 draft，「完成」一次性提交主进程校验；
 * 失败 toast 且草稿保留可改，成功由切片事件回填。
 */

import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { computeOffWorkProjection } from '../../shared/life-calc.js'
import type { HolidayCalendars } from '../../shared/cn-holidays.js'
import type { OffWorkConfig, WorkdayMode } from '../../shared/life-types.ts'
import { getSecondNow, subscribeSecondTick } from './life-clock.js'
import { getLifeStore } from './useLifeStore.js'

const THEME_COUNT = 5
const THEME_NAMES = ['晨光', '海盐', '蜜桃', '薄荷', '夜空']
const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六']

const MODES: { id: WorkdayMode; label: string }[] = [
  { id: 'statutory', label: '法定工作日' },
  { id: 'mon-fri', label: '周一至周五' },
  { id: 'big-small', label: '大小周' },
  { id: 'custom', label: '自定义' },
]

function useSecondNow(active: boolean): number {
  const [now, setNow] = useState(getSecondNow)
  useEffect(() => {
    if (!active) return
    setNow(getSecondNow())
    return subscribeSecondTick(() => setNow(getSecondNow()))
  }, [active])
  return now
}

/** 预览卡：唯一的秒级重渲染叶子。 */
const PreviewCard = memo(function PreviewCard({ config, calendars, themeIndex }: {
  config: OffWorkConfig
  calendars: HolidayCalendars
  themeIndex: number
}) {
  const now = useSecondNow(true)
  let content: React.ReactNode
  try {
    const projection = computeOffWorkProjection(now, config, calendars)
    const headline = projection.phase === 'working' || projection.phase === 'lunch'
      ? <>下班还有 <span className="life-offwork-clock">{projection.remainingText}</span>
        {projection.phase === 'lunch' && <span className="life-offwork-phase">午休中</span>}</>
      : projection.phase === 'off-day' ? '今天休息，好好放松～'
        : projection.phase === 'before-work' ? '还没到上班时间，先喝口水'
          : '已下班，辛苦啦！'
    content = (
      <>
        <div className="life-offwork-headline">{headline}</div>
        <div className="life-offwork-stats">
          <div className="life-offwork-stat"><span className="life-stat-num">{projection.paydayDays}</span><span>{projection.paydayDays === 0 ? '今天发薪！' : '天后发薪'}</span></div>
          <div className="life-offwork-stat"><span className="life-stat-num">{projection.weekendDays}</span><span>天后{projection.weekendLabel}</span></div>
          <div className="life-offwork-stat">
            <span className="life-stat-num">{projection.nextHoliday ? projection.nextHoliday.days : '—'}</span>
            <span>{projection.nextHoliday ? `天后${projection.nextHoliday.name}` : '暂无节假日数据'}</span>
          </div>
          <div className="life-offwork-stat"><span className="life-stat-num">{projection.earnedTodayText}</span><span>今天赚了 ¥</span></div>
        </div>
        <div className="life-progress-track"><div className="life-progress-fill" style={{ width: `${projection.workProgressRatio * 100}%` }} /></div>
      </>
    )
  } catch (error) {
    content = <div className="life-error" role="alert">当前配置算不出倒计时：{error instanceof Error ? error.message : '请检查工作时间设置'}</div>
  }
  return <div className="life-offwork-card" data-theme={themeIndex}>{content}</div>
})

export default function OffWorkView({ showToast, petImage }: { showToast: (text: string) => void; petImage?: string | null }) {
  const store = getLifeStore()
  const offwork = useSyncExternalStore(store.subscribeOffwork, store.getOffwork)
  const [draft, setDraft] = useState<OffWorkConfig | null>(null)
  const [tab, setTab] = useState<'basic' | 'theme'>('basic')
  const [busy, setBusy] = useState(false)

  // 切片外部变化（保存成功 / AI 改配置）时草稿回填。
  useEffect(() => {
    if (offwork) setDraft(offwork.config)
  }, [offwork?.config])

  const save = useCallback(async () => {
    if (!draft || busy) return
    setBusy(true)
    const result = await store.dispatch({ type: 'offwork.updateConfig', patch: draft })
    setBusy(false)
    if (result.ok) showToast('已保存')
    else showToast(result.error)
  }, [draft, busy, store, showToast])

  const syncHolidays = useCallback(async () => {
    if (busy) return
    setBusy(true)
    const result = await store.dispatch({ type: 'offwork.syncHolidays' })
    setBusy(false)
    if (result.ok) showToast('节假日数据已更新')
    else showToast(result.error)
  }, [busy, store, showToast])

  if (!offwork || !draft) return <div className="life-page-loading">下班倒计时数据加载中…</div>
  const sync = offwork.syncStatus
  const set = (patch: Partial<OffWorkConfig>) => setDraft({ ...draft, ...patch })
  const themeIndex = Math.min(THEME_COUNT - 1, Math.max(0, draft.themeIndex))

  return (
    <div className="life-page life-offwork">
      <div className="life-offwork-preview">
        <div className="life-offwork-preview-tag">今日概览</div>
        <div className="life-offwork-carousel">
          <button type="button" className="life-carousel-arrow" aria-label="上一套外观" onClick={() => set({ themeIndex: (themeIndex + THEME_COUNT - 1) % THEME_COUNT })}>‹</button>
          <PreviewCard config={draft} calendars={offwork.calendars} themeIndex={themeIndex} />
          <button type="button" className="life-carousel-arrow" aria-label="下一套外观" onClick={() => set({ themeIndex: (themeIndex + 1) % THEME_COUNT })}>›</button>
        </div>
        <div className="life-carousel-dots" role="tablist" aria-label="外观主题">
          {THEME_NAMES.map((name, index) => (
            <button
              key={name} type="button" role="tab" aria-selected={index === themeIndex} aria-label={name}
              className={`life-carousel-dot${index === themeIndex ? ' is-active' : ''}`}
              onClick={() => set({ themeIndex: index })}
            />
          ))}
        </div>
        <div className="life-offwork-pet">
          {petImage ? <img src={petImage} alt="当前桌宠角色" /> : <div className="life-offwork-pet-placeholder" aria-hidden>🐾</div>}
        </div>
      </div>
      <div className="life-offwork-settings">
        <div className="life-mode-row">
          <button type="button" className={`life-subnav-btn${tab === 'basic' ? ' is-active' : ''}`} onClick={() => setTab('basic')}>基础设置</button>
          <button type="button" className={`life-subnav-btn${tab === 'theme' ? ' is-active' : ''}`} onClick={() => setTab('theme')}>外观</button>
        </div>
        {tab === 'basic' && (
          <>
            <section className="life-card">
              <h3 className="life-card-title">工作日模式</h3>
              <div className="life-mode-row">
                {MODES.map(mode => (
                  <label key={mode.id} className="life-radio">
                    <input type="radio" name="life-offwork-mode" checked={draft.workdayMode === mode.id} onChange={() => set({ workdayMode: mode.id })} />{mode.label}
                  </label>
                ))}
              </div>
              {draft.workdayMode === 'big-small' && (
                <label className="life-field">大周锚定日期（该周周六上班）
                  <input type="date" value={draft.bigWeekAnchorDate} onChange={event => event.target.value && set({ bigWeekAnchorDate: event.target.value })} />
                </label>
              )}
              {draft.workdayMode === 'custom' && (
                <div className="life-weekday-picks">
                  {WEEKDAY_LABELS.map((label, day) => (
                    <label key={day} className="life-radio">
                      <input type="checkbox" checked={draft.customWorkdays.includes(day)} onChange={event => set({
                        customWorkdays: event.target.checked
                          ? [...draft.customWorkdays, day].sort()
                          : draft.customWorkdays.filter(d => d !== day),
                      })} />周{label}
                    </label>
                  ))}
                </div>
              )}
            </section>
            <section className="life-card">
              <h3 className="life-card-title">工作时间</h3>
              <div className="life-time-range">
                <label className="life-field">上班<input type="time" value={draft.workStart} onChange={event => event.target.value && set({ workStart: event.target.value })} /></label>
                <label className="life-field">下班<input type="time" value={draft.workEnd} onChange={event => event.target.value && set({ workEnd: event.target.value })} /></label>
              </div>
              <label className="life-switch"><input type="checkbox" checked={draft.lunchEnabled} onChange={event => set({ lunchEnabled: event.target.checked })} />扣除午休时间</label>
              {draft.lunchEnabled && (
                <div className="life-time-range">
                  <label className="life-field">午休开始<input type="time" value={draft.lunchStart} onChange={event => event.target.value && set({ lunchStart: event.target.value })} /></label>
                  <label className="life-field">午休结束<input type="time" value={draft.lunchEnd} onChange={event => event.target.value && set({ lunchEnd: event.target.value })} /></label>
                </div>
              )}
              <label className="life-switch"><input type="checkbox" checked={draft.offworkRemindEnabled} onChange={event => set({ offworkRemindEnabled: event.target.checked })} />到点提醒下班</label>
            </section>
            <section className="life-card">
              <h3 className="life-card-title">发薪与收入</h3>
              <label className="life-field">发薪日（每月几号）
                <input type="number" min={1} max={31} value={draft.payDay} onChange={event => {
                  const value = Number(event.target.value)
                  if (Number.isInteger(value) && value >= 1 && value <= 31) set({ payDay: value })
                }} />
              </label>
              <div className="life-mode-row">
                {([['daily', '日薪'], ['monthly', '月薪'], ['hourly', '时薪']] as const).map(([type, label]) => (
                  <label key={type} className="life-radio">
                    <input type="radio" name="life-offwork-income" checked={draft.incomeType === type} onChange={() => set({ incomeType: type })} />{label}
                  </label>
                ))}
              </div>
              <label className="life-field">金额（¥）
                <input type="number" min={0} step="0.01" value={draft.incomeAmount} onChange={event => {
                  const value = Number(event.target.value)
                  if (Number.isFinite(value) && value >= 0) set({ incomeAmount: value })
                }} />
              </label>
            </section>
            <section className="life-card">
              <h3 className="life-card-title">节假日数据</h3>
              <div className="life-sync-status">
                {sync.source === 'remote' ? '已同步官方节假日安排' : '使用内置节假日数据'}（{sync.year} 年）
                {sync.syncedAt !== null && <span> · 同步于 {new Date(sync.syncedAt).toLocaleString()}</span>}
              </div>
              {sync.lastError && <div className="life-error" role="alert">上次同步失败：{sync.lastError}</div>}
              <button type="button" disabled={busy} onClick={() => void syncHolidays()}>同步当年节假日</button>
            </section>
          </>
        )}
        {tab === 'theme' && (
          <section className="life-card">
            <h3 className="life-card-title">外观主题</h3>
            <div className="life-theme-grid">
              {THEME_NAMES.map((name, index) => (
                <button key={name} type="button" className={`life-theme-swatch${index === themeIndex ? ' is-active' : ''}`} data-theme={index} onClick={() => set({ themeIndex: index })}>
                  {name}
                </button>
              ))}
            </div>
            <p className="life-theme-note">主题只影响这张倒计时卡片的外观，不会改变桌宠形象。</p>
          </section>
        )}
        <div className="life-offwork-save">
          <button type="button" className="life-save-btn" disabled={busy} onClick={() => void save()}>完成</button>
        </div>
      </div>
    </div>
  )
}