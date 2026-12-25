import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sessionEndAction } from '../src/main/session-end.ts'

test('会话结束：托盘常驻且未停靠 → 收起角色', () => {
  assert.equal(sessionEndAction({ trayResident: true, dockedAt: null }), 'hide')
})

test('会话结束：靠边停靠成小球时保持小球，不整窗隐藏', () => {
  assert.equal(sessionEndAction({ trayResident: true, dockedAt: 'right' }), 'keep-docked')
  assert.equal(sessionEndAction({ trayResident: true, dockedAt: 'left' }), 'keep-docked')
})

test('会话结束：未开托盘常驻沿用旧单宠行为退出', () => {
  assert.equal(sessionEndAction({ trayResident: false, dockedAt: null }), 'exit')
  assert.equal(sessionEndAction({ trayResident: false, dockedAt: 'top' }), 'exit')
})
