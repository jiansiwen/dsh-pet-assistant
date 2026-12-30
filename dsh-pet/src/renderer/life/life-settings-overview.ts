/**
 * 设置中心总览表的生活页摘要投影：「状态」与「当前配置」两列。
 *
 * 纯函数不沾 React —— `.ts` 才进得了 `node --test`。文案严格用户语言，
 * 不出现 IPC/API 等实现词。快照未就绪返回空对象，面板回落到导航默认副文案。
 */

import type { LifeSnapshot, OffWorkConfig, WaterConfig } from '../../shared/life-types.ts'

export type LifeOverviewPage = 'water' | 'offwork' | 'schedule' | 'memo'

export interface LifeSettingsOverview {
  status: Partial<Record<LifeOverviewPage, string>>
  values: Partial<Record<LifeOverviewPage, string>>
}

function waterModeText(config: WaterConfig): string {
  switch (config.scheduleMode) {
    case 'smart':
      return '智能提醒'
    case 'interval':
      return `每 ${config.intervalMinutes} 分钟`
    case 'fixed':
      return config.fixedTimes.length > 0 ? `固定 ${config.fixedTimes.length} 个时间点` : '固定时间点（未设置）'
  }
}

function workdayModeText(config: OffWorkConfig): string {
  switch (config.workdayMode) {
    case 'statutory':
      return '法定工作日'
    case 'mon-fri':
      return '周一至周五'
    case 'big-small':
      return '大小周'
    case 'custom':
      return '自定义工作日'
  }
}

function shortTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function memoTitle(memo: { title: string; content: string }): string {
  if (memo.title.trim() !== '') return memo.title.trim()
  const line = memo.content.split(/\r?\n/u).map(item => item.trim()).find(item => item !== '') ?? ''
  return [...line].slice(0, 40).join('') || '未命名'
}

export function lifeSettingsOverview(snapshot: LifeSnapshot | null): LifeSettingsOverview {
  if (!snapshot) return { status: {}, values: {} }
  const { water, offwork, schedules, memos } = snapshot

  const waterStatus = !water.config.enabled ? '已关闭'
    : water.runtime.paused ? '已暂停'
      : water.config.previewOnly ? '仅预览' : '已开启'

  const pendingSchedules = schedules.filter(item => item.completedAt === null)
  const nextFire = pendingSchedules.reduce<number | null>(
    (min, item) => item.nextFireAt !== null && (min === null || item.nextFireAt < min) ? item.nextFireAt : min, null)

  const activeMemos = memos.filter(memo => memo.archivedAt === null)
  const todoMemos = activeMemos.filter(memo => memo.completedAt === null)
  const pinnedMemos = activeMemos.filter(memo => memo.pinned)
  const latestMemo = [...activeMemos].sort((a, b) => b.updatedAt - a.updatedAt)[0]

  return {
    status: {
      water: waterStatus,
      offwork: offwork.config.offworkRemindEnabled ? '到点提醒已开启' : '到点提醒已关闭',
      schedule: pendingSchedules.length > 0 ? `${pendingSchedules.length} 条待办` : '暂无待办',
      memo: activeMemos.length > 0 ? `${todoMemos.length} 条待办 · ${pinnedMemos.length} 条置顶` : '暂无备忘',
    },
    values: {
      water: `今日 ${water.todayTotalMl}/${water.config.dailyGoalMl}ml · ${waterModeText(water.config)}`,
      offwork: `${offwork.config.workStart}–${offwork.config.workEnd} · ${workdayModeText(offwork.config)} · 每月${offwork.config.payDay}日发薪`,
      schedule: nextFire !== null ? `下次提醒 ${shortTime(nextFire)}` : '暂无提醒',
      memo: latestMemo ? `最近：${memoTitle(latestMemo)}` : '暂无备忘',
    },
  }
}