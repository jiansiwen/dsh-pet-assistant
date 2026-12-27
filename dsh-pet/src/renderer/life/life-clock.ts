/** 秒级叶子组件共享时钟：无可见订阅者就停表，不驱动 App 或主进程轮询。 */
export interface LifeClockDeps {
  now(): number
  setTimer(callback: () => void, ms: number): unknown
  clearTimer(timer: unknown): void
  isHidden(): boolean
  listenVisibility(callback: () => void): () => void
}

export function createLifeClock(deps: LifeClockDeps) {
  const handlers = new Set<() => void>()
  let timer: unknown = null
  let unsubscribeVisibility: (() => void) | null = null
  let stageVisible = true
  let secondNow = Math.floor(deps.now() / 1000) * 1000

  function stopTimer(): void {
    if (timer !== null) { deps.clearTimer(timer); timer = null }
  }
  function notify(): void {
    const now = Math.floor(deps.now() / 1000) * 1000
    if (now === secondNow) return
    secondNow = now
    for (const handler of [...handlers]) handler()
  }
  function runnable(): boolean { return handlers.size > 0 && stageVisible && !deps.isHidden() }
  function arm(): void {
    if (timer !== null || !runnable()) return
    const delay = 1000 - ((deps.now() % 1000 + 1000) % 1000)
    timer = deps.setTimer(() => {
      timer = null
      if (runnable()) { notify(); arm() }
    }, delay)
  }
  function reconcile(): void {
    if (!runnable()) { stopTimer(); return }
    notify()
    arm()
  }
  function subscribe(handler: () => void): () => void {
    handlers.add(handler)
    if (!unsubscribeVisibility) unsubscribeVisibility = deps.listenVisibility(reconcile)
    reconcile()
    let active = true
    return () => {
      if (!active) return
      active = false
      handlers.delete(handler)
      if (handlers.size === 0) {
        stopTimer()
        unsubscribeVisibility?.(); unsubscribeVisibility = null
      }
    }
  }
  return {
    subscribe,
    getSnapshot: () => secondNow,
    setVisible(visible: boolean): void { stageVisible = visible; reconcile() },
    subscriberCount: () => handlers.size,
    isRunning: () => timer !== null,
  }
}

const lifeClock = createLifeClock({
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
  isHidden: () => typeof document !== 'undefined' && document.hidden,
  listenVisibility: callback => {
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', callback)
    return () => document.removeEventListener('visibilitychange', callback)
  },
})

export const subscribeSecondTick = lifeClock.subscribe
export const getSecondNow = lifeClock.getSnapshot
export const setLifeClockVisible = lifeClock.setVisible
