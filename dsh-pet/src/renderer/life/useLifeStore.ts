/**
 * 生活功能的渲染侧外部 store：按域切片订阅，单域更新绝不惊动 App / TeamStage。
 *
 * 刻意不 import React —— 沿用 `group-scene.ts` 的纯层惯例，`.ts` 才进得了
 * `node --test`。组件侧直接用 React 自带的
 * `useSyncExternalStore(store.subscribeWater, store.getWater)` 挂切片，
 * 这里只负责「谁变了就叫谁」。
 *
 * 两条不能让步的不变量：
 *
 * 1. **引用稳定**。IPC 每次反序列化都产生全新对象，直接换引用的话每个事件都会把
 *    五个域的订阅者全部叫起来重渲染 —— 切片就白切了。所以内容没变的域保留旧引用
 *    （同一序列化器键序稳定，JSON.stringify 相等即内容相等）。
 * 2. **旧快照不覆盖新快照**。动作回包和事件广播走两条路，慢回包可能后到；
 *    `serverNow` 比当前旧的一律丢弃。
 */

import type {
  LifeAction,
  LifeActionResult,
  LifeAlert,
  LifeAlertActionId,
  LifeEvent,
  LifeSnapshot,
  MemoItem,
  OffWorkSnapshot,
  ScheduleItem,
  WaterSnapshot,
} from '../../shared/life-types.ts'

/** 只依赖 preload 暴露的三个接口，测试注入假实现即可。 */
export interface LifeStoreApi {
  lifeAction(action: LifeAction): Promise<LifeActionResult>
  lifeAlertRespond(id: string, action: LifeAlertActionId, payload?: { amountMl?: number }): Promise<LifeActionResult<LifeAlert | null>>
  onLifeEvent(callback: (event: LifeEvent) => void): () => void
}

type Listener = () => void

function sameContent(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b)
}

export function createLifeStore(api: LifeStoreApi) {
  let snapshot: LifeSnapshot | null = null
  let alert: LifeAlert | null = null
  let disposeEvents: (() => void) | null = null

  const listeners = {
    all: new Set<Listener>(),
    water: new Set<Listener>(),
    offwork: new Set<Listener>(),
    schedules: new Set<Listener>(),
    memos: new Set<Listener>(),
    alert: new Set<Listener>(),
  }

  function notify(set: Set<Listener>): void {
    for (const listener of [...set]) listener()
  }

  function setAlert(next: LifeAlert | null): void {
    if (sameContent(alert, next)) return
    alert = next
    notify(listeners.alert)
  }

  function applySnapshot(next: LifeSnapshot): void {
    if (snapshot && next.serverNow < snapshot.serverNow) return
    const prev = snapshot
    const water: WaterSnapshot = prev && sameContent(prev.water, next.water) ? prev.water : next.water
    const offwork: OffWorkSnapshot = prev && sameContent(prev.offwork, next.offwork) ? prev.offwork : next.offwork
    const schedules: ScheduleItem[] = prev && sameContent(prev.schedules, next.schedules) ? prev.schedules : next.schedules
    const memos: MemoItem[] = prev && sameContent(prev.memos, next.memos) ? prev.memos : next.memos
    const alertUnchanged = prev ? sameContent(prev.activeAlert, next.activeAlert) : sameContent(alert, next.activeAlert)
    snapshot = { water, offwork, schedules, memos, activeAlert: next.activeAlert, serverNow: next.serverNow }
    if (!prev || prev.water !== water) notify(listeners.water)
    if (!prev || prev.offwork !== offwork) notify(listeners.offwork)
    if (!prev || prev.schedules !== schedules) notify(listeners.schedules)
    if (!prev || prev.memos !== memos) notify(listeners.memos)
    if (!alertUnchanged) setAlert(next.activeAlert)
    notify(listeners.all)
  }

  function onEvent(event: LifeEvent): void {
    if (event.type === 'alert') {
      // 提醒事件只带 alert 本体；同步快照里的 activeAlert，避免两边读到不一致。
      setAlert(event.alert)
      if (snapshot) snapshot = { ...snapshot, activeAlert: event.alert }
      notify(listeners.all)
      return
    }
    applySnapshot(event.snapshot)
  }

  async function dispatch(action: LifeAction): Promise<LifeActionResult> {
    const result = await api.lifeAction(action)
    if (result.ok) {
      if (result.snapshot) applySnapshot(result.snapshot)
      // snapshot 动作的回包就是快照本体（data），不另附 snapshot 字段；不落地首屏会永远加载中。
      else if (action.type === 'snapshot' && result.data) applySnapshot(result.data as LifeSnapshot)
    }
    return result
  }

  async function respondAlert(id: string, action: LifeAlertActionId, payload?: { amountMl?: number }): Promise<LifeActionResult<LifeAlert | null>> {
    const result = await api.lifeAlertRespond(id, action, payload)
    if (result.ok) setAlert(result.data)
    return result
  }

  /** 幂等：重复 init 不重复订阅；返回 dispose 摘除事件监听。 */
  function init(): () => void {
    if (!disposeEvents) {
      disposeEvents = api.onLifeEvent(onEvent)
      void dispatch({ type: 'snapshot' })
    }
    return () => {
      disposeEvents?.()
      disposeEvents = null
    }
  }

  function subscribe(set: Set<Listener>, listener: Listener): () => void {
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  return {
    init,
    dispatch,
    respondAlert,
    getSnapshot: () => snapshot,
    getWater: () => snapshot?.water ?? null,
    getOffwork: () => snapshot?.offwork ?? null,
    getSchedules: () => snapshot?.schedules ?? null,
    getMemos: () => snapshot?.memos ?? null,
    getAlert: () => alert,
    subscribeAll: (listener: Listener) => subscribe(listeners.all, listener),
    subscribeWater: (listener: Listener) => subscribe(listeners.water, listener),
    subscribeOffwork: (listener: Listener) => subscribe(listeners.offwork, listener),
    subscribeSchedules: (listener: Listener) => subscribe(listeners.schedules, listener),
    subscribeMemos: (listener: Listener) => subscribe(listeners.memos, listener),
    subscribeAlert: (listener: Listener) => subscribe(listeners.alert, listener),
  }
}

export type LifeStore = ReturnType<typeof createLifeStore>

// 懒单例：模块顶层不碰 window，Node 测试可以直接 import 本文件。
let singleton: LifeStore | null = null

export function getLifeStore(): LifeStore {
  if (!singleton) {
    const api = window.petApi
    singleton = createLifeStore({
      lifeAction: action => api.lifeAction(action),
      lifeAlertRespond: (id, action, payload) => api.lifeAlertRespond(id, action, payload),
      onLifeEvent: callback => api.onLifeEvent(callback),
    })
  }
  return singleton
}