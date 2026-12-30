import {
  isNavigationSessionId, NATIVE_SESSION_NAVIGATION_DEADLINE, NATIVE_SESSION_NAVIGATION_HEADER,
  NATIVE_SESSION_NAVIGATION_PATH, NATIVE_SESSION_NAVIGATION_TIMEOUT_MS,
} from '../native-session-navigation-contract.ts'

interface CurrentBinding {
  getSnapshot(): { key?: string } | undefined
  subscribe(listener: () => void): () => void
}

export interface NavigationClientContext {
  inject?(services: string[], callback: (scope: NavigationClientContext) => void): unknown
  effect?(setup: () => () => void, label: string): unknown
  uiWorkspace?: { openSession(sessionId: string): void }
  uiSession?: { adapter?: { current: CurrentBinding } }
}

export function attachNativeSessionNavigation(ctx: NavigationClientContext): void {
  if (typeof window === 'undefined' || window.location.protocol !== 'dsh-app:' || window.location.hostname !== 'app') return
  ctx.inject?.(['uiWorkspace', 'uiSession'], scope => {
    const workspace = scope.uiWorkspace
    const current = scope.uiSession?.adapter?.current
    if (!workspace || !current) return
    scope.effect?.(() => pollNativeSessionNavigation(workspace, current), 'personal-assistant: native session navigation')
  })
}

function pollNativeSessionNavigation(workspace: NonNullable<NavigationClientContext['uiWorkspace']>, current: CurrentBinding): () => void {
  const lifetime = new AbortController()
  let inFlight = false
  const request = (action: string, signal: AbortSignal) => fetch(NATIVE_SESSION_NAVIGATION_PATH, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { [NATIVE_SESSION_NAVIGATION_HEADER]: action },
  })
  const poll = async (): Promise<void> => {
    if (inFlight || lifetime.signal.aborted || document.visibilityState !== 'visible') return
    inFlight = true
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(NATIVE_SESSION_NAVIGATION_TIMEOUT_MS)])
      const result = await request('claim', signal)
      if (result.status !== 200 || signal.aborted) return
      const claim = result.headers.get(NATIVE_SESSION_NAVIGATION_HEADER)
      const sessionId: unknown = await result.json()
      const remaining = Number(result.headers.get(NATIVE_SESSION_NAVIGATION_DEADLINE)) - Date.now()
      if (!claim || !isNavigationSessionId(sessionId) || !Number.isSafeInteger(remaining)
        || remaining < 1 || remaining > NATIVE_SESSION_NAVIGATION_TIMEOUT_MS || signal.aborted) return
      const claimed = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
      workspace.openSession(sessionId)
      // Desktop opened the workspace only after its binding snapshot selects precisely this session.
      if (await waitForSelection(current, sessionId, claimed) && current.getSnapshot()?.key === sessionId) await request(claim, claimed)
    } catch { /* the Host times out, never manufacturing an ACK or replaying a claim */ }
    finally { inFlight = false }
  }
  const tick = (): void => { void poll() }
  const timer = setInterval(tick, 1_000)
  document.addEventListener('visibilitychange', tick)
  tick()
  return () => {
    lifetime.abort()
    clearInterval(timer)
    document.removeEventListener('visibilitychange', tick)
  }
}

function waitForSelection(current: CurrentBinding, sessionId: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (current.getSnapshot()?.key === sessionId) return Promise.resolve(true)
  return new Promise(resolve => {
    const unsubscribe = current.subscribe(check)
    signal.addEventListener('abort', abort, { once: true })
    check()
    function finish(selected: boolean): void {
      unsubscribe()
      signal.removeEventListener('abort', abort)
      resolve(selected)
    }
    function abort(): void { finish(false) }
    function check(): void {
      if (signal.aborted) abort()
      else if (current.getSnapshot()?.key === sessionId) finish(true)
    }
  })
}
