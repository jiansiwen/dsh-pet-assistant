import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isNavigationSessionId, NATIVE_SESSION_NAVIGATION_DEADLINE, NATIVE_SESSION_NAVIGATION_HEADER,
  NATIVE_SESSION_NAVIGATION_PATH, NATIVE_SESSION_NAVIGATION_TIMEOUT_MS,
} from './native-session-navigation-contract.ts'

interface NavigationRoute {
  kind: 'exact'
  path: string
  auth: 'required'
  handler(request: IncomingMessage, response: ServerResponse, peer?: { principal: { kind: string } }): void
}

interface NavigationHostContext {
  get?(key: string): unknown
  effect(setup: () => () => void, label: string): unknown
  inject?(services: string[], callback: (scope: NavigationHostContext) => void): unknown
}

interface OpenRequest {
  sessionId: string
  allowed: () => boolean
  expiresAt: number
  claim?: string
  promise: Promise<boolean>
  resolve(opened: boolean): void
  timeout: ReturnType<typeof setTimeout>
}

/** Pet writes through its existing trusted bridge. This route only delivers to the native DSH renderer. */
export function createNativeSessionNavigation(ctx: NavigationHostContext): {
  ready(): boolean
  open(sessionId: string, allowed?: () => boolean): Promise<boolean>
} {
  let listening = false
  let pending: OpenRequest | undefined
  const settle = (opened: boolean): void => {
    const request = pending
    pending = undefined
    if (!request) return
    clearTimeout(request.timeout)
    request.resolve(opened)
  }
  const current = (): OpenRequest | undefined => {
    if (pending && (pending.expiresAt <= Date.now() || !isAllowed(pending.allowed))) settle(false)
    return pending
  }

  const register = (scope: NavigationHostContext): void => {
    const webServer = scope.get?.('webServer') as { register(route: NavigationRoute): () => void } | undefined
    if (typeof webServer?.register !== 'function') return
    scope.effect(() => {
      const unregister = webServer.register({
        kind: 'exact', path: NATIVE_SESSION_NAVIGATION_PATH, auth: 'required',
        handler(request, response, peer) {
          const send = (status: number, headers: Record<string, string> = {}, body?: string): void => {
            response.writeHead(status, { 'cache-control': 'no-store', ...headers })
            response.end(body)
          }
          const address = request.socket.remoteAddress
          if (peer?.principal.kind !== 'owner' || (address !== '127.0.0.1' && address !== '::ffff:127.0.0.1' && address !== '::1')
            || request.headers.origin !== undefined) { send(403); return }
          if (request.method !== 'POST') { send(405, { allow: 'POST' }); return }
          if (request.url !== NATIVE_SESSION_NAVIGATION_PATH || request.headers['transfer-encoding'] !== undefined
            || (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
            send(400); return
          }
          const action = request.headers[NATIVE_SESSION_NAVIGATION_HEADER]
          if (typeof action !== 'string') { send(400); return }
          const open = current()
          if (action === 'claim') {
            // One outstanding intent per Host; once claimed it never dispatches into a second renderer.
            if (!open || open.claim) { send(204); return }
            open.claim = randomUUID()
            send(200, { 'content-type': 'application/json', [NATIVE_SESSION_NAVIGATION_HEADER]: open.claim,
              [NATIVE_SESSION_NAVIGATION_DEADLINE]: String(open.expiresAt) }, JSON.stringify(open.sessionId))
            return
          }
          if (!open || open.claim !== action) { send(409); return }
          settle(true)
          send(204)
        },
      })
      listening = true
      return () => {
        listening = false
        settle(false)
        unregister()
      }
    }, 'personal-assistant: native session navigation')
  }

  // Use the launcher-owned profile identity, not a process environment guess. Web profiles have no route.
  const profile = ctx.get?.('profileContext') as { name?: string } | undefined
  if (profile?.name === 'desktop') {
    if (ctx.inject) ctx.inject(['webServer'], register)
    else register(ctx)
  }
  return {
    ready: () => listening,
    open(sessionId, allowed = () => true) {
      if (!listening || !isNavigationSessionId(sessionId) || !isAllowed(allowed)) return Promise.resolve(false)
      const active = current()
      if (active) return active.sessionId === sessionId ? active.promise : Promise.resolve(false)
      let resolve!: (opened: boolean) => void
      const promise = new Promise<boolean>(done => { resolve = done })
      const expiresAt = Date.now() + NATIVE_SESSION_NAVIGATION_TIMEOUT_MS
      const timeout = setTimeout(() => settle(false), NATIVE_SESSION_NAVIGATION_TIMEOUT_MS)
      timeout.unref?.()
      pending = { sessionId, allowed, expiresAt, promise, resolve, timeout }
      return promise
    },
  }
}

function isAllowed(allowed: () => boolean): boolean {
  try { return allowed() } catch { return false }
}
