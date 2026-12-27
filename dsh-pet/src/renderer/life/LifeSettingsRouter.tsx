/**
 * 生活详情页的路由分发：App 只挂一个 <LifeSettingsRouter />，按 page 分发四个完整页面。
 * 总览摘要函数也从这里 re-export，App 侧一个 import 拿全。
 */

import type { SettingsPage } from '../types.js'
import MemoView from './MemoView.js'
import OffWorkView from './OffWorkView.js'
import ScheduleView from './ScheduleView.js'
import WaterView from './WaterView.js'

export { lifeSettingsOverview } from './life-settings-overview.js'
export type { LifeSettingsOverview } from './life-settings-overview.js'

interface Props {
  page: SettingsPage
  showToast: (text: string) => void
  /** 当前桌宠角色立绘 URL，只用于下班倒计时预览区。 */
  petImage?: string | null
  /** 右键快捷栏直达时要求日程页落地「全部」视图；其余入口保持默认。 */
  initialFilter?: 'all' | null
}

export default function LifeSettingsRouter({ page, showToast, petImage, initialFilter }: Props) {
  switch (page) {
    case 'water':
      return <WaterView showToast={showToast} />
    case 'offwork':
      return <OffWorkView showToast={showToast} petImage={petImage} />
    case 'schedule':
      return <ScheduleView showToast={showToast} initialFilter={initialFilter} />
    case 'memo':
      return <MemoView showToast={showToast} />
    default:
      return null
  }
}