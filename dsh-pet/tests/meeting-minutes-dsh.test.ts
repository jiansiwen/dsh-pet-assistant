/**
 * DSH 可见会话纪要链路：转写明文导出 + 专用会话回写 + 改稿 + 授权/失败兜底。
 * 模型与授权全是替身；断言落在库里的纪要版本、状态与本机文件，不依赖真实模型。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { INITIAL_AUDIO_STATE, nextAudio, type AudioEvent, type AudioTransition } from '../src/main/audio.ts'
import { MeetingRecorder } from '../src/main/meeting-recorder.ts'
import { MeetingStore } from '../src/main/meeting-store.ts'
import { CONSENT_MIC, FAKE_KEY, START, tempDir } from './meeting-fixtures.ts'

const SEGMENTS = [
  { idx: 0, speaker: 'mic-s1', label: '张三', uncertain: false, startMs: 0, endMs: 6000, text: '决定下周三上线新版本报价页面', source: 'asr' as const, track: 'mic' as const },
  { idx: 1, speaker: 'mic-s2', label: '李四', uncertain: false, startMs: 6000, endMs: 12000, text: '我来负责联调，周五前给结果', source: 'asr' as const, track: 'mic' as const },
]

const DRAFT = '# 会议纪要：测试会\n\n## 摘要\n\n决定下周三上线新版本报价页面，李四周五前完成联调。\n\n## 待办\n\n| 事项 | 责任人 | 期限 |\n| --- | --- | --- |\n| 联调 | 李四 | 周五 |\n'

function setup(opts: { long?: boolean } = {}) {
  const dir = tempDir('dsh-meeting-minutes-dsh-')
  let current = START
  const now = (): number => current
  const store = new MeetingStore(dir, { keyProvider: () => ({ status: 'ok' as const, key: FAKE_KEY }), now })
  let audioState = INITIAL_AUDIO_STATE
  const consents: string[] = []
  let consentAnswer = true
  const calls: Array<{ kind: 'generate' | 'revise'; payload: unknown }> = []
  let generateReply: { ok: boolean; reply?: string; error?: string; sessionId?: string } = { ok: true, reply: DRAFT, sessionId: 'minutes-test-1' }
  let reviseReply: { ok: boolean; reply?: string; error?: string } = { ok: true, reply: DRAFT.replace('周五', '周四') }
  const recorder = new MeetingRecorder({
    store,
    userDataDir: dir,
    audio: (event: AudioEvent): AudioTransition => {
      const turn = nextAudio(audioState, event)
      audioState = turn.state
      return turn
    },
    notifyRenderer: () => {},
    transcribe: async () => ({ ok: true, text: '不应被调用' }),
    now,
    confirmEgress: async (summary: string) => {
      consents.push(summary)
      return consentAnswer
    },
    egressTarget: '测试模型服务商',
    minutesSession: async (input, signal) => {
      calls.push({ kind: 'generate', payload: input })
      void signal
      return generateReply
    },
    reviseMinutesSession: async (sessionId, instruction, signal) => {
      calls.push({ kind: 'revise', payload: { sessionId, instruction } })
      void signal
      return reviseReply
    },
  })
  const started = store.startMeeting(CONSENT_MIC)
  if (!started.ok) throw new Error(started.error)
  const meetingId = started.meetingId
  store.stopMeeting(meetingId, START + 60_000)
  store.setMeetingState(meetingId, 'transcribed')
  const segments = opts.long
    ? SEGMENTS.map(segment => ({ ...segment, text: segment.text + '补'.repeat(30_000) }))
    : SEGMENTS
  const replaced = store.replaceSegments(meetingId, segments, { machine: { mode: 'diarized', note: null, advance: true } })
  if (!replaced.ok) throw new Error(replaced.error)
  const local = recorder.useLocalMinutes(meetingId)
  if (!local.ok) throw new Error(local.error)
  return {
    dir, store, recorder, meetingId, consents, calls,
    setConsent: (answer: boolean) => { consentAnswer = answer },
    setGenerate: (value: typeof generateReply) => { generateReply = value },
    setRevise: (value: typeof reviseReply) => { reviseReply = value },
    transcriptPath: (revision: number) => path.join(dir, 'meetings', meetingId, `transcript-r${revision}.md`),
  }
}

test('DSH 会话生成：授权后导出转写文件、回写 dsh 草稿、绑定会话，确认导出闭环不变', async () => {
  const h = setup()
  const out = await h.recorder.generateModelMinutes(h.meetingId, { userInitiated: true })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(h.consents.length, 1, '先弹授权对话框')
  const file = h.transcriptPath(1)
  assert.ok(existsSync(file), '授权通过后才落明文转写文件')
  assert.match(readFileSync(file, 'utf8'), /决定下周三上线新版本报价页面/)
  const view = h.recorder.getMinutes(h.meetingId)
  assert.equal(view.ok, true)
  if (!view.ok) return
  assert.equal(view.minutes?.kind, 'dsh')
  assert.equal(view.minutes?.content, DRAFT.trim())
  assert.equal(view.session?.sessionId, 'minutes-test-1')
  assert.equal(view.model.viaDsh, true)
  const confirmed = h.recorder.confirmMinutes(h.meetingId, view.minutes?.digest)
  assert.equal(confirmed.ok, true)
  const exported = h.recorder.exportMinutes(h.meetingId)
  assert.equal(exported.ok, true)
  if (exported.ok) assert.equal(exported.content, DRAFT.trim())
})

test('拒绝授权：不落明文文件、不发起会话、纪要保持本地模板版', async () => {
  const h = setup()
  h.setConsent(false)
  const out = await h.recorder.generateModelMinutes(h.meetingId, { userInitiated: true })
  assert.equal(out.ok, false)
  assert.equal(h.calls.length, 0)
  assert.equal(existsSync(h.transcriptPath(1)), false)
  const view = h.recorder.getMinutes(h.meetingId)
  assert.equal(view.ok, true)
  if (view.ok) assert.equal(view.minutes?.kind, 'local')
})

test('会话失败：如实报错，纪要保持原样，不回写半成品', async () => {
  const h = setup()
  h.setGenerate({ ok: false, error: '模型没有返回纪要正文' })
  const out = await h.recorder.generateModelMinutes(h.meetingId, { userInitiated: true })
  assert.equal(out.ok, false)
  assert.match(out.error ?? '', /模型没有返回纪要正文/)
  const view = h.recorder.getMinutes(h.meetingId)
  assert.equal(view.ok, true)
  if (view.ok) assert.equal(view.minutes?.kind, 'local')
})

test('改稿：意见进同一条会话，回写新草稿且旧确认失效；转写修订后拒绝改稿', async () => {
  const h = setup()
  const generated = await h.recorder.generateModelMinutes(h.meetingId, { userInitiated: true })
  assert.equal(generated.ok, true)
  const view = h.recorder.getMinutes(h.meetingId)
  assert.equal(view.ok, true)
  if (!view.ok) return
  assert.equal(h.recorder.confirmMinutes(h.meetingId, view.minutes?.digest).ok, true)
  const revised = await h.recorder.reviseMinutes(h.meetingId, '把期限改成周四', { userInitiated: true })
  assert.equal(revised.ok, true, JSON.stringify(revised))
  assert.deepEqual(h.calls.at(-1), { kind: 'revise', payload: { sessionId: 'minutes-test-1', instruction: '把期限改成周四' } })
  const after = h.recorder.getMinutes(h.meetingId)
  assert.equal(after.ok, true)
  if (!after.ok) return
  assert.equal(after.minutes?.state, 'draft', '改稿后旧确认失效')
  assert.match(after.minutes?.content ?? '', /周四/)
  const replaced = h.store.replaceSegments(h.meetingId, SEGMENTS.map(segment => ({ ...segment, text: `${segment.text}（修订）` })), { machine: { mode: 'diarized', note: null, advance: true } })
  assert.equal(replaced.ok, true)
  const refused = await h.recorder.reviseMinutes(h.meetingId, '再改改', { userInitiated: true })
  assert.equal(refused.ok, false)
  assert.match(refused.error ?? '', /过期|重新生成/)
})

test('超长转写不再卡一次发送上限：文件交给模型自主分段读', async () => {
  const h = setup({ long: true })
  const out = await h.recorder.generateModelMinutes(h.meetingId, { userInitiated: true })
  assert.equal(out.ok, true, JSON.stringify(out))
  const call = h.calls[0]
  assert.equal(call.kind, 'generate')
  const payload = call.payload as { transcriptPath: string }
  assert.ok(readFileSync(payload.transcriptPath, 'utf8').length > 40_000)
})