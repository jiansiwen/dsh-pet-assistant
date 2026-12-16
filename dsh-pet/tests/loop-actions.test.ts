/** 动作编排：清单只列有素材的动作；存过但素材没了的指定回退默认并标缺失。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { availableLoopActions, resolveLoopOverride } from '../src/renderer/loop-actions.ts'

test('清单按素材过滤：内置生活态只列有图/帧/视频的，自定义动作并入', () => {
  const list = availableLoopActions('panda', { idle: 'i.png', write: 'w.png' }, { read: ['f1', 'f2'] }, { sleep: 's.webm' })
  assert.deepEqual(list.filter(a => ['idle', 'write', 'read', 'sleep'].includes(a)), ['idle', 'sleep', 'read', 'write'])
  assert.equal(list.includes('walk'), false, '没素材的内置动作不进清单')
  const custom = availableLoopActions('my-skin', {}, {}, {})
  assert.ok(Array.isArray(custom))
})

test('指定生效与缺失回退：不在清单里的指定回退 null 并标缺失', () => {
  const available = ['idle', 'write', 'sleep']
  const ok = resolveLoopOverride({ working: 'write', resting: 'sleep' }, available)
  assert.equal(ok.working, 'write')
  assert.equal(ok.resting, 'sleep')
  assert.equal(ok.missingWorking, false)
  assert.equal(ok.missingResting, false)
  const missing = resolveLoopOverride({ working: 'swagger', resting: null }, available)
  assert.equal(missing.working, null)
  assert.equal(missing.missingWorking, true)
  assert.equal(missing.resting, null)
  assert.equal(missing.missingResting, false)
  const empty = resolveLoopOverride(undefined, available)
  assert.equal(empty.working, null)
  assert.equal(empty.resting, null)
})