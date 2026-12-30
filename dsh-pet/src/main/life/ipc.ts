/** 生活功能入口适配：来源由主进程判定，模型不能自行声明为 UI 或签发清理许可。 */
import type { LifeAction, LifeActionResult, LifeAlertActionId } from '../../shared/life-types.ts'
import type { AlertRespondPayload } from './scheduler.ts'
import type { LifeService } from './service.ts'

export interface LifeIpcDeps {
  ipcMain: { handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void; removeHandler(channel: string): void }
  stageSender(event: unknown): boolean
  service: Pick<LifeService, 'dispatch' | 'respondAlert'>
}
const invalid = (error: string): LifeActionResult => ({ ok: false, error, code: 'INVALID_INPUT' })
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function registerLifeIpc(deps: LifeIpcDeps): () => void {
  deps.ipcMain.handle('life-action', (event, action) => {
    if (!deps.stageSender(event)) return { ok: false, error: '生活操作来源不可信', code: 'UNTRUSTED_SOURCE' }
    if (!object(action) || typeof action.type !== 'string') return invalid('生活操作参数无效')
    return deps.service.dispatch(action as LifeAction, { origin: 'ui' })
  })
  deps.ipcMain.handle('life-alert-respond', (event, id, action, payload) => {
    if (!deps.stageSender(event)) return { ok: false, error: '提醒回应来源不可信', code: 'UNTRUSTED_SOURCE' }
    if (typeof id !== 'string' || !id.trim() || id.length > 200
      || typeof action !== 'string' || !['drink', 'complete', 'snooze10', 'dismiss'].includes(action)) return invalid('提醒回应参数无效')
    if (payload !== undefined && (!object(payload) || Object.keys(payload).some(key => key !== 'amountMl')
      || (payload.amountMl !== undefined && (typeof payload.amountMl !== 'number' || !Number.isInteger(payload.amountMl)
        || payload.amountMl < 100 || payload.amountMl > 2000)))) return invalid('提醒杯量须为100–2000ml的整数')
    return deps.service.respondAlert(id, action as LifeAlertActionId, payload as AlertRespondPayload | undefined)
  })
  return () => {
    deps.ipcMain.removeHandler('life-action')
    deps.ipcMain.removeHandler('life-alert-respond')
  }
}

/** 复用既有一次性领取/回执通道。payload 为 {action: 'water.log', payload: {amountMl: 250}}。 */
export async function handleLifeDesktopCommand(raw: unknown, service: Pick<LifeService, 'dispatch'>,
  signal?: AbortSignal): Promise<LifeActionResult> {
  if (!object(raw) || Object.keys(raw).some(key => key !== 'action' && key !== 'payload')
    || typeof raw.action !== 'string' || raw.action.length > 100) return invalid('桌面生活命令格式无效')
  const payload = raw.payload ?? {}
  if (!object(payload) || Object.hasOwn(payload, 'type') || Object.hasOwn(payload, 'origin')) return invalid('桌面生活命令参数无效')
  const result = await service.dispatch({ ...payload, type: raw.action } as LifeAction, { origin: 'ai', signal })
  // 模型只接收本次请求结果，不附带全部备忘录与日程快照；桌面快照经 life-event 独立广播。
  if (!result.ok) return result
  return { ok: true, data: result.data }
}
