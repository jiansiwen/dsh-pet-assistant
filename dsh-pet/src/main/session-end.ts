/**
 * 桥接报告"会话结束"时桌面该怎么处理。
 *
 * 抽成纯函数是为了能单测；三种结果里"停靠中"最容易被忽略 —— 靠边收起的小球本身就是
 * 收起后的形态，再整窗隐藏等于把用户摆好的宠物弄丢（真机反馈：靠边的小球过一会就没了）。
 */
export type SessionEndAction = 'exit' | 'hide' | 'keep-docked'

export function sessionEndAction(input: {
  trayResident: boolean
  dockedAt: 'left' | 'right' | 'top' | 'bottom' | null | undefined
}): SessionEndAction {
  if (!input.trayResident) return 'exit'
  return input.dockedAt == null ? 'hide' : 'keep-docked'
}
