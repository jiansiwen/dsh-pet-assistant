/**
 * 快捷操作栏的纯逻辑层：按钮列表生成 + 视口防溢出定位。
 *
 * 和 `stage-layout.ts` 一样不认识 React —— `.ts` 才进得了 `node --test`。
 * 定位不重抄算法：`session-view.ts` 的 `overlayPosition` 已经把「上/右/左/下避让 +
 * 夹回视口 + 不压宠物」做全了，快捷栏与对话框遵守同一套避让语义。
 */

import { computeOffWorkProjection } from '../../shared/life-calc.ts'
import type { OffWorkSnapshot, WaterSnapshot } from '../../shared/life-types.ts'
import { PET_WIDTH } from '../pet-metrics.ts'
import { overlayPosition } from '../session-view.ts'

export type QuickDockButtonId = 'chat' | 'drink' | 'offwork' | 'schedule' | 'memo' | 'settings'

export interface QuickDockButton {
  id: QuickDockButtonId
  label: string
  /** 实时徽标（饮水进度 / 倒计时），无则不渲染。 */
  badge: string | null
  /** 主按钮：对话放首位，保住老用户一键开聊的高频路径。 */
  primary?: boolean
  disabled?: boolean
}

/** 下班胶囊文案：上班中/午休显示倒计时，其余阶段给一句人话。 */
function offworkBadge(offwork: OffWorkSnapshot, now: number): string | null {
  try {
    const projection = computeOffWorkProjection(now, offwork.config, offwork.calendars)
    switch (projection.phase) {
      case 'working':
      case 'lunch':
        return projection.remainingText
      case 'off-day':
        return '今天休息'
      case 'before-work':
        return '未到上班时间'
      case 'after-work':
        return '已下班'
    }
  } catch {
    // 配置非法（如结束时间早于开始时间）只降级掉徽标，绝不拖垮整个快捷栏。
    return null
  }
}

export function quickDockButtons(
  water: WaterSnapshot | null,
  offwork: OffWorkSnapshot | null,
  now: number,
): QuickDockButton[] {
  const drinkMl = water?.config.defaultDrinkMl ?? 250
  return [
    { id: 'chat', label: '对话', badge: null, primary: true },
    {
      id: 'drink',
      label: `喝水 +${drinkMl}ml`,
      badge: water ? `今日 ${water.todayTotalMl}/${water.config.dailyGoalMl}ml` : null,
      disabled: !water,
    },
    { id: 'offwork', label: '下班倒计时', badge: offwork ? offworkBadge(offwork, now) : null },
    { id: 'schedule', label: '记日程', badge: null },
    { id: 'memo', label: '记备忘', badge: null },
    { id: 'settings', label: '设置', badge: null },
  ]
}

/** 快捷栏相对角色锚点的落位：与对话框同一套 auto 避让。 */
export function quickDockPosition(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number; side: string } {
  return overlayPosition(anchor, size, PET_WIDTH, viewport, 'auto')
}

/** 速记浮框：期望坐标夹回视口，四边至少留 8px。 */
export function quickPopoverPosition(
  desired: { x: number; y: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const margin = 8
  const maxX = Math.max(margin, viewport.width - size.width - margin)
  const maxY = Math.max(margin, viewport.height - size.height - margin)
  return {
    x: Math.min(Math.max(desired.x, margin), maxX),
    y: Math.min(Math.max(desired.y, margin), maxY),
  }
}

/** 右键喝水菜单的自定义杯量：只认 100–2000 整数（与存储层归一化同界），其余返回 null。 */
export function parseCustomAmount(text: string): number | null {
  const n = Number(text.trim())
  return Number.isInteger(n) && n >= 100 && n <= 2000 ? n : null
}