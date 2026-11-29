import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { NativeDesktop, NativeUnavailableError, formatControls, locateAgentDesktop } from '../src/computer-native.ts'

type Reply = { stdout?: string; stderr?: string; exit?: number }

function fakeSpawn(replies: Record<string, Reply>) {
  const invoked: Array<{ bin: string; args: string[]; input: string }> = []
  const spawn = ((bin: string, args: string[]) => {
    const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill(): void }
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.stdin = new PassThrough()
    proc.kill = () => { proc.emit('close', 1) }
    const record = { bin, args, input: '' }
    invoked.push(record)
    proc.stdin.on('data', chunk => { record.input += String(chunk) })
    proc.stdin.on('end', () => {
      const reply = replies[args[0]] ?? { stdout: '', exit: 1 }
      if (reply.stderr) proc.stderr.write(reply.stderr)
      if (reply.stdout) proc.stdout.write(reply.stdout)
      setImmediate(() => proc.emit('close', reply.exit ?? 0))
    })
    return proc
  }) as unknown as typeof import('node:child_process').spawn
  return { spawn, invoked }
}

const envelope = (value: unknown) => JSON.stringify(value) + '\n'

test('定位 agent-desktop：显式路径优先，其次 npm 包内二进制与 npx 缓存，最后交给 PATH', () => {
  const npxBinary = '/Users/me/.npm/_npx/abc/node_modules/agent-desktop/bin/agent-desktop-darwin-arm64'
  const readdir = (dir: string): string[] => {
    if (dir.endsWith('_npx')) return ['abc']
    throw new Error('ENOENT')
  }
  const foundNpx = locateAgentDesktop({
    platform: 'darwin', arch: 'arm64', env: { HOME: '/Users/me' },
    exists: file => file === npxBinary, readdir,
  })
  assert.equal(foundNpx, npxBinary, '全局 Homebrew 没有时回落到 npx 缓存')

  const homebrew = '/opt/homebrew/lib/node_modules/agent-desktop/bin/agent-desktop-darwin-arm64'
  assert.equal(locateAgentDesktop({
    platform: 'darwin', arch: 'arm64', env: { HOME: '/Users/me' },
    exists: file => file === homebrew, readdir,
  }), homebrew, 'Homebrew 安装优先于 npx 缓存')

  const explicit = locateAgentDesktop({ platform: 'darwin', arch: 'arm64', env: { HOME: '/Users/me', AGENT_DESKTOP_BIN: '/custom/ad' },
    exists: file => file === '/custom/ad', readdir })
  assert.equal(explicit, '/custom/ad')

  const windows = locateAgentDesktop({ platform: 'win32', arch: 'x64', env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
    exists: file => file === 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\agent-desktop\\bin\\agent-desktop-win32-x64.exe',
    readdir: () => { throw new Error('ENOENT') } })
  assert.match(windows ?? '', /agent-desktop-win32-x64\.exe$/)

  assert.equal(locateAgentDesktop({ platform: 'linux', arch: 'x64', env: { HOME: '/home/me' }, exists: () => false,
    readdir: () => { throw new Error('ENOENT') } }), 'agent-desktop', '找不到包内二进制时交给 PATH')
})

test('快照解析：只收合法 ref，编号按树序分配，输出包含角色/名称/值/动作/位置', async () => {
  const tree = {
    role: 'window', name: 'Finder', children: [
      { role: 'button', name: 'Documents', ref_id: '@s1:e1', available_actions: ['Click'], bounds: { x: 10, y: 20, width: 100, height: 30 } },
      { role: 'group', children: [
        { role: 'textfield', name: '搜索', value: 'abc', ref_id: '@s1:e2', available_actions: ['SetValue', 'SetFocus'] },
        { role: 'statictext', name: '无 ref 的文本' },
        { role: 'button', name: '坏 ref', ref_id: 'e3' },
      ] },
    ],
  }
  const { spawn } = fakeSpawn({ snapshot: { stdout: envelope({ ok: true, command: 'snapshot',
    data: { app: 'Finder', snapshot_id: 's1', complete: true, tree, window: { id: 'w-1', title: 'Finder' } } }) } })
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn })
  const snapshot = await desktop.snapshot('Finder')
  assert.equal(snapshot.snapshotId, 's1')
  assert.equal(snapshot.windowId, 'w-1')
  assert.equal(snapshot.windowTitle, 'Finder')
  assert.deepEqual(snapshot.refs.map(item => item.ref), ['@s1:e1', '@s1:e2'])
  assert.equal(snapshot.controls.length, 2)
  assert.match(snapshot.controls[0], /^\[0\] button "Documents" actions=Click @\(10,20,100x30\)$/)
  assert.match(snapshot.controls[1], /value="abc"/)
  assert.equal(formatControls(snapshot.refs)[1].includes('SetValue'), true)
})

test('动作映射：set_value/type 走 stdin，select 用位置参数，click 只带 ref', async () => {
  const { spawn, invoked } = fakeSpawn({
    'set-value': { stdout: envelope({ ok: true, command: 'set-value' }) },
    type: { stdout: envelope({ ok: true, command: 'type' }) },
    select: { stdout: envelope({ ok: true, command: 'select' }) },
    click: { stdout: envelope({ ok: true, command: 'click' }) },
    press: { stdout: envelope({ ok: true, command: 'press' }) },
  })
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn })
  await desktop.act('set_value', '@s1:e2', { text: '会议室 A' })
  assert.deepEqual(invoked.at(-1)?.args, ['set-value', '@s1:e2', '--stdin', '--timeout-ms', '12000'])
  assert.equal(invoked.at(-1)?.input, '会议室 A', '中文文本走 stdin，不经过命令行')

  await desktop.act('type', '@s1:e2', { text: 'hello world' })
  assert.deepEqual(invoked.at(-1)?.args, ['type', '@s1:e2', '--stdin'])
  assert.equal(invoked.at(-1)?.input, 'hello world')

  await desktop.act('select', '@s1:e4', { text: '白桦' })
  assert.deepEqual(invoked.at(-1)?.args, ['select', '@s1:e4', '白桦'])

  await desktop.act('click', '@s1:e1')
  assert.deepEqual(invoked.at(-1)?.args, ['click', '@s1:e1'])

  await desktop.press('ctrl+s')
  assert.deepEqual(invoked.at(-1)?.args, ['press', 'ctrl+s'])
})

test('动作入参校验：坏 ref、超长文本、空选项都拒绝，不发命令', async () => {
  const { spawn, invoked } = fakeSpawn({})
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn })
  await assert.rejects(desktop.act('click', 'e1'), /ref 必须是/)
  await assert.rejects(desktop.act('set_value', '@s1:e1', { text: 'x'.repeat(4001) }), /4000/)
  await assert.rejects(desktop.act('select', '@s1:e1'), /需要 value/)
  await assert.rejects(desktop.press('ctrl+s; rm -rf /'), /keys/)
  assert.equal(invoked.length, 0)
})

test('错误信封带错误码与重试建议；未安装时抛可读错误', async () => {
  const { spawn } = fakeSpawn({
    snapshot: { stdout: envelope({ ok: false, command: 'snapshot', error: { code: 'STALE_REF', message: 'ref is stale',
      disposition: { delivery: 'not_delivered', retry: 'safe' } } }) },
  })
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn })
  await assert.rejects(desktop.snapshot('Finder'), /\[STALE_REF\] ref is stale；可重试/)

  const missing = new NativeDesktop({ bin: null })
  assert.equal(missing.available, false)
  await assert.rejects(missing.status(), NativeUnavailableError)
})

test('截图解析：data 里是 base64，尺寸取顶层字段；缺图时报错', async () => {
  const png = Buffer.from('89504e470d0a1a0a' + '00'.repeat(40), 'hex').toString('base64')
  const { spawn } = fakeSpawn({
    screenshot: { stdout: envelope({ ok: true, command: 'screenshot', data: png, format: 'png', width: 800, height: 600 }) },
  })
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn })
  const shot = await desktop.screenshot({ app: 'Finder' })
  assert.equal(shot.width, 800)
  assert.equal(shot.height, 600)
  assert.equal(shot.pngBase64, png)

  const empty = fakeSpawn({ screenshot: { stdout: envelope({ ok: true, command: 'screenshot', data: '' }) } })
  await assert.rejects(new NativeDesktop({ bin: '/fake/ad', spawn: empty.spawn }).screenshot({ screen: 0 }), /缺少图片数据/)
})

test('取消与超时都会结束进程并提示可能已执行', async () => {
  const hanging = (() => {
    const proc = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill(): void }
    proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough()
    proc.kill = () => { proc.emit('close', 1) }
    return proc
  }) as unknown as typeof import('node:child_process').spawn
  const desktop = new NativeDesktop({ bin: '/fake/ad', spawn: hanging })
  const controller = new AbortController()
  const pending = desktop.run(['snapshot'], { signal: controller.signal, timeoutMs: 60_000 })
  controller.abort()
  await assert.rejects(pending, /已取消；动作可能已执行/)
})
