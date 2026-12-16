import type { Context } from '@deepseek-ai/cordis'

/**
 * 0.3 的 ToolsService 把工具注册拆成"分层注册表 + 作用域选根"：调用 execute 前必须有一个根注册表（setRoot）。
 * 生产由宿主工厂装原生根；单元测试只验证门禁/装配，这里装一个只做合并读取的最小根。
 */
export function installTestToolRoot(ctx: Context): void {
  const own = new Map<string, unknown>()
  const sources = new Set<{ get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly { name: string }[] }>()
  const root = {
    register(tool: { name: string }) {
      own.set(tool.name, tool)
      return () => { if (own.get(tool.name) === tool) own.delete(tool.name) }
    },
    include(view: { get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): readonly { name: string }[] }) {
      sources.add(view)
      return () => { sources.delete(view) }
    },
    get(name: string, scope?: unknown): unknown {
      for (const view of sources) {
        const found = view.get(name, scope)
        if (found !== undefined) return found
      }
      return own.get(name)
    },
    getAll(scope?: unknown): readonly { name: string }[] {
      const merged = new Map<string, { name: string }>()
      for (const view of sources) for (const tool of view.getAll(scope)) merged.set(tool.name, tool)
      for (const [name, tool] of own) merged.set(name, tool as { name: string })
      return [...merged.values()]
    },
  }
  ;(ctx.tools as unknown as { setRoot(registry: unknown): unknown }).setRoot(root)
}
/**
 * 0.3 的 execute 改为批接口（calls[] + ToolBatchResult）；测试沿用单调用形状，这里包一层取第一条结果。
 */
export async function execTestTool(
  tools: unknown,
  input: { callId?: string; name: string; arguments: unknown; agent?: unknown; signal: AbortSignal },
): Promise<{ isError: boolean; content: unknown[] }> {
  const batch = await (tools as {
    execute(batch: { calls: Array<{ id: string; name: string; arguments: unknown }>; signal: AbortSignal; agent?: unknown }): Promise<{ results: Array<{ result: { isError: boolean; content: unknown[] } }> }>
  }).execute({
    calls: [{ id: input.callId ?? 'test-call', name: input.name, arguments: input.arguments }],
    signal: input.signal,
    ...(input.agent === undefined ? {} : { agent: input.agent }),
  })
  return batch.results[0].result
}
