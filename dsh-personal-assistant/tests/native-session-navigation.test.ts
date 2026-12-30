import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import { attachNativeSessionNavigation } from '../src/client/native-session-navigation.ts'
import {
  NATIVE_SESSION_NAVIGATION_DEADLINE as deadline, NATIVE_SESSION_NAVIGATION_HEADER as header,
  NATIVE_SESSION_NAVIGATION_PATH as path, NATIVE_SESSION_NAVIGATION_TIMEOUT_MS as timeout,
} from '../src/native-session-navigation-contract.ts'
import { createNativeSessionNavigation } from '../src/native-session-navigation.ts'

const id = 'member-document-123'
type Handler = (request: IncomingMessage, response: ServerResponse, peer?: { principal: { kind: string } }) => void

function host(profile = 'desktop') {
  let handler: Handler | undefined
  let dispose: (() => void) | undefined
  const nav = createNativeSessionNavigation({
    get(key) {
      if (key === 'profileContext') return { name: profile }
      if (key !== 'webServer') return undefined
      return { register(route: { kind: string; path: string; auth: string; handler: Handler }) {
        assert.deepEqual([route.kind, route.path, route.auth], ['exact', path, 'required'])
        handler = route.handler
        return () => { handler = undefined }
      } }
    },
    effect(setup) { dispose = setup() },
  })
  return { nav, dispose: () => dispose?.(), request(action: string, {
    address = '127.0.0.1', role = 'owner', origin, method = 'POST', url = path, length,
  }: { address?: string; role?: string | null; origin?: string; method?: string; url?: string; length?: string } = {}) {
    assert.ok(handler)
    let status: number | undefined, headers: Record<string, string> = {}, body: string | undefined
    handler({ socket: { remoteAddress: address }, method, url, headers: { [header]: action, origin, 'content-length': length } } as unknown as IncomingMessage,
      { writeHead(code: number, fields: Record<string, string>) { status = code; headers = fields }, end(text?: string) { body = text } } as ServerResponse,
      role === null ? undefined : { principal: { kind: role } })
    return { status, headers, body }
  } }
}

test('only an authenticated local Desktop claim and its ACK can settle the exact session', async () => {
  const { nav, request, dispose } = host()
  try {
    const opened = nav.open(id)
    assert.equal(nav.open(id), opened)
    assert.equal(await nav.open('other-session'), false)
    assert.equal(await nav.open('../local-file'), false)
    assert.equal(request('claim', { address: '192.0.2.1' }).status, 403)
    assert.equal(request('claim', { role: null }).status, 403)
    assert.equal(request('claim', { role: 'guest' }).status, 403)
    assert.equal(request('claim', { origin: 'https://other.invalid' }).status, 403)
    assert.equal(request('claim', { method: 'GET' }).status, 405)
    assert.equal(request('claim', { url: `${path}?sessionId=other-session` }).status, 400)
    assert.equal(request('claim', { length: '10' }).status, 400)
    const intent = request('claim')
    assert.equal(intent.status, 200)
    assert.equal(intent.headers['cache-control'], 'no-store')
    assert.equal(JSON.parse(intent.body!), id)
    assert.equal(request('claim').status, 204)
    assert.equal(request('not-the-claim').status, 409)
    assert.equal(request(intent.headers[header]!).status, 204)
    assert.equal(await opened, true)
    assert.equal(request(intent.headers[header]!).status, 409)
  } finally { dispose() }
})

test('changed binding, expired claim, teardown and non-Desktop profile cannot acknowledge', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { nav, request, dispose } = host()
  let allowed = true
  const beforeClaim = nav.open(id, () => allowed)
  allowed = false
  assert.equal(request('claim').status, 204)
  assert.equal(await beforeClaim, false)
  allowed = true
  const afterClaim = nav.open(id, () => allowed)
  const first = request('claim')
  allowed = false
  assert.equal(request(first.headers[header]!).status, 409)
  assert.equal(await afterClaim, false)
  const expiring = nav.open(id)
  const second = request('claim')
  t.mock.timers.tick(timeout + 1)
  assert.equal(await expiring, false)
  assert.equal(request(second.headers[header]!).status, 409)
  const unloading = nav.open(id)
  dispose()
  assert.equal(await unloading, false)
  assert.equal(nav.ready(), false)
  const web = host('web')
  assert.equal(web.nav.ready(), false)
  assert.equal(await web.nav.open(id), false)
})

test('native client only acknowledges the observed matching session, never a browser URL', async t => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const location = { protocol: 'https:', hostname: 'app' }
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  let dispose: (() => void) | undefined
  t.after(() => {
    dispose?.()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const dispatched = Promise.withResolvers<string>()
  const acknowledged = Promise.withResolvers<void>()
  const listeners = new Set<() => void>()
  let current = 'previous-session'
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, path)
    assert.equal(init.method, 'POST')
    assert.equal(init.body, undefined)
    const action = new Headers(init.headers).get(header)!
    calls.push(action)
    if (action === 'claim') return new Response(JSON.stringify(id), { headers: { [header]: 'claimed', [deadline]: String(Date.now() + timeout) } })
    assert.equal(current, id)
    acknowledged.resolve()
    return new Response(null, { status: 204 })
  })
  const ctx = {
    inject(_services: string[], callback: (v: typeof ctx) => void) { callback(ctx) },
    effect(setup: () => () => void) { dispose = setup() },
    uiWorkspace: { openSession(sessionId: string) { dispatched.resolve(sessionId) } },
    uiSession: { adapter: { current: {
      getSnapshot: () => ({ key: current }),
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    } } },
  }
  attachNativeSessionNavigation(ctx)
  assert.equal(dispose, undefined)
  location.protocol = 'dsh-app:'
  attachNativeSessionNavigation(ctx)
  assert.equal(await dispatched.promise, id)
  assert.deepEqual(calls, ['claim'])
  for (const listener of listeners) listener()
  assert.deepEqual(calls, ['claim'])
  current = id
  for (const listener of listeners) listener()
  await acknowledged.promise
  assert.deepEqual(calls, ['claim', 'claimed'])
  assert.equal(listeners.size, 0)
})
