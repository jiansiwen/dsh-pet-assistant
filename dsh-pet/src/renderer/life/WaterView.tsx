/**
 * 设置中心「喝水提醒」完整详情页：首页 / 提醒设置 / 数据统计 / 偏好设置。
 *
 * 数据全部挂 store 的 water 切片 —— 打卡、改配置只重渲染本页，App 与舞台不动。
 * 所有写操作走 dispatch，主进程负责校验与原生确认：这里失败就 toast 并回显切片原值，
 * 绝不自作主张乐观更新。「清零/清空」只发动作，破坏性确认由主进程 dialog 把关。
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { formatRemainingTime } from '../../shared/life-calc.js'
import type { WaterConfig, WaterStatistics, WaterStatsView } from '../../shared/life-types.ts'
import { getSecondNow, subscribeSecondTick } from './life-clock.js'
import { getLifeStore } from './useLifeStore.js'

type Tab = 'home' | 'remind' | 'stats' | 'prefs'

const TABS: { id: Tab; label: string }[] = [
  { id: 'home', label: '首页' },
  { id: 'remind', label: '提醒设置' },
  { id: 'stats', label: '数据统计' },
  { id: 'prefs', label: '偏好设置' },
]

const TIPS = [
  '少量多次比一次猛灌更舒服。',
  '起身接水顺便活动一下肩颈。',
  '免打扰时段不会弹提醒，放心开会。',
]

/** 打开期间每秒醒一次；卸载即退订，共享时钟随最后一个订阅者停表。 */
function useSecondNow(active: boolean): number {
  const [now, setNow] = useState(getSecondNow)
  useEffect(() => {
    if (!active) return
    setNow(getSecondNow())
    return subscribeSecondTick(() => setNow(getSecondNow()))
  }, [active])
  return now
}

/** 环形进度：纯 SVG，不引图表库。 */
function Ring({ ratio, size = 84, label }: { ratio: number; size?: number; label: string }) {
  const r = size / 2 - 6
  const c = 2 * Math.PI * r
  const clamped = Math.min(1, Math.max(0, ratio))
  return (
    <svg className="life-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label}>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--life-track, #e8e4dc)" strokeWidth="7" />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--life-accent, #4a9eda)" strokeWidth="7"
        strokeLinecap="round" strokeDasharray={`${c * clamped} ${c}`} transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text x="50%" y="54%" textAnchor="middle" dominantBaseline="middle" className="life-ring-text">{Math.round(clamped * 100)}%</text>
    </svg>
  )
}

/** 水杯水位：纯 SVG。 */
function Cup({ ratio }: { ratio: number }) {
  const clamped = Math.min(1, Math.max(0, ratio))
  const height = 88 * clamped
  return (
    <svg className="life-cup" width="64" height="104" viewBox="0 0 64 104" role="img" aria-label={`水杯水位 ${Math.round(clamped * 100)}%`}>
      <defs>
        <clipPath id="life-cup-clip"><path d="M10 8 L54 8 L50 96 L14 96 Z" /></clipPath>
      </defs>
      <path d="M10 8 L54 8 L50 96 L14 96 Z" fill="none" stroke="var(--life-accent, #4a9eda)" strokeWidth="3" />
      <rect x="8" y={96 - height} width="48" height={height} fill="var(--life-accent, #4a9eda)" opacity="0.55" clipPath="url(#life-cup-clip)" />
    </svg>
  )
}

/** 柱状图：纯 SVG，buckets 由主进程算好。 */
function Bars({ buckets, goalMl }: { buckets: { key: string; label: string; totalMl: number }[]; goalMl: number }) {
  const max = Math.max(goalMl, ...buckets.map(b => b.totalMl), 1)
  const width = Math.max(320, buckets.length * 34)
  return (
    <svg className="life-bars" width="100%" height="150" viewBox={`0 0 ${width} 150`} preserveAspectRatio="none" role="img" aria-label="饮水统计柱状图">
      <line x1="0" x2={width} y1={120 - (goalMl / max) * 110} y2={120 - (goalMl / max) * 110} stroke="var(--life-accent, #4a9eda)" strokeDasharray="4 3" opacity="0.5" />
      {buckets.map((bucket, index) => {
        const h = (bucket.totalMl / max) * 110
        const x = index * (width / buckets.length) + 6
        const w = width / buckets.length - 12
        return (
          <g key={bucket.key}>
            <rect x={x} y={120 - h} width={w} height={Math.max(h, bucket.totalMl > 0 ? 2 : 0)} rx="3" fill="var(--life-accent, #4a9eda)" opacity={bucket.totalMl >= goalMl ? 1 : 0.55} />
            <text x={x + w / 2} y={138} textAnchor="middle" className="life-bars-label">{bucket.label}</text>
          </g>
        )
      })}
    </svg>
  )
}

function formatClock(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export default function WaterView({ showToast }: { showToast: (text: string) => void }) {
  const store = getLifeStore()
  const water = useSyncExternalStore(store.subscribeWater, store.getWater)
  const [tab, setTab] = useState<Tab>('home')
  const secondNow = useSecondNow(tab === 'home')
  const [goalDraft, setGoalDraft] = useState<string | null>(null)
  const [customMl, setCustomMl] = useState('')
  const [fixedDraft, setFixedDraft] = useState('')
  const [amountDraft, setAmountDraft] = useState('')
  const [stats, setStats] = useState<WaterStatistics | null>(null)
  const [statsView, setStatsView] = useState<WaterStatsView>('week')
  const [statsError, setStatsError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const patch = useCallback(async (p: Partial<WaterConfig>) => {
    const result = await store.dispatch({ type: 'water.updateConfig', patch: p })
    if (!result.ok) showToast(result.error)
  }, [store, showToast])

  const log = useCallback(async (amountMl: number) => {
    if (!Number.isInteger(amountMl) || amountMl < 100 || amountMl > 2000) {
      showToast('单次饮水量请填 100–2000 之间的整数')
      return
    }
    const result = await store.dispatch({ type: 'water.log', amountMl })
    if (!result.ok) showToast(result.error)
  }, [store, showToast])

  const act = useCallback(async (action: Parameters<typeof store.dispatch>[0]) => {
    setBusy(true)
    const result = await store.dispatch(action)
    setBusy(false)
    if (!result.ok) showToast(result.code === 'CANCELLED' ? '已取消' : result.error)
    return result.ok
  }, [store, showToast])

  // 统计页进入或周期切换时拉取；失败内联提示可重试。
  useEffect(() => {
    if (tab !== 'stats' || !water) return
    let cancelled = false
    setStatsError(null)
    void store.dispatch({ type: 'water.stats', query: { view: statsView, dateKey: water.todayKey } }).then(result => {
      if (cancelled) return
      if (result.ok) setStats(result.data as WaterStatistics)
      else setStatsError(result.error)
    })
    return () => { cancelled = true }
  }, [tab, statsView, water?.todayKey, store])

  if (!water) return <div className="life-page-loading">喝水数据加载中…</div>
  const config = water.config
  const runtime = water.runtime
  const nextIn = runtime.nextFireAt !== null ? Math.max(0, runtime.nextFireAt - secondNow) : null

  const commitGoal = () => {
    if (goalDraft === null) return
    const value = Number(goalDraft)
    setGoalDraft(null)
    if (!Number.isInteger(value) || value < 500 || value > 8000) { showToast('每日目标请填 500–8000 之间的整数'); return }
    if (value !== config.dailyGoalMl) void patch({ dailyGoalMl: value })
  }

  return (
    <div className="life-page life-water">
      <nav className="life-subnav" aria-label="喝水提醒导航">
        {TABS.map(item => (
          <button key={item.id} type="button" className={`life-subnav-btn${tab === item.id ? ' is-active' : ''}`} onClick={() => setTab(item.id)}>{item.label}</button>
        ))}
        <div className="life-tip-card">小提示：{TIPS[new Date(secondNow).getMinutes() % TIPS.length]}</div>
      </nav>
      <div className="life-page-body">
        {tab === 'home' && (
          <>
            <section className="life-card life-water-progress">
              <div className="life-water-progress-main">
                <div className="life-water-big">{water.todayTotalMl}<span className="life-water-unit">ml</span></div>
                <div className="life-water-goal">
                  目标
                  {goalDraft === null
                    ? <button type="button" className="life-inline-edit" onClick={() => setGoalDraft(String(config.dailyGoalMl))}>{config.dailyGoalMl}ml</button>
                    : (
                      <input
                        autoFocus className="life-goal-input" type="number" min={500} max={8000} value={goalDraft}
                        onChange={event => setGoalDraft(event.target.value)}
                        onBlur={commitGoal}
                        onKeyDown={event => { if (event.key === 'Enter') commitGoal(); if (event.key === 'Escape') setGoalDraft(null) }}
                      />
                    )}
                </div>
                <div className="life-progress-track"><div className="life-progress-fill" style={{ width: `${water.progressRatio * 100}%` }} /></div>
                <div className="life-water-remaining">{water.remainingMl > 0 ? `还差 ${water.remainingMl}ml 达成今日目标` : '今日目标已达成，真棒！'}</div>
              </div>
              <Cup ratio={water.progressRatio} />
              <Ring ratio={water.progressRatio} label={`今日饮水进度 ${Math.round(water.progressRatio * 100)}%`} />
            </section>
            <section className="life-card">
              <h3 className="life-card-title">快捷记录</h3>
              <div className="life-quick-amounts">
                {config.quickAmounts.map(amount => (
                  <button key={amount} type="button" className="life-amount-btn" disabled={busy} onClick={() => void log(amount)}>+{amount}ml</button>
                ))}
              </div>
              <div className="life-custom-amount">
                <input type="number" min={100} max={2000} placeholder="自定义 100–2000ml" value={customMl} onChange={event => setCustomMl(event.target.value)} />
                <button type="button" disabled={busy} onClick={() => { void log(Number(customMl)); setCustomMl('') }}>添加</button>
              </div>
            </section>
            <section className="life-card">
              <h3 className="life-card-title">下次计划</h3>
              <div className="life-plan-row">
                <label className="life-switch"><input type="checkbox" checked={config.enabled} onChange={event => void patch({ enabled: event.target.checked })} />开启提醒</label>
                <label className="life-switch"><input type="checkbox" checked={config.previewOnly} onChange={event => void patch({ previewOnly: event.target.checked })} />仅预览</label>
              </div>
              <div className="life-plan-next">
                {runtime.paused ? '已暂停' : nextIn !== null && config.enabled
                  ? <>下次 {formatClock(runtime.nextFireAt!)}（{formatRemainingTime(nextIn)} 后）{config.previewOnly ? '· 仅预览不弹出' : ''}</>
                  : '今天没有更多提醒了'}
                {water.smartIntervalMinutes !== null && <span className="life-plan-smart">智能间隔约 {water.smartIntervalMinutes} 分钟</span>}
              </div>
              {config.dndRanges.length > 0 && (
                <div className="life-plan-dnd">免打扰：{config.dndRanges.map(range => `${range.start}–${range.end}`).join('、')}</div>
              )}
              <div className="life-plan-actions">
                <button type="button" disabled={busy || runtime.nextFireAt === null} onClick={() => void act({ type: 'water.snooze' })}>稍后 {config.snoozeMinutes} 分钟</button>
                <button type="button" disabled={busy} onClick={() => void act({ type: 'water.pause', paused: !runtime.paused })}>{runtime.paused ? '恢复提醒' : '暂停提醒'}</button>
              </div>
            </section>
            <section className="life-card">
              <h3 className="life-card-title">今日记录</h3>
              {water.todayLogs.length === 0 && <div className="life-empty">还没有记录，点上面的快捷档位喝一杯吧。</div>}
              <ul className="life-log-list">
                {[...water.todayLogs].reverse().map(entry => (
                  <li key={entry.id} className="life-log-item">
                    <span>{formatClock(entry.loggedAt)}</span>
                    <span className="life-log-amount">+{entry.amountMl}ml</span>
                    <button type="button" className="life-log-delete" disabled={busy} onClick={() => void act({ type: 'water.delete', id: entry.id })}>删除</button>
                  </li>
                ))}
              </ul>
              {water.canUndo && <button type="button" className="life-undo" disabled={busy} onClick={() => void act({ type: 'water.undo' })}>撤销上一条</button>}
            </section>
            <section className="life-card">
              <h3 className="life-card-title">近 7 天概览</h3>
              <div className="life-week-row">
                <span>近一周达标 {water.reachedDays7}/7 天</span>
                <Ring ratio={water.reachedDays7 / 7} size={64} label={`近一周达标 ${water.reachedDays7}/7 天`} />
              </div>
              <div className="life-week-days">
                {water.last7Days.map(day => (
                  <div key={day.dateKey} className={`life-week-day${day.reached ? ' is-reached' : ''}`}>
                    <span className="life-week-label">{day.weekdayLabel}</span>
                    <Ring ratio={day.ratio} size={44} label={`${day.dateKey} 饮水 ${day.totalMl}ml`} />
                    <span className="life-week-ml">{day.totalMl}ml</span>
                  </div>
                ))}
              </div>
            </section>
          </>
        )}
        {tab === 'remind' && (
          <>
            <section className="life-card">
              <h3 className="life-card-title">提醒模式</h3>
              <div className="life-mode-row">
                {([['smart', '智能'], ['interval', '按间隔'], ['fixed', '固定时间']] as const).map(([mode, label]) => (
                  <label key={mode} className="life-radio">
                    <input type="radio" name="life-water-mode" checked={config.scheduleMode === mode} onChange={() => void patch({ scheduleMode: mode })} />{label}
                  </label>
                ))}
              </div>
              {config.scheduleMode === 'interval' && (
                <label className="life-field">
                  提醒间隔（分钟）
                  <input type="number" min={15} max={360} value={config.intervalMinutes} onChange={event => {
                    const value = Number(event.target.value)
                    if (Number.isInteger(value) && value >= 15 && value <= 360) void patch({ intervalMinutes: value })
                  }} />
                </label>
              )}
              {config.scheduleMode === 'fixed' && (
                <div className="life-fixed-times">
                  {config.fixedTimes.map(time => (
                    <span key={time} className="life-chip">{time}
                      <button type="button" aria-label={`删除 ${time}`} onClick={() => void patch({ fixedTimes: config.fixedTimes.filter(t => t !== time) })}>×</button>
                    </span>
                  ))}
                  <input type="time" value={fixedDraft} onChange={event => setFixedDraft(event.target.value)} />
                  <button type="button" onClick={() => {
                    if (!fixedDraft) return
                    if (!config.fixedTimes.includes(fixedDraft)) void patch({ fixedTimes: [...config.fixedTimes, fixedDraft] })
                    setFixedDraft('')
                  }}>添加</button>
                </div>
              )}
            </section>
            <section className="life-card">
              <h3 className="life-card-title">提醒时段</h3>
              <div className="life-time-range">
                <label className="life-field">开始<input type="time" value={config.workStart} onChange={event => event.target.value && void patch({ workStart: event.target.value })} /></label>
                <label className="life-field">结束<input type="time" value={config.workEnd} onChange={event => event.target.value && void patch({ workEnd: event.target.value })} /></label>
              </div>
              <h4 className="life-card-subtitle">免打扰时段</h4>
              {config.dndRanges.map((range, index) => (
                <div key={index} className="life-time-range">
                  <input type="time" value={range.start} onChange={event => {
                    const next = config.dndRanges.map((r, i) => i === index ? { ...r, start: event.target.value } : r)
                    void patch({ dndRanges: next })
                  }} />
                  <span>至</span>
                  <input type="time" value={range.end} onChange={event => {
                    const next = config.dndRanges.map((r, i) => i === index ? { ...r, end: event.target.value } : r)
                    void patch({ dndRanges: next })
                  }} />
                  <button type="button" onClick={() => void patch({ dndRanges: config.dndRanges.filter((_, i) => i !== index) })}>删除</button>
                </div>
              ))}
              <button type="button" onClick={() => void patch({ dndRanges: [...config.dndRanges, { start: '12:00', end: '13:00' }] })}>添加免打扰时段</button>
              <label className="life-field">
                稍后提醒（分钟）
                <input type="number" min={1} max={120} value={config.snoozeMinutes} onChange={event => {
                  const value = Number(event.target.value)
                  if (Number.isInteger(value) && value >= 1 && value <= 120) void patch({ snoozeMinutes: value })
                }} />
              </label>
            </section>
          </>
        )}
        {tab === 'stats' && (
          <section className="life-card">
            <h3 className="life-card-title">数据统计</h3>
            <div className="life-mode-row">
              {([['week', '近 7 天'], ['month', '近 30 天']] as const).map(([view, label]) => (
                <label key={view} className="life-radio">
                  <input type="radio" name="life-water-stats" checked={statsView === view} onChange={() => setStatsView(view)} />{label}
                </label>
              ))}
            </div>
            {statsError && <div className="life-error" role="alert">{statsError} <button type="button" onClick={() => setStatsView(v => v)}>重试</button></div>}
            {stats && !statsError && (
              <>
                <Bars buckets={stats.buckets} goalMl={stats.goalMl} />
                <div className="life-stats-grid">
                  <div>总量 {stats.totalMl}ml</div>
                  <div>达标 {stats.reachedDays}/{stats.totalDays} 天</div>
                  <div>日均 {Math.round(stats.averageDailyMl)}ml</div>
                  <div>单次平均 {Math.round(stats.averageAmountMl)}ml</div>
                  {stats.commonAmountMl !== null && <div>最常喝 {stats.commonAmountMl}ml（{stats.commonAmountCount} 次）</div>}
                </div>
                <div className="life-stats-rhythm">
                  {stats.rhythm.map(item => (
                    <div key={item.period} className="life-rhythm-item">
                      <span>{item.label} {item.rangeLabel}</span>
                      <div className="life-progress-track"><div className="life-progress-fill" style={{ width: `${item.ratio * 100}%` }} /></div>
                      <span>{item.totalMl}ml</span>
                    </div>
                  ))}
                </div>
                <p className="life-stats-analysis">{stats.analysis}</p>
              </>
            )}
          </section>
        )}
        {tab === 'prefs' && (
          <>
            <section className="life-card">
              <h3 className="life-card-title">偏好设置</h3>
              <label className="life-field">
                每日目标（ml）
                <input type="number" min={500} max={8000} defaultValue={config.dailyGoalMl} key={config.dailyGoalMl} onBlur={event => {
                  const value = Number(event.target.value)
                  if (Number.isInteger(value) && value >= 500 && value <= 8000 && value !== config.dailyGoalMl) void patch({ dailyGoalMl: value })
                  else event.target.value = String(config.dailyGoalMl)
                }} />
              </label>
              <label className="life-field">
                一键「已喝」默认杯量（ml）
                <input type="number" min={100} max={2000} defaultValue={config.defaultDrinkMl} key={config.defaultDrinkMl} onBlur={event => {
                  const value = Number(event.target.value)
                  if (Number.isInteger(value) && value >= 100 && value <= 2000 && value !== config.defaultDrinkMl) void patch({ defaultDrinkMl: value })
                  else event.target.value = String(config.defaultDrinkMl)
                }} />
              </label>
              <h4 className="life-card-subtitle">快捷档位</h4>
              <div className="life-fixed-times">
                {config.quickAmounts.map(amount => (
                  <span key={amount} className="life-chip">{amount}ml
                    <button type="button" aria-label={`删除 ${amount}ml`} onClick={() => void patch({ quickAmounts: config.quickAmounts.filter(a => a !== amount) })}>×</button>
                  </span>
                ))}
                <input type="number" min={100} max={2000} placeholder="100–2000" value={amountDraft} onChange={event => setAmountDraft(event.target.value)} />
                <button type="button" onClick={() => {
                  const value = Number(amountDraft)
                  if (!Number.isInteger(value) || value < 100 || value > 2000) { showToast('档位请填 100–2000 之间的整数'); return }
                  if (!config.quickAmounts.includes(value)) void patch({ quickAmounts: [...config.quickAmounts, value] })
                  setAmountDraft('')
                }}>添加</button>
              </div>
              <label className="life-switch"><input type="checkbox" checked={config.soundEnabled} onChange={event => void patch({ soundEnabled: event.target.checked })} />提示音/朗读（静默时段仍不响）</label>
              <label className="life-switch"><input type="checkbox" checked={config.petActionEnabled} onChange={event => void patch({ petActionEnabled: event.target.checked })} />联动宠物动作</label>
            </section>
            <section className="life-card life-danger-zone">
              <h3 className="life-card-title">数据清理</h3>
              <p className="life-danger-note">清理前会弹出系统确认框，取消不会改动任何数据。</p>
              <button type="button" disabled={busy} onClick={() => void act({ type: 'water.resetToday' })}>清零今日记录</button>
              <button type="button" className="life-danger" disabled={busy} onClick={() => void act({ type: 'water.clearAll' })}>清空全部饮水记录</button>
            </section>
          </>
        )}
      </div>
    </div>
  )
}