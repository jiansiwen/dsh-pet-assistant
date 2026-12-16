import type { Context } from '@deepseek-ai/cordis'

/**
 * 0.3 起 SystemPrompt 初始化要注册 section 投影（依赖 sessionProjections 服务），ToolsService 又依赖 SystemPrompt。
 * 单元测试只验证装配面，不跑会话持久化/系统更新；这里给一个只满足装配读取的最小投影桩。
 */
export function installPromptProjectionStub(ctx: Context): void {
  ctx.provide('sessionProjections', {
    async register(definition: { init?: () => unknown }) {
      const state = definition?.init?.()
      return { stateOf: () => state }
    },
  } as never)
}